/**
 * Move a bot between the Computer and Host in place (owner button): its sessions keep their ids and history, and
 * regular non-secret files are copied without overwriting between isolated roots (`~/Nadi/bots/<slug>` on Host
 * and `/nadi/bots/<slug>` ↔ `~/Nadi/computer/bots/<slug>` on the Computer), keeping originals intact.
 */
import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import { isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    InboxDoc,
    LiveDoc,
    type AgentState,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { canonicalHostPath, hostRealpath } from "../../runtime/paths.ts";
import {
    type BotPolicies,
    BotPoliciesDoc,
    HooksDoc,
    ScheduleDoc,
    type SessionMeta,
    SessionsDoc,
} from "../../storage/docs.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import {
    editAgentFile,
    NADI_SAVE,
    previewAgentFileEdit,
    readAgentFileForEdit,
} from "../agent-files/agent-file-edit.ts";
import {
    agentFileFolder,
    agentFilePolicy,
    agentFrontmatter,
    checkAgentFileFolder,
} from "../agent-files/agent-files.ts";
import { assertNotComputerWorkspace, hostBotsDir } from "./bot-workspaces.ts";
import { type BotPause, type BotProfile, hookPauseKey, slugOf } from "./bots.ts";
import {
    COMPUTER_HOME,
    COMPUTER_SHARED,
    COMPUTER_WORKSPACES_BOTS,
    hostWorkspacesDir,
    inRetiredComputerWorkspaces,
    retiredWorkspaceMessage,
} from "../computer/computer.ts";
import { DESKTOP_EXTENSION } from "../computer/access/desktop.ts";

type Side = BotProfile["kind"];
type Items = Record<string, SessionMeta>;
type Member = { id: number; from: string; to: string; session: boolean; archived: boolean };
type Route = { key: string; label: string };
type FileChange = { path: string; revision: string; from: string; to: string };
type Schedules =
    { items: Record<string, { id: string; text: string; ended?: unknown }> } | undefined;
type Hooks = { items: Record<string, { id: string; name: string; target: number }> } | undefined;
/** How preview (snapshots) and the commit (its transaction) read the same wake routes and run state. */
type Reader = {
    cwd(id: ConversationId): Promise<string | undefined>;
    schedules(id: ConversationId): Promise<Schedules>;
    hooks(): Promise<Hooks>;
    busy(id: ConversationId): Promise<boolean>;
};

export type MovePreview = {
    bot: string;
    from: Side;
    to: Side;
    members: Member[];
    blockers: { text: string; session?: number }[];
    routes: Route[];
    paused: string[];
    left: number[];
    file?: FileChange;
    finish?: FileChange;
    slug: string;
    digest: string;
};

type MoveBody = {
    preview?: unknown;
    finish?: unknown;
    resume?: unknown;
    from?: unknown;
    to?: unknown;
    digest?: unknown;
    revision?: unknown;
    pause?: unknown;
};

const CHANGED = "The bot changed since the preview; review it again.";

/** POST /api/bots/:id/move: preview, confirm, finish the agent file, or resume paused routes. */
export async function moveBot(
    app: NadiApp,
    user: User,
    id: ConversationId,
    request: MoveBody | null,
) {
    const body = request ?? {};

    requireMoveOwner(app, user, id);

    if (body.finish === true) {
        return finishMove(app, id, body.revision);
    }

    if (body.resume !== undefined) {
        return resumeRoutes(app, id, body.resume);
    }

    if (body.preview === true) {
        return previewMove(app, id);
    }

    return confirmMove(app, user, id, body);
}

function requireMoveOwner(app: NadiApp, user: User, id: ConversationId) {
    const owner = app.config.userById(user.id);

    if (owner?.role !== "owner" || owner.sessions !== undefined || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can move a bot.");
    }

    app.requireSee(owner, id);
}

function botAt(items: Items, id: ConversationId) {
    const meta = items[String(id)];

    if (meta?.bot === undefined) {
        throw new HttpError(404, "Not a bot.");
    }

    if (meta.bot.main === true) {
        throw new HttpError(409, "The main bot has its own Host cutover; it does not move here.");
    }

    return { meta, bot: meta.bot };
}

function computerBackingRoot(app: NadiApp, slug: string): string {
    return join(canonicalHostPath(hostWorkspacesDir(app.home)), "bots", slug);
}

function computerBackingPath(app: NadiApp, computerPath: string, slug: string): string {
    const computerRoot = `${COMPUTER_WORKSPACES_BOTS}/${slug}`;
    const backingRoot = computerBackingRoot(app, slug);

    return computerPath === computerRoot
        ? backingRoot
        : join(backingRoot, ...computerPath.slice(computerRoot.length + 1).split("/"));
}

