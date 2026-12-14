import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ExtensionWeb } from "../../extension-runtime/host.ts";
import { boundedFile, regularFile, type CommandCheck, type FileAssertion } from "./checks.ts";
import { sha256, type FrozenConfig } from "./config.ts";
import { checkPath, inside, protectedInput, readBounded } from "./inputs.ts";
import { evalReport, evalSummary } from "./report.ts";
import type { Run, Trial } from "./runner.ts";
import { runFolder, trialFolder } from "./workspace.ts";

export type Artifact = {
    name: string;
    relPath: string;
    kind: "evidence" | "deliverable" | "bundle";
    mime: string;
    bytes: number;
    sha256: string;
};

const execute = promisify(execFile);
const FILE_BYTES = 16 * 1024 ** 2;
const TOTAL_BYTES = 32 * 1024 ** 2;
const MAX_FILES = 100;
const DOWNLOAD_BYTES = 34 * 1024 ** 2;
const text = "text/plain; charset=utf-8";
const json = "application/json";
const mimeTypes = new Map([
    [".txt", text],
    [".md", "text/markdown; charset=utf-8"],
    [".json", json],
    [".html", "text/html"],
    [".htm", "text/html"],
    [".svg", "image/svg+xml"],
    [".xml", "application/xml"],
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
    [".csv", "text/csv"],
    [".pdf", "application/pdf"],
    [".zip", "application/zip"],
    [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
]);
const inline = new Set([
    text,
    json,
    "text/markdown; charset=utf-8",
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
]);

function artifact(
    relPath: string,
    kind: Artifact["kind"],
    mime: string,
    body: string | Buffer,
): Artifact {
    return {
        name: basename(relPath),
        relPath,
        kind,
        mime,
        bytes: Buffer.byteLength(body),
        sha256: sha256(body),
    };
}

async function save(
    dir: string,
    relPath: string,
    kind: Artifact["kind"],
    mime: string,
    body: string | Buffer,
) {
    const path = join(dir, relPath);

    await checkPath(path);
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
    await writeFile(path, body, { mode: 0o600, flag: "wx" });

    return artifact(relPath, kind, mime, body);
}

function deliverablePath(path: string) {
    return (
        !protectedInput(path) &&
        !path.startsWith("/") &&
        !/[\\\x00-\x1f]/.test(path) &&
        !path
            .split("/")
            .some((part) => !part || part === "." || part === ".." || part === ".agents")
    );
}

async function declaredPaths(env: ExecutionEnv, paths: string[], ctx: Context) {
    if (!paths.length || env.listFiles === undefined) {
        return paths;
    }

    const list = await env.listFiles(
        env.cwd,
        {
            gitignore: false,
            maxEntries: 10000,
            maxBytes: 1024 ** 2,
            exclude: [".git", ".agents", "node_modules", ".worktrees", ".scratch"],
            timeoutMs: 10000,
        },
        ctx,
    );
    const isDeclared = (path: string) => paths.some((parent) => path.startsWith(`${parent}/`));

    return list.ok
        ? [
              ...paths,
              ...list.value.entries
                  .filter(({ path, kind }) => kind === "file" && isDeclared(path))
                  .map(({ path }) => path),
          ]
        : paths;
}

async function copyDeliverable(
    env: ExecutionEnv,
    dir: string,
    path: string,
    budget: number,
    ctx: Context,
) {
    const file = await regularFile(env, path, ctx);

    if (file.state !== "file") {
        return undefined;
    }

    const body = await boundedFile(env, file.full, file.bytes, Math.min(FILE_BYTES, budget), ctx);

    if (!body) {
        return undefined;
    }

    return save(
        dir,
        `deliverables/${path}`,
        "deliverable",
        mimeTypes.get(extname(path).toLowerCase()) ?? "application/octet-stream",
        body,
    );
}

async function deliverables(
    env: ExecutionEnv,
    dir: string,
    config: FrozenConfig["artifacts"],
    changed: string[],
    ctx: Context,
) {
    const declared = await declaredPaths(env, config.paths, ctx);
    const paths = new Set([...declared, ...(config.includeChanged ? changed : [])]);
    const files: Artifact[] = [];
    let budget = TOTAL_BYTES;

    for (const path of paths) {
        ctx.abortSignal?.throwIfAborted();

        if (files.length >= MAX_FILES || budget <= 0) {
            break;
        }

        if (!deliverablePath(path)) {
            continue;
        }

        const record = await copyDeliverable(env, dir, path, budget, ctx);

        if (record) {
            files.push(record);
            budget -= record.bytes;
        }
    }

    if (files.length && config.bundle) {
        const name = "deliverables.tar.gz";
        const path = join(dir, name);

        await execute("tar", ["-czf", path, "-C", dir, "--", "deliverables"], {
            timeout: 30_000,
            signal: ctx.abortSignal,
            env: { PATH: "/usr/bin:/bin" },
        });
        files.push(
            artifact(name, "bundle", "application/gzip", await readBounded(path, DOWNLOAD_BYTES)),
        );
    }

    return files;
}

export type TrialTraceTurn = {
    agent: string;
    conversationId: number;
    entryId: number;
    stopReason: string;
    timestamp: number;
    text?: string;
    tools?: string[];
};

export type TrialEvidence = {
    config: FrozenConfig;
    answer: string;
    usage: Trial["usage"];
    answerChecks: Trial["checks"];
    commandChecks: CommandCheck[];
    fileAssertions: FileAssertion[];
    diff: string;
    changed: string[];
    trace?: TrialTraceTurn[];
};

export async function saveEvidence(
    env: ExecutionEnv,
    dir: string,
    evidence: TrialEvidence,
    ctx: Context,
) {
    ctx.abortSignal?.throwIfAborted();
    await checkPath(dir);
    await mkdir(dirname(dir), { mode: 0o700, recursive: true });
    await mkdir(dir, { mode: 0o700 });

    const { config, answer, usage, answerChecks, commandChecks, fileAssertions, diff, changed } =
        evidence;
    const metadata = { answerChecks, commandChecks, fileAssertions };
    const trace = evidence.trace ? JSON.stringify({ turns: evidence.trace }, null, 2) : undefined;
    const files = await Promise.all([
        save(dir, "configuration.json", "evidence", json, JSON.stringify(config, null, 2)),
        save(dir, "answer.txt", "evidence", text, answer),
        save(dir, "checks.json", "evidence", json, JSON.stringify(metadata, null, 2)),
        save(dir, "usage.json", "evidence", json, JSON.stringify(usage, null, 2)),
        save(dir, "final.diff", "evidence", text, diff),
        ...(trace ? [save(dir, "trace.json", "evidence", json, trace)] : []),
    ]);

    return [...files, ...(await deliverables(env, dir, config.artifacts, changed, ctx))];
}

async function replaceFile(dir: string, name: string, body: string) {
    const temp = join(dir, `.eval-${randomUUID()}`);

    try {
        await writeFile(temp, body, { mode: 0o600, flag: "wx" });
        await rename(temp, join(dir, name));
    } finally {
        await rm(temp, { force: true });
    }
}

async function checkedRunFolder(run: Run) {
    if (
        !run.settingsSnapshot ||
        !run.runDir ||
        run.runDir !== runFolder(run.settingsSnapshot, run.templateId, run.id)
    ) {
        return;
    }

    await checkPath(run.runDir);

    return run.runDir;
}

export async function removeRunArtifacts(run: Run) {
    const dir = await checkedRunFolder(run);

    if (dir) {
        await rm(dir, { force: true, recursive: true });
    }
}

export async function writeReport(run: Run, answerChars?: number) {
    const dir = await checkedRunFolder(run);

    if (!dir) {
        return;
    }

    await replaceFile(dir, "report.md", evalReport(run, evalSummary(run), run.trials, answerChars));
    await replaceFile(dir, "record.json", JSON.stringify(run, null, 2));
}

function attachment(name: string) {
    const encoded = encodeURIComponent(name).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16)}`,
    );

    return `attachment; filename*=UTF-8''${encoded}`;
}

export async function readVerifiedArtifact(
    run: Run,
    trial: Trial,
    relPath: string,
    maxBytes = DOWNLOAD_BYTES,
): Promise<{ entry: Artifact; body: Buffer } | undefined> {
    const entry = trial.artifacts?.find((item) => item.relPath === relPath);
    const { settingsSnapshot, runDir } = run;

    if (
        !entry ||
        entry.bytes > maxBytes ||
        !settingsSnapshot ||
        runDir !== runFolder(settingsSnapshot, run.templateId, run.id)
    ) {
        return undefined;
    }

    const dir = trialFolder(runDir, trial.id);
    const path = join(dir, entry.relPath);
    let body: Buffer;

    try {
        if (
            realpathSync(dir) !== dir ||
            !inside(dir, path) ||
            realpathSync(path) !== path ||
            !lstatSync(path).isFile()
        ) {
            return undefined;
        }

        body = await readBounded(path, Math.min(entry.bytes, maxBytes));
    } catch {
        return undefined;
    }

    return sha256(body) === entry.sha256 ? { entry, body } : undefined;
}

export async function downloadArtifact(
    web: ExtensionWeb,
    run: Run,
    id: string,
    relPath: string | null,
    download: boolean,
) {
    const trial = run.trials.find((item) => item.id === id);
    const verified = trial && relPath ? await readVerifiedArtifact(run, trial, relPath) : undefined;

    if (!verified) {
        throw web.error(404, "No such eval artifact.");
    }

    const { entry, body } = verified;

    return web.binary(
        body,
        entry.mime,
        download || !inline.has(entry.mime)
            ? { "content-disposition": attachment(entry.name) }
            : undefined,
    );
}
