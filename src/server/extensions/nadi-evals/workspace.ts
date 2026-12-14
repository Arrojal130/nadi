// Eval workspace preparation: freeze copy sources, pin Git, and materialize only admitted files.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
    evalError,
    evalName,
    evalPath,
    protectedInput,
    protectedNames,
    protectedTrees,
} from "./shared.ts";
import {
    INPUT_BYTES,
    INPUT_FILES,
    TrialInputs,
    assertTrialInputs,
    checkPath,
    excludedInput,
    inside,
    requireInput,
    statIfPresent,
    type InputExclusions,
} from "./inputs.ts";
import type { EvalSpec } from "./template.ts";

export type EvalSettings = { evalsRoot: string; repoRoots: string[]; concurrency: number };
export type SettingsSnapshot = Omit<EvalSettings, "concurrency">;
export type Start =
    | { label: string; source?: string; kind: "fixture" | "inline" | "empty" }
    | { label: string; source: string; kind: "repo"; pinnedRef: string };

type StartSpec = EvalSpec["cases"][number]["start"];
const execute = promisify(execFile);
const nativeLayers = [".agents/skills"];
const gitEnvironment = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
};

export function defaultSettings(): EvalSettings {
    return {
        evalsRoot: join(homedir(), "nadi-evals"),
        repoRoots: [],
        concurrency: 1,
    };
}

export function concurrencyOf(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4) {
        return evalError("Concurrency must be an integer from 1 to 4.");
    }

    return value;
}

function absoluteSetting(value: unknown, field: string) {
    if (typeof value !== "string" || !value || value.length > 4096 || /[\x00-\x1f\\]/.test(value)) {
        return evalError(`${field} must be an absolute path or start with ~/.`);
    }

    const path = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;

    if (!isAbsolute(path) || protectedInput(path) || protectedInput(resolve(path))) {
        return evalError(`${field} must be an absolute path outside protected locations.`);
    }

    return resolve(path);
}

export async function settingsPatch(
    current: EvalSettings,
    body: Readonly<Record<string, unknown>>,
) {
    const { evalsRoot, repoRoots, concurrency } = body;

    if (repoRoots !== undefined && (!Array.isArray(repoRoots) || repoRoots.length > 16)) {
        return evalError("repoRoots must be a list of up to 16 absolute paths.");
    }

    const root =
        evalsRoot === undefined ? current.evalsRoot : absoluteSetting(evalsRoot, "evalsRoot");
    const repositories =
        repoRoots === undefined
            ? [...current.repoRoots]
            : [...new Set(repoRoots.map((path) => absoluteSetting(path, "repoRoots")))];

    for (const folder of [root, ...repositories]) {
        await checkPath(folder);

        const stat = await statIfPresent(folder);

        if (stat && !stat.isDirectory()) {
            evalError("Eval roots must be directories.");
        }
    }

    return {
        evalsRoot: root,
        repoRoots: repositories,
        concurrency: concurrency === undefined ? current.concurrency : concurrencyOf(concurrency),
    };
}

export async function evalGit(repo: string, args: string[], signal?: AbortSignal) {
    return (await evalGitBytes(repo, args, 4 * 1024 ** 2, signal)).toString("utf8");
}

export async function evalGitBytes(
    repo: string,
    args: string[],
    maxBuffer: number,
    signal?: AbortSignal,
) {
    try {
        const { stdout } = await execute(
            "git",
            ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-C", repo, ...args],
            {
                env: gitEnvironment,
                encoding: "buffer",
                maxBuffer,
                timeout: 30_000,
                signal,
            },
        );

        return stdout;
    } catch {
        signal?.throwIfAborted();

        return evalError(
            "Git could not read the selected eval revision. Check the repository and ref.",
        );
    }
}

async function directory(path: string) {
    await checkPath(path);

    return (await statIfPresent(path))?.isDirectory() === true;
}