function hostBotRoot(app: NadiApp, slug: string): string {
    return join(hostBotsDir(app.home), slug);
}

function atOrInside(root: string, path: string): boolean {
    const child = relative(root, path);

    return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function realDirChain(root: string, target: string): string[] {
    if (!atOrInside(root, target)) {
        throw new HttpError(409, `${target} is outside ${root}.`);
    }

    const rel = relative(root, target);

    if (rel === "") {
        return [root];
    }

    const dirs = [root];
    let current = root;

    for (const part of rel.split(sep)) {
        current = join(current, part);
        dirs.push(current);
    }

    return dirs;
}

function pathsOverlap(left: string, right: string): boolean {
    return atOrInside(left, right) || atOrInside(right, left);
}

function hostWorkspaceConflict(
    app: NadiApp,
    botId: string,
    hostFolder: string,
    items?: Items,
): string | undefined {
    const canonical = canonicalHostPath(hostFolder);

    if (items !== undefined) {
        for (const meta of Object.values(items)) {
            if (meta.bot === undefined || meta.bot.id === botId || meta.bot.kind !== "host") {
                continue;
            }

            const otherFolder = canonicalHostPath(meta.bot.workspacePath ?? meta.cwd);

            if (pathsOverlap(otherFolder, canonical)) {
                return `${hostFolder} overlaps ${meta.bot.name}'s Host workspace.`;
            }
        }

        return undefined;
    }

    for (const { bot: other, conversationId } of app.bots.list({ archived: true })) {
        if (other.id === botId || other.kind !== "host") {
            continue;
        }

        const otherFolder = canonicalHostPath(other.workspacePath ?? app.cwdOf(conversationId));

        if (pathsOverlap(otherFolder, canonical)) {
            return `${hostFolder} overlaps ${other.name}'s Host workspace.`;
        }
    }

    return undefined;
}

/** Pure Host-native <-> container-POSIX mapping for managed bot roots (`~/Nadi/bots/<slug>` <-> `/nadi/bots/<slug>`). */
export function translateBotMovePath(
    cwd: string,
    to: Side,
    slug: string,
    hostRoot: string,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    const computerRoot = `${COMPUTER_WORKSPACES_BOTS}/${slug}`;
    const hostMod = platform === "win32" ? win32 : posix;

    if (to === "host") {
        if (cwd === computerRoot) {
            return hostRoot;
        }

        if (cwd.startsWith(`${computerRoot}/`)) {
            const parts = cwd.slice(computerRoot.length + 1).split("/");

            return hostMod.join(hostRoot, ...parts);
        }

        return undefined;
    }

    const rel = hostMod.relative(hostRoot, cwd);

    if (rel === "") {
        return computerRoot;
    }

    if (!hostMod.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${hostMod.sep}`)) {
        const parts = rel.split(/[\\/]+/).filter(Boolean);

        return posix.join(computerRoot, ...parts);
    }

    return undefined;
}

/** Map between isolated managed roots (`~/Nadi/bots/<slug>` ↔ `/nadi/bots/<slug>`), or undefined when non-default. */
function translate(app: NadiApp, cwd: string, to: Side, slug: string): string | undefined {
    return translateBotMovePath(cwd, to, slug, hostBotRoot(app, slug));
}

function excludedCopyName(name: string): boolean {
    const low = name.toLowerCase();

    return (
        low.startsWith(".env") ||
        low.startsWith(".nadi-import-") ||
        low === "auth.json" ||
        low === ".netrc" ||
        low === ".npmrc" ||
        low === ".pypirc" ||
        low === ".git-credentials" ||
        low === ".ssh" ||
        low === "imported-from-computer" ||
        low === ".nadi-import.lock" ||
        (low.startsWith("id_") && !low.endsWith(".pub")) ||
        low.includes("credential") ||
        low.includes("secret") ||
        low.includes("token")
    );
}

function isRealDir(path: string): boolean {
    try {
        const st = lstatSync(path);

        return !st.isSymbolicLink() && st.isDirectory() && hostRealpath(path) === path;
    } catch {
        return false;
    }
}

function existingPathIsRealDir(path: string): boolean {
    const st = lstatSync(path, { throwIfNoEntry: false });

    if (st === undefined) {
        return true;
    }

    return !st.isSymbolicLink() && st.isDirectory() && hostRealpath(path) === path;
}

function ensureRealDirs(dirs: readonly string[]): void {
    for (const dir of dirs) {
        const existing = lstatSync(dir, { throwIfNoEntry: false });

        if (existing === undefined) {
            mkdirSync(dir, { mode: 0o700 });
        }

        if (!isRealDir(dir)) {
            throw new HttpError(409, `${dir} must be a real directory, not a file or link.`);
        }
    }
}

/** Explicit no-overwrite copy of regular non-secret files; skips symlinks/special files/conflicts and keeps originals. */
function copyBotWorkspaceNoOverwrite(srcDir: string, dstDir: string): void {
    if (!isRealDir(srcDir)) {
        throw new HttpError(409, `Source workspace must be a real directory: ${srcDir}`);
    }

    if (!isRealDir(dstDir)) {
        throw new HttpError(409, `Destination workspace must be a real directory: ${dstDir}`);
    }

    const buf = Buffer.allocUnsafe(64 * 1024);

    function walk(src: string, dst: string): void {
        for (const entry of readdirSync(src, { withFileTypes: true })) {
            if (excludedCopyName(entry.name)) {
                continue;
            }

            const srcPath = join(src, entry.name);
            const dstPath = join(dst, entry.name);
            const srcStat = lstatSync(srcPath, { throwIfNoEntry: false });

            if (srcStat === undefined || srcStat.isSymbolicLink()) {
                continue;
            }

            if (srcStat.isDirectory()) {
                const dstStat = lstatSync(dstPath, { throwIfNoEntry: false });

                if (dstStat === undefined) {
                    mkdirSync(dstPath, { mode: (srcStat.mode & 0o777) | 0o700 });
                } else if (dstStat.isSymbolicLink() || !dstStat.isDirectory()) {
                    continue;
                }

                walk(srcPath, dstPath);
                continue;
            }

            if (!srcStat.isFile()) {
                continue;
            }

            if (lstatSync(dstPath, { throwIfNoEntry: false }) !== undefined) {
                continue;
            }

            let srcFd: number | undefined;
            let dstFd: number | undefined;
            let createdDst = false;

            try {
                const noFollow = constants.O_NOFOLLOW ?? 0;
                const nonBlock = constants.O_NONBLOCK ?? 0;

                srcFd = openSync(srcPath, constants.O_RDONLY | noFollow | nonBlock);
                const live = fstatSync(srcFd);

                if (!live.isFile()) {
                    continue;
                }

                dstFd = openSync(
                    dstPath,
                    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
                    0o600,
                );
                createdDst = true;

                for (;;) {
                    const bytes = readSync(srcFd, buf, 0, buf.length, null);

                    if (bytes === 0) {
                        break;
                    }

                    let offset = 0;

                    while (offset < bytes) {
                        offset += writeSync(dstFd, buf, offset, bytes - offset);
                    }
                }

                try {
                    fchmodSync(dstFd, live.mode & 0o777);
                } catch {
                    // Best-effort mode preservation on filesystems without POSIX chmod.
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                    continue;
                }

                if (createdDst) {
                    try {
                        unlinkSync(dstPath);
                    } catch {
                        // Best-effort cleanup of a partial newly-created file.
                    }
                }

                throw error;
            } finally {
                if (dstFd !== undefined) {
                    closeSync(dstFd);
                }

                if (srcFd !== undefined) {
                    closeSync(srcFd);
                }
            }
        }
    }

    walk(srcDir, dstDir);
}

/** A conversation moves when its nearest non-caller-local named binding is this bot, or it has none and is in its sessions. */
function belongs(
    app: NadiApp,
    named: NonNullable<BotPolicies["namedChildren"]>,
    roots: Set<number>,
    botId: string,
    id: ConversationId,
): boolean {
    for (let at: ConversationId | undefined = id; at !== undefined; at = app.parentOf(at)) {
        const entry = named[String(at)];

        if (entry !== undefined) {
            return entry.bot === botId && entry.callerLocal !== true;
        }
    }

    return roots.has(Number(app.rootOf(id)));
}

/** The original, its fresh sessions (archived too), their subagents, and non-caller-local named children bound to this bot. */
function moveSet(
    app: NadiApp,
    items: Items,
    policies: BotPolicies,
    id: ConversationId,
    botId: string,
) {
    const roots = new Set([
        Number(id),
        ...Object.entries(items)
            .filter(([, meta]) => meta.profileSession?.anchor === Number(id))
            .map(([key]) => Number(key)),
    ]);
    const named = policies.namedChildren ?? {};
    const ownNamed = Object.entries(named).filter(
        ([, entry]) => entry.bot === botId && entry.callerLocal !== true,
    );
    const candidates = [
        ...[...roots].map((root) => root as unknown as ConversationId),
        ...ownNamed.map(([child]) => app.rootOf(Number(child) as unknown as ConversationId)),
    ].flatMap((root) => app.conversationsOf(root));

    return [...new Set(candidates.map(Number))]
        .filter((each) => belongs(app, named, roots, botId, each as unknown as ConversationId))
        .sort((a, b) => a - b);
}

async function members(
    app: NadiApp,
    items: Items,
    ids: number[],
    to: Side,
    slug: string,
    read: Reader,
): Promise<Member[]> {
    const found: Member[] = [];

    for (const each of ids) {
        const from = (await read.cwd(each as unknown as ConversationId)) ?? "";
        const meta = items[String(each)];

        found.push({
            id: each,
            from,
            to: translate(app, from, to, slug) ?? "",
            session: meta !== undefined,
            archived: meta?.archived === true,
        });
    }

    return found;
}

function snapshotReader(app: NadiApp): Reader {
    return {
        cwd: async (id) => (await app.harness.snapshot(AgentDoc, id, context))?.cwd,
        schedules: (id) => app.harness.snapshot(ScheduleDoc, id, context),
        hooks: () => app.harness.snapshot(HooksDoc, context),
        busy: async (id) =>
            Boolean((await app.harness.snapshot(LiveDoc, id, context))?.run) ||
            ((await app.harness.snapshot(InboxDoc, id, context))?.items.length ?? 0) > 0,
    };
}

function txReader(tx: Tx): Reader {
    return {
        cwd: async (id) => (await tx.doc(AgentDoc, id)).cwd,
        schedules: (id) => tx.doc(ScheduleDoc, id),
        hooks: () => tx.doc(HooksDoc),
        busy: async (id) =>
            Boolean((await tx.doc(LiveDoc, id)).run) ||
            (await tx.doc(InboxDoc, id)).items.length > 0,
    };
}

function busyText(session: number): string {
    return `Wait until session #${session} has no running or queued work, then move.`;
}

type Digest = { botId: string; from: Side; to: Side; set: Member[]; items: Items };

/** Binds a confirm to what the preview showed; for Host, also the routes its picker listed. */
function digestOf({ botId, from, to, set, items }: Digest, routes: Route[], revision = "") {
    const rows = set.map(({ id, from: cwd }) => [id, cwd, items[String(id)]?.cwd ?? null]);
    const shown = to === "host" ? routes.map(({ key, label }) => `${key}\n${label}`).sort() : [];
    const routeHash = createHash("sha256").update(JSON.stringify(shown)).digest("hex");

    return createHash("sha256")
        .update(JSON.stringify({ botId, from, to, rows, revision, routeHash }))
        .digest("hex");
}

function effectiveFolder(source: string) {
    return agentFileFolder(agentFilePolicy(agentFrontmatter(source).frontmatter).fields);
}

function shownFolder(folder: ReturnType<typeof effectiveFolder>): string {
    return folder.folder ?? folder.computerFolder ?? folder.folderError ?? "(default workspace)";
}

/** The agent file's `nadiFolder` set to `value`, previewed at its current revision. Throws a reason to block. */
function fileChange(bot: BotProfile, value: string, kind: Side): FileChange | undefined {
    if (bot.file === undefined) {
        return undefined;
    }

    if (bot.fileClaimReleased === true) {
        throw new Error("The retired bot's agent file is unavailable.");
    }

    const read = readAgentFileForEdit(bot.file);
    const { next } = previewAgentFileEdit(read.source, { nadiFolder: value }, NADI_SAVE);
    const after = effectiveFolder(next);
    const selects =
        kind === "host"
            ? after.folder === value
            : after.folder === undefined && after.computerFolder === value;

    if (after.folderError !== undefined || !selects) {
        throw new Error(`The agent file's nadiFolder cannot be set to ${value}.`);
    }

    const from = shownFolder(effectiveFolder(read.source));

    return { path: bot.file, revision: read.revision, from, to: value };
}

/**
 * A file left behind by an earlier move: it names the other side, or another folder on this one (a Computer
 * override, or the default workspace, counts). Finish move writes the bot's folder at the file's revision.
 */
function finishChange(bot: BotProfile, cwd: string): FileChange | undefined {
    if (bot.file === undefined || bot.fileClaimReleased === true) {
        return undefined;
    }

    try {
        const folder = effectiveFolder(readAgentFileForEdit(bot.file).source);

        checkAgentFileFolder(folder, bot.kind, cwd);

        if (bot.kind === "host" || computerFolderOf(bot, folder.computerFolder) === cwd) {
            return undefined;
        }
    } catch {
        // A file that names another side, or does not parse, falls through to the repair below.
    }

    try {
        return fileChange(bot, cwd, bot.kind);
    } catch {
        return undefined;
    }
}

/** Where a Computer bot's fresh sessions start: its file's folder, else `/nadi/bots/<slug>`. */
function computerFolderOf(bot: BotProfile, override: string | undefined): string | undefined {
    if (override !== undefined || bot.computerSlug === undefined) {
        return override;
    }

    return `${COMPUTER_WORKSPACES_BOTS}/${bot.computerSlug}`;
}

type Check = { app: NadiApp; bot: BotProfile; original: string; to: Side; slug: string };

/** Folders that cannot carry the original and its fresh sessions to the other side as one workspace. */
function workspaceBlockers({ app, bot, original, to, slug }: Check): string[] {
    const blockers: string[] = [];
    const defaultComputer = `${COMPUTER_WORKSPACES_BOTS}/${slug}`;
    const fresh =
        bot.kind === "computer"
            ? (freshComputerFolder(app, bot) ?? defaultComputer)
            : (bot.workspacePath ?? original);

    if (bot.kind === "computer" && bot.computerSlug === undefined) {
        blockers.push("This bot has no Computer workspace name yet.");
    }

    if (fresh !== original) {
        blockers.push(
            `New sessions start in ${fresh}, not the original's ${original}: make them one folder first.`,
        );
    }

    const computerSide = to === "host" ? original : translate(app, original, "computer", slug);
    const hostSide = to === "computer" ? original : translate(app, original, "host", slug);

    if (to === "computer" && bot.file === undefined && computerSide !== defaultComputer) {
        blockers.push(
            `Without an agent file, new sessions on the Computer would use ${defaultComputer}, not ${original}.`,
        );
    }

    const computerClash =
        computerSide === undefined
            ? undefined
            : app.bots.computerWorkspaceConflict(computerSide, bot.id);

    if (computerClash !== undefined) {
        blockers.push(computerClash);
    }

    const hostClash =
        hostSide === undefined ? undefined : hostWorkspaceConflict(app, bot.id, hostSide);

    if (hostClash !== undefined) {
        blockers.push(hostClash);
    }

    return blockers;
}

/** Where a Computer bot's agent file sends its fresh sessions, when it names a folder. */
function freshComputerFolder(app: NadiApp, bot: BotProfile): string | undefined {
    return bot.file === undefined ? undefined : app.bots.boundAgentFile(bot)?.computerFolder;
}

/** Each moving folder: inside the original's, mappable to isolated managed roots, and canonical on Host. */
function memberBlockers(app: NadiApp, set: Member[], original: string, to: Side, slug: string) {
    const destHostRoot = hostBotRoot(app, slug);
    const computerRoot = `${COMPUTER_WORKSPACES_BOTS}/${slug}`;
    const nadiRoot = join(canonicalHostPath(app.home), "Nadi");
    const blockers: { text: string; session: number }[] = [];
    const block = (member: Member, text: string) => blockers.push({ text, session: member.id });

    for (const member of set) {
        if (inRetiredComputerWorkspaces(member.from)) {
            block(member, retiredWorkspaceMessage(member.from));
        } else if (
            member.from.startsWith(`${COMPUTER_HOME}/`) ||
            member.from.startsWith("/home/noid/")
        ) {
            block(
                member,
                `${member.from} is in the Computer volume: move this bot's sessions into ${COMPUTER_WORKSPACES_BOTS} first.`,
            );
        } else if (
            member.from === COMPUTER_SHARED ||
            member.from.startsWith(`${COMPUTER_SHARED}/`)
        ) {
            block(member, `${COMPUTER_SHARED} is shared by every bot; it is not a bot workspace.`);
        } else if (
            to === "host"
                ? member.from !== original && !member.from.startsWith(`${original}/`)
                : !atOrInside(original, member.from)
        ) {
            block(member, `${member.from} is outside the bot's workspace ${original}.`);
        } else if (member.to === "") {
            block(
                member,
                `${member.from} cannot be mapped automatically between ${destHostRoot} and ${computerRoot}.`,
            );
        } else if (to === "host") {
            let guardError: string | undefined;

            try {
                assertNotComputerWorkspace(app, member.to);
            } catch (error) {
                guardError = describe(error);
            }

            const srcBacking = computerBackingPath(app, member.from, slug);
            const dstHost = canonicalHostPath(member.to);

            if (guardError !== undefined) {
                block(member, guardError);
            } else if (!isRealDir(srcBacking)) {
                block(member, `${srcBacking} must be an existing directory, not a link.`);
            } else if (
                !atOrInside(nadiRoot, dstHost) ||
                !realDirChain(nadiRoot, dstHost).every(existingPathIsRealDir)
            ) {
                block(member, `${member.to} must be a real directory, not a file or link.`);
            } else if (app.hasConversationEnv(member.id as unknown as ConversationId)) {
                block(member, "This session runs in an isolated environment.");
            }
        } else {
            let guardError: string | undefined;

            try {
                assertNotComputerWorkspace(app, member.from);
            } catch (error) {
                guardError = describe(error);
            }

            const dstBacking = computerBackingPath(app, member.to, slug);

            if (guardError !== undefined) {
                block(member, guardError);
            } else if (!isRealDir(member.from)) {
                block(member, `${member.from} must be an existing directory, not a link.`);
            } else if (
                !atOrInside(nadiRoot, dstBacking) ||
                !realDirChain(nadiRoot, dstBacking).every(existingPathIsRealDir)
            ) {
                block(member, `${dstBacking} must be a real directory, not a file or link.`);
            } else if (app.hasConversationEnv(member.id as unknown as ConversationId)) {
                block(member, "This session runs in an isolated environment.");
            }
        }
    }

    return blockers;
}

async function wakeRoutes(read: Reader, bot: BotProfile, set: Member[]): Promise<Route[]> {
    const routes: Route[] = [];
    const sessions = new Set(set.filter((each) => each.session).map((each) => each.id));

    for (const session of sessions) {
        const id = session as unknown as ConversationId;
        const schedules = await read.schedules(id);

        for (const schedule of Object.values(schedules?.items ?? {})) {
            if (schedule.ended !== undefined) {
                continue;
            }

            routes.push({
                key: `routine:${session}/${schedule.id}`,
                label: `Routine: ${schedule.text}`,
            });
        }
    }

    const hooks = await read.hooks();

    for (const hook of Object.values(hooks?.items ?? {})) {
        if (sessions.has(hook.target)) {
            routes.push({ key: `hook:${hookPauseKey(hook.id)}`, label: `Webhook: ${hook.name}` });
        }
    }

    routes.push({ key: "mail", label: `Bot messages to ${bot.name}` });
    routes.push({ key: "delegations", label: `Delegations to ${bot.name}` });

    return routes;
}

function pausedKeys(paused: BotPause | undefined): string[] {
    return [
        ...(paused?.routines ?? []).map((key) => `routine:${key}`),
        ...(paused?.hooks ?? []).map((key) => `hook:${key}`),
        ...(paused?.mail === true ? ["mail"] : []),
        ...(paused?.delegations === true ? ["delegations"] : []),
    ];
}

function pauseOf(keys: string[], at: number): BotPause | undefined {
    const strip = (prefix: string) =>
        keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    const routines = strip("routine:");
    const hooks = strip("hook:");
    const pause: BotPause = {
        ...(routines.length > 0 ? { routines } : {}),
        ...(hooks.length > 0 ? { hooks } : {}),
        ...(keys.includes("mail") ? { mail: true as const } : {}),
        ...(keys.includes("delegations") ? { delegations: true as const } : {}),
        at,
    };

    return Object.keys(pause).length > 1 ? pause : undefined;
}

async function snapshotState(app: NadiApp) {
    const items = (await app.harness.snapshot(SessionsDoc, context))?.items ?? {};
    const policies = (await app.harness.snapshot(BotPoliciesDoc, context)) ?? { bots: {} };

    return { items, policies };
}

/** Read-only: never starts the Computer or writes a file. */
export async function previewMove(app: NadiApp, id: ConversationId): Promise<MovePreview> {
    const { items, policies } = await snapshotState(app);
    const { meta, bot } = botAt(items, id);
    const to: Side = bot.kind === "host" ? "computer" : "host";
    const slug = bot.computerSlug ?? app.bots.freeSlug(slugOf(bot.name));
    const read = snapshotReader(app);
    const set = await members(
        app,
        items,
        moveSet(app, items, policies, id, bot.id),
        to,
        slug,
        read,
    );
    const original = meta.cwd;
    const target = translate(app, original, to, slug) ?? "";
    const blockers: MovePreview["blockers"] = [
        ...memberBlockers(app, set, original, to, slug),
        ...workspaceBlockers({ app, bot, original, to, slug }).map((text) => ({ text })),
    ];

    // Shown before confirm; the commit checks it again and decides.
    for (const member of set) {
        if (await read.busy(member.id as unknown as ConversationId)) {
            blockers.push({ text: busyText(member.id), session: member.id });
        }
    }

    const workspaceReady =
        (await app.computer.hasWorkspaceBind()) || (await app.computer.managedWorkspaceReady());

    if (!workspaceReady) {
        blockers.push({
            text: "The Computer has no writable ~/Nadi/computer (/nadi) workspace bind.",
        });
    }

    const finish = finishChange(bot, original);
    let file: FileChange | undefined;

    if (finish !== undefined) {
        blockers.push({
            text: "The agent file still names the previous folder: use Finish move first.",
        });
    } else if (target !== "") {
        try {
            file = fileChange(bot, target, to);
        } catch (error) {
            blockers.push({ text: describe(error) });
        }
    }

    const sessions = new Set(set.map((each) => each.id));
    const left = Object.entries(items)
        .filter(
            ([key, each]) =>
                sessions.has(each.botStartedFrom ?? -1) &&
                app.onHost(Number(key) as unknown as ConversationId),
        )
        .map(([key]) => Number(key));

    const routes = await wakeRoutes(read, bot, set);

    return {
        bot: bot.id,
        from: bot.kind,
        to,
        members: set,
        blockers,
        routes,
        paused: pausedKeys(bot.paused),
        left: to === "computer" ? left : [],
        ...(file === undefined ? {} : { file }),
        ...(finish === undefined ? {} : { finish }),
        slug,
        digest: digestOf({ botId: bot.id, from: bot.kind, to, set, items }, routes, file?.revision),
    };
}

function withDesktop(extensions: AgentState["extensions"], on: boolean): AgentState["extensions"] {
    if (Array.isArray(extensions)) {
        const rest = extensions.filter((name) => name !== DESKTOP_EXTENSION);

        return on ? [...rest, DESKTOP_EXTENSION] : rest;
    }

    const add = (extensions?.add ?? []).filter((name) => name !== DESKTOP_EXTENSION);
    const remove = (extensions?.remove ?? []).filter((name) => name !== DESKTOP_EXTENSION);

    return on
        ? { add: [...add, DESKTOP_EXTENSION], ...(remove.length > 0 ? { remove } : {}) }
        : { add, remove: [...remove, DESKTOP_EXTENSION] };
}

function movedProfile(bot: BotProfile, preview: MovePreview, original: string, pause?: BotPause) {
    const { workspacePath: _workspace, paused: _paused, ...rest } = bot;

    return preview.to === "host"
        ? {
              ...rest,
              kind: "host" as const,
              workspacePath: original,
              ...(pause ? { paused: pause } : {}),
          }
        : { ...rest, kind: "computer" as const, computerSlug: preview.slug };
}

/** One commit: recheck the set against the preview, require every conversation idle, then switch placement. */
async function applyMove(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    preview: MovePreview,
    pause?: BotPause,
) {
    const items = (await tx.doc(SessionsDoc)).items;
    const policies = await tx.doc(BotPoliciesDoc);
    const meta = items[String(id)];

    if (meta?.bot === undefined || meta.bot.kind !== preview.from) {
        throw new HttpError(409, CHANGED);
    }

    const read = txReader(tx);
    const ids = moveSet(app, items, policies, id, meta.bot.id);
    const set = await members(app, items, ids, preview.to, preview.slug, read);
    const routes = await wakeRoutes(read, meta.bot, set);
    const shown = { botId: meta.bot.id, from: preview.from, to: preview.to, set, items };

    if (digestOf(shown, routes, preview.file?.revision) !== preview.digest) {
        throw new HttpError(409, CHANGED);
    }

    const original = set.find((member) => member.id === Number(id))!;
    const hostSide = preview.to === "host" ? original.to : original.from;
    const computerSide = preview.to === "computer" ? original.to : original.from;
    const overlap =
        hostWorkspaceConflict(app, meta.bot.id, hostSide, items) ??
        app.bots.computerWorkspaceConflict(computerSide, meta.bot.id);

    if (overlap !== undefined) {
        throw new HttpError(409, overlap);
    }

    for (const member of set) {
        if (await read.busy(member.id as unknown as ConversationId)) {
            throw new HttpError(409, busyText(member.id));
        }

        if (preview.to === "host") {
            assertNotComputerWorkspace(app, member.to);
        }
    }

    for (const member of set) {
        const agent = await tx.doc(AgentDoc, member.id as unknown as ConversationId);
        const named = policies.namedChildren?.[String(member.id)];

        agent.cwd = member.to;
        agent.extensions = withDesktop(
            agent.extensions,
            preview.to === "computer" && member.session,
        );

        if (items[String(member.id)] !== undefined) {
            items[String(member.id)]!.cwd = member.to;
        }

        if (named !== undefined) {
            named.cwd = member.to;
        }
    }

    meta.bot = movedProfile(meta.bot, preview, original.to, pause);
    meta.updatedAt = Date.now();
}

function checkedPause(value: unknown, preview: MovePreview): string[] {
    const keys = value === undefined ? [] : value;
    const known = new Set(preview.routes.map((route) => route.key));

    if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string" && known.has(key))) {
        throw new HttpError(400, "pause must list routes from the preview.");
    }

    return keys as string[];
}

async function confirmMove(app: NadiApp, user: User, id: ConversationId, body: MoveBody) {
    const preview = await previewMove(app, id);

    if (body.from !== preview.from || body.to !== preview.to || body.digest !== preview.digest) {
        throw new HttpError(409, CHANGED);
    }

    if (preview.blockers.length > 0) {
        throw new HttpError(409, preview.blockers[0]!.text);
    }

    const keys = preview.to === "host" ? checkedPause(body.pause, preview) : [];
    const originalMember = preview.members.find((each) => each.id === Number(id))!;
    const target = originalMember.to;
    const nadiRoot = join(canonicalHostPath(app.home), "Nadi");

    if (preview.to === "host") {
        const srcDir = computerBackingPath(app, originalMember.from, preview.slug);
        const dstDir = canonicalHostPath(target);
        const overlap =
            hostWorkspaceConflict(app, preview.bot, dstDir) ??
            app.bots.computerWorkspaceConflict(originalMember.from, preview.bot);

        if (overlap !== undefined) {
            throw new HttpError(409, overlap);
        }

        assertNotComputerWorkspace(app, dstDir);
        ensureRealDirs(realDirChain(nadiRoot, dstDir));
        copyBotWorkspaceNoOverwrite(srcDir, dstDir);
    } else {
        const computerReady = (await app.computer.hasWorkspaceBind())
            ? await app.computer.writableWorkspace(target)
            : await app.computer.managedWorkspaceReady();

        if (!computerReady) {
            throw new HttpError(409, "Computer unavailable; try again.");
        }

        const srcDir = canonicalHostPath(originalMember.from);
        const dstDir = computerBackingPath(app, target, preview.slug);
        const overlap =
            hostWorkspaceConflict(app, preview.bot, srcDir) ??
            app.bots.computerWorkspaceConflict(target, preview.bot);

        if (overlap !== undefined) {
            throw new HttpError(409, overlap);
        }

        ensureRealDirs(realDirChain(nadiRoot, dstDir));
        copyBotWorkspaceNoOverwrite(srcDir, dstDir);
    }

    await app.harness.commit(
        (tx) => applyMove(app, tx, id, preview, pauseOf(keys, app.now())),
        context,
    );
    const fileError = writeFile(preview.file);

    await announce(app, user, preview, fileError);

    return {
        moved: true,
        ...(fileError === undefined ? {} : { fileError }),
        status: await previewMove(app, id),
    };
}

/** After the commit: a failure leaves the move done and Finish move to do. */
function writeFile(change: FileChange | undefined): string | undefined {
    if (change === undefined) {
        return undefined;
    }

    try {
        editAgentFile(
            change.path,
            change.revision,
            { nadiFolder: change.to },
            { ...NADI_SAVE, guardPermissions: true },
        );

        return undefined;
    } catch (error) {
        return describe(error);
    }
}

async function announce(app: NadiApp, user: User, preview: MovePreview, fileError?: string) {
    const where =
        preview.to === "host"
            ? "Host: commands now run on this machine, unsandboxed"
            : "the Computer: commands now run in its container";

    for (const member of preview.members) {
        const id = member.id as unknown as ConversationId;

        if (member.session && !member.archived) {
            await app.commands
                .note(
                    id,
                    user,
                    `moved this bot to ${where}; this folder is now ${member.to} (regular non-secret files were copied without overwriting; originals remain in ${member.from})`,
                )
                .catch(() => {});
        }

        app.resetPreloadedSkills(id);
        app.invalidateSkillPickerFor(id);
    }

    // The sheet says a move went well; every owner tab hears when the agent file still needs Finish move.
    if (fileError !== undefined) {
        app.ownerNotice(
            "warning",
            `Moved the bot, but its agent file was not updated (${fileError}). Use Finish move in Edit bot → Manage.`,
        );
    }
}

/** Write only the agent file, at the revision the owner saw; never changes placement. */
async function finishMove(app: NadiApp, id: ConversationId, revision: unknown) {
    const { meta, bot } = botAt((await snapshotState(app)).items, id);
    const finish = finishChange(bot, meta.cwd);

    if (finish === undefined) {
        throw new HttpError(
            409,
            "No repair is currently available. Refresh and check the agent file.",
        );
    }

    if (finish.revision !== revision) {
        throw new HttpError(409, "The agent file changed; check it and try again.");
    }

    const error = writeFile(finish);

    if (error !== undefined) {
        throw new HttpError(409, `The agent file was not changed: ${error}`);
    }

    return { finished: true, status: await previewMove(app, id) };
}

async function resumeRoutes(app: NadiApp, id: ConversationId, value: unknown) {
    if (!Array.isArray(value) || !value.every((key) => typeof key === "string")) {
        throw new HttpError(400, "resume must list paused routes.");
    }

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        if (meta?.bot === undefined) {
            throw new HttpError(404, "Not a bot.");
        }

        const { paused, ...rest } = meta.bot;
        const kept = pauseOf(
            pausedKeys(paused).filter((key) => !value.includes(key)),
            paused?.at ?? app.now(),
        );

        meta.bot = { ...rest, ...(kept === undefined ? {} : { paused: kept }) };
    }, context);

    return { resumed: true, status: await previewMove(app, id) };
}
