import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    constants,
    copyFileSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    rmSync,
    statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { agentFolders } from "../../server/nadi/agent-files/agent-files.ts";
import { findBrowser, profileFolder } from "../../server/browser/discovery.ts";
import type { ComputerBind } from "../../server/nadi/computer/computer-binds.ts";
import { onComputer } from "../../server/nadi/computer/computer.ts";
import { findEligibleComputerSamskaraProject } from "../../server/nadi/context/samskara-computer-project.ts";
import type { ChatFolder } from "./sqlite.ts";
import {
    findEligibleSamskaraProject,
    resolveSamskaraRoot,
} from "../../server/nadi/context/samskara-context.ts";
import { storePath } from "../../restore-marker.ts";
import { checkSpace, digest, inside } from "./files.ts";

type ExternalRoot = { path: string; kind: "agents" | "samskara" | "snap"; prefix?: string };
export type ExternalRoots = Map<string, ExternalRoot>;
const SAMSKARA_FILES = [
    "decisions.md",
    "facts.md",
    "lessons.md",
    "traits.md",
    "log.md",
    "archive.md",
];

export function externalRoots(
    data: string,
    folders: ChatFolder[],
    binds: ComputerBind[],
): ExternalRoots {
    const home = process.env.HOME || homedir();
    const { agentsHome, globalDir, allowProject } = resolveSamskaraRoot(home);
    const roots: ExternalRoots = new Map(
        agentFolders(home, getAgentDir()).map((path, index) => [
            `agents-${index}`,
            { path, kind: "agents" },
        ]),
    );

    roots.set("samskara", { path: globalDir, kind: "samskara" });

    if (allowProject) {
        for (const { cwd, computerSlug, computer } of folders) {
            const computerPath = computer || onComputer(cwd);
            const project = computerPath
                ? findEligibleComputerSamskaraProject(cwd, computerSlug, binds, {
                      home,
                      agentsHome,
                      globalDir,
                  })?.project
                : findEligibleSamskaraProject(cwd, home, agentsHome);

            if (project) {
                const key = createHash("sha256").update(project).digest("hex");

                roots.set(`project-${key}`, {
                    path: join(project, ".agents", "memory"),
                    kind: "samskara",
                });
            }
        }
    }

    const browser = findBrowser();
    const profile = browser && profileFolder(browser, data);

    if (profile && !inside(data, profile)) {
        roots.set("snap-browser", {
            path: dirname(profile),
            kind: "snap",
            prefix: basename(profile),
        });
    }

    return roots;
}

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function names(root: string): string[] {
    return entry(root)?.isDirectory() ? readdirSync(root).sort() : [];
}

function members(root: ExternalRoot): string[] {
    switch (root.kind) {
        case "agents":
            return names(root.path).filter((name) => name.endsWith(".md"));
        case "samskara":
            return [
                ...SAMSKARA_FILES,
                ...names(join(root.path, "profiles"))
                    .filter((name) => /^[\w.-]+$/.test(name))
                    .flatMap((name) => SAMSKARA_FILES.map((file) => `profiles/${name}/${file}`)),
            ];
        case "snap":
            return names(root.path).filter(
                (name) => name === root.prefix || name.startsWith(`${root.prefix}-`),
            );
    }
}

function copyVerifiedFile(source: string, output: string, target: string, size: number): void {
    checkSpace(target, size);
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    copyFileSync(source, output, constants.COPYFILE_EXCL);
    chmodSync(output, 0o600);

    if (digest(source) !== digest(output)) {
        throw new Error(`External file changed during backup: ${source}`);
    }
}

function copyMember(
    root: string,
    target: string,
    path: string,
    omitted: string[],
    agentRoots: string[] = [],
): void {
    const source = join(root, path);
    const output = join(target, path);
    const info = entry(source);

    if (!info) {
        return;
    }

    const resolved = storePath(source);
    const linkedAgent =
        info.isSymbolicLink() && agentRoots.some((approved) => inside(approved, resolved))
            ? entry(resolved)
            : undefined;

    if (linkedAgent?.isFile()) {
        copyVerifiedFile(resolved, output, target, linkedAgent.size);

        return;
    }

    if (!inside(root, resolved) || info.isSymbolicLink()) {
        omitted.push(`External link not copied: ${source}`);

        return;
    }

    if (info.isDirectory()) {
        for (const name of names(source)) {
            copyMember(root, target, `${path}/${name}`, omitted);
        }
    } else if (info.isFile()) {
        copyVerifiedFile(source, output, target, info.size);
    } else {
        omitted.push(`External special file not copied: ${source}`);
    }
}

export function copyExternal(
    backup: string,
    data: string,
    roots: ExternalRoots,
    omitted: string[],
): Record<string, string> {
    const included = Object.create(null) as Record<string, string>;
    const agentRoots = [...roots.values()]
        .filter(({ kind, path }) => kind === "agents" && entry(path))
        .map(({ path }) => storePath(path));

    for (const [id, source] of roots) {
        if (!entry(source.path)) {
            omitted.push(`${id}: not present at ${source.path}`);
            continue;
        }

        const canonical = storePath(source.path);

        if (inside(data, canonical)) {
            continue;
        }

        const target = join(backup, "external", id);

        mkdirSync(target, { recursive: true, mode: 0o700 });

        for (const member of members({ ...source, path: canonical })) {
            copyMember(
                canonical,
                target,
                member,
                omitted,
                source.kind === "agents" ? agentRoots : [],
            );
        }

        included[id] = canonical;
    }

    return included;
}

function allowed(root: ExternalRoot, name: string): boolean {
    if (root.kind === "agents") {
        return basename(name) === name && name.endsWith(".md");
    }

    if (root.kind === "samskara") {
        const match = /^profiles\/[\w.-]+\/([^/]+)$/.exec(name);

        return SAMSKARA_FILES.includes(match ? match[1]! : name);
    }

    const first = name.split("/")[0]!;

    return first === root.prefix || first.startsWith(`${root.prefix}-`);
}

/** An exclusive hard link publishes a complete file without replacing shared data, even after interruption. */
export function fillMissing(source: string, target: string, hash: string): boolean {
    const exists = entry(target);

    if (exists) {
        return exists.isFile() && digest(target) === hash;
    }

    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    checkSpace(dirname(target), statSync(source).size);
    const temporary = join(dirname(target), `.nadi-restore-${randomUUID()}.tmp`);

    try {
        copyFileSync(source, temporary, constants.COPYFILE_EXCL);
        chmodSync(temporary, 0o600);

        if (digest(temporary) !== hash) {
            throw new Error(`External backup bytes changed: ${source}`);
        }

        linkSync(temporary, target);

        return true;
    } finally {
        rmSync(temporary, { force: true });
    }
}

export function externalDestination(
    root: ExternalRoot | undefined,
    recorded: string | undefined,
    name: string,
): string | undefined {
    if (!root || !allowed(root, name)) {
        return undefined;
    }

    const current = storePath(root.path);
    const target = join(current, name);

    return current === recorded && inside(current, storePath(dirname(target))) ? target : undefined;
}