function rejectProtectedRepo(source: string) {
    if (protectedInput(resolve(source))) {
        evalError("Eval Git repository source is inside a protected location.");
    }
}

async function repository(roots: string[], requested: string) {
    const candidates =
        isAbsolute(requested) || requested.startsWith("~/")
            ? [absoluteSetting(requested, "repo")]
            : roots.map((root) => join(root, evalPath(requested)));

    for (const repo of candidates) {
        if (!roots.some((root) => inside(root, repo))) {
            continue;
        }

        rejectProtectedRepo(repo);

        if (!(await directory(repo))) {
            continue;
        }

        if ((await statIfPresent(join(repo, ".git")))?.isDirectory()) {
            return repo;
        }
    }

    return evalError("Select a Git repository directory within repoRoots (no worktree links).");
}

export async function freezeStart(
    settings: SettingsSnapshot,
    suite: string,
    start: StartSpec,
    signal: AbortSignal,
): Promise<Start> {
    if (!start || "files" in start) {
        return start
            ? { kind: "inline", label: "Inline files" }
            : { kind: "empty", label: "Empty workspace" };
    }

    if ("fixture" in start) {
        const name = evalPath(start.fixture);
        const root = join(settings.evalsRoot, evalName(suite));
        const source = join(root, name);

        if (
            ["runs", "evaluator"].some((part) => inside(join(root, part), source)) ||
            !(await directory(source))
        ) {
            return evalError(
                "Fixture must be a directory under this suite, outside runs and evaluator.",
            );
        }

        return { kind: "fixture", source, label: `Fixture: ${name}` };
    }

    const source = await repository(settings.repoRoots, start.repo);
    const pinnedRef = (
        await evalGit(
            source,
            ["rev-parse", "--verify", "--end-of-options", `${start.ref}^{commit}`],
            signal,
        )
    ).trim();

    if (!/^[a-f0-9]{40}$/.test(pinnedRef)) {
        return evalError("Eval repository revision must resolve to a 40-character commit SHA.");
    }

    return {
        kind: "repo",
        label: `Git: ${start.repo} @ ${pinnedRef.slice(0, 12)}`,
        source,
        pinnedRef,
    };
}

export async function copyStart(writer: TrialInputs, start: Start, spec: StartSpec) {
    if (start.kind === "fixture" && start.source) {
        await requireInput(writer.exclusions, "", start.source);
        await writer.tree(start.source, "", nativeLayers);
    }

    if (spec && "files" in spec) {
        const entries = Object.entries(spec.files);
        const bytes = entries.reduce((sum, [, body]) => sum + Buffer.byteLength(body), 0);

        if (bytes > 1024 ** 2) {
            evalError("Inline start files exceed 1 MiB.");
        }

        for (const [path, body] of entries) {
            await writer.copy(path, { body });
        }
    }
}

export const runFolder = (settings: SettingsSnapshot, suite: string, id: string) =>
    join(settings.evalsRoot, evalName(suite), "runs", evalName(id));
export const frozenFolder = (runDir: string, cell: string) =>
    join(runDir, "frozen", evalName(cell));
/** A running trial's changes so far. Stop and a restart remove its container, so this is what they leave. */
export const progressFile = (runDir: string, trial: string) =>
    join(runDir, "progress", `${evalName(trial)}.diff`);

export const trialFolder = (runDir: string, trial: string) =>
    join(runDir, "trials", evalName(trial));

export async function makeRunFolder(settings: SettingsSnapshot, suite: string, id: string) {
    const path = runFolder(settings, suite, id);

    await checkPath(path);
    await mkdir(join(path, ".."), { mode: 0o700, recursive: true });
    await mkdir(path, { mode: 0o700 });

    return path;
}

function archiveExclusions(policy: InputExclusions) {
    const protectedArgs = [...protectedNames, ...protectedTrees].flatMap((name) => [
        `:(glob,icase,exclude)**/${name}`,
        `:(glob,icase,exclude)**/${name}/**`,
    ]);
    const localArgs = [...nativeLayers, ...policy.paths].flatMap((path) => [
        `:(exclude,literal)${path}`,
    ]);

    return [...protectedArgs, ...localArgs];
}

export async function* gitTree(
    start: Extract<Start, { kind: "repo" }>,
    signal?: AbortSignal,
    prefix: string[] = [],
) {
    const tree = await evalGit(
        start.source,
        ["ls-tree", "-r", "-l", "-z", start.pinnedRef, ...prefix],
        signal,
    );

    for (const item of tree.split("\0").filter(Boolean)) {
        const tab = item.indexOf("\t");
        const [mode, , sha, size] = item.slice(0, tab).split(/\s+/);

        yield { mode: mode!, sha: sha!, size: Number(size), path: evalPath(item.slice(tab + 1)) };
    }
}

async function checkGitTree(
    start: Extract<Start, { kind: "repo" }>,
    policy: InputExclusions,
    signal: AbortSignal,
) {
    const rows = [];
    const denied = new Set<string>();

    for await (const row of gitTree(start, signal)) {
        const { path, sha } = row;

        if (await excludedInput(policy, path)) {
            denied.add(sha);
        } else if (!nativeLayers.some((layer) => inside(layer, path))) {
            rows.push(row);
        }
    }

    let bytes = 0;

    for (const { path, sha, mode, size } of rows) {
        if (denied.has(sha) && size > 0) {
            evalError(`Eval Git file matches excluded content: ${path}.`);
        }

        if (
            !["100644", "100755"].includes(mode) ||
            !Number.isFinite(size) ||
            (bytes += size) > INPUT_BYTES ||
            rows.length > INPUT_FILES
        ) {
            evalError(
                "Eval Git start contains links/submodules or exceeds 10,000 files / 256 MiB.",
            );
        }
    }
}

async function copyRepo(
    root: string,
    writer: TrialInputs,
    start: Extract<Start, { kind: "repo" }>,
    signal: AbortSignal,
) {
    const archive = join(root, "repo.tar");
    const source = join(root, "repo");

    rejectProtectedRepo(start.source);
    await checkPath(start.source);
    await checkGitTree(start, writer.exclusions, signal);
    await evalGit(
        start.source,
        [
            "archive",
            "--format=tar",
            `--output=${archive}`,
            start.pinnedRef,
            "--",
            ".",
            ...archiveExclusions(writer.exclusions),
        ],
        signal,
    );
    await mkdir(source, { mode: 0o700 });
    await execute(
        "tar",
        ["-xf", archive, "-C", source, "--no-same-owner", "--no-same-permissions"],
        { env: gitEnvironment, timeout: 30_000, signal, maxBuffer: 8192 },
    );
    await writer.tree(source);
}

export async function prepareWorkspace(
    frozen: string,
    hash: string,
    policy: InputExclusions,
    start: Start,
    signal: AbortSignal,
    imagePath?: string,
) {
    const root = await mkdtemp(join(tmpdir(), "nadi-eval-"));

    try {
        const workspace = join(root, "work");
        const writer = new TrialInputs(workspace, policy);

        if ((await assertTrialInputs(frozen, policy)) !== hash) {
            evalError("Frozen files changed after preview. Preview the eval again.");
        }

        await mkdir(workspace, { mode: 0o700 });

        if (start.kind === "repo") {
            await copyRepo(root, writer, start, signal);
        }

        await writer.tree(frozen);
        const copied = await writer.assert();

        if (imagePath && copied !== hash) {
            evalError("Fixture changed during preparation.");
        }

        const image = await writer.image(imagePath);

        return { workspace, image, cleanup: () => rm(root, { recursive: true, force: true }) };
    } catch (error) {
        await rm(root, { recursive: true, force: true });

        throw error;
    }
}
