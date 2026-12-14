/** Whole-source editing for an active, owner-visible bot anchor. */
import { accessSync, constants, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { requireOwner } from "../bots/owner.ts";
import {
    agentFileRevision,
    checkAgentFilePermissions,
    compareAndReplaceAgentFile,
    readAgentFileForEdit,
} from "./agent-file-edit.ts";
import {
    type AgentFile,
    agentFileModel,
    agentFrontmatter,
    checkAgentFileFolder,
} from "./agent-files.ts";

type Anchor = { app: NadiApp; user: User; id: ConversationId };

export function rawAgentFileAnchor({ app, user, id }: Anchor) {
    const why = "Only the owner can edit an agent file.";

    requireOwner(user, why);

    if (user.sessions !== undefined) {
        throw new HttpError(403, why);
    }

    app.requireSee(user, id);
    const meta = app.sessionMeta(id);
    const bot = meta?.bot;

    if (meta === undefined || bot?.file === undefined) {
        throw new HttpError(404, "Not a bot from an agent file.");
    }

    if (meta.archived === true || bot.fileGone === true || bot.fileClaimReleased === true) {
        throw new HttpError(409, "This bot's agent file is no longer available.");
    }

    return { bot, path: bot.file, cwd: meta.cwd };
}

export function editableAgentSource(path: string) {
    try {
        const stat = lstatSync(path);

        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o222) === 0) {
            throw new HttpError(409, "The agent file must be a writable file without links.");
        }

        accessSync(path, constants.R_OK | constants.W_OK);
        accessSync(dirname(path), constants.W_OK | constants.X_OK);
        const before = readAgentFileForEdit(path);
        const guard = checkAgentFilePermissions(path);

        return { before, guard };
    } catch (error) {
        const message = (error as NodeJS.ErrnoException).code
            ? "The agent file or its folder is missing or not writable."
            : (error as Error).message;

        throw new HttpError(409, message);
    }
}

function checkBinding(file: AgentFile | undefined, kind: "computer" | "host", cwd: string) {
    if (file === undefined) {
        throw new HttpError(
            409,
            "The agent file must keep its current binding and working folder.",
        );
    }

    agentFileModel(file);
    checkAgentFileFolder(file, kind, cwd);

    return file;
}

function rawSnapshot(anchor: Anchor) {
    const { app, id } = anchor;
    const { bot, path, cwd } = rawAgentFileAnchor(anchor);

    if (!app.bots.agentFolders().includes(dirname(path)) || !path.endsWith(".md")) {
        throw new HttpError(409, "The bound file is not in an agent-file folder.");
    }

    const { before, guard } = editableAgentSource(path);
    let bound: AgentFile;

    try {
        bound = checkBinding(app.bots.boundAgentFile(bot, before.source), bot.kind, cwd);
    } catch (error) {
        throw new HttpError(409, (error as Error).message);
    }

    // Identical bytes at a different binding are not the same revision.
    const revisionFor = (content: string) =>
        agentFileRevision(JSON.stringify([id, bot.id, path, guard.revision, content]));

    return { bot, path, cwd, before, guard, bound, revisionFor };
}

export function readRawAgentFile(anchor: Anchor) {
    const { path, before, bound, revisionFor } = rawSnapshot(anchor);

    return {
        path,
        source: before.source,
        revision: revisionFor(before.revision),
        notices: bound.settingsNotices ?? [],
    };
}

function checkHeader(before: string, next: string) {
    const { frontmatter: previous, hasHeader: hadHeader } = agentFrontmatter(before);
    const { frontmatter: current, hasHeader } = agentFrontmatter(next);

    if (hadHeader && !hasHeader) {
        throw new HttpError(400, "Keep the opening and closing --- lines around the frontmatter.");
    }

    for (const key of ["name", "main"]) {
        if (
            Object.hasOwn(previous, key) !== Object.hasOwn(current, key) ||
            !isDeepStrictEqual(previous[key], current[key])
        ) {
            throw new HttpError(400, "name and main cannot change here.");
        }
    }
}

function validateCandidate(app: NadiApp, snapshot: ReturnType<typeof rawSnapshot>, next: string) {
    const { bot, cwd, before, bound } = snapshot;

    try {
        checkHeader(before.source, next);
        const candidate = checkBinding(app.bots.boundAgentFile(bot, next), bot.kind, cwd);

        if (bound.name !== candidate.name) {
            throw new HttpError(400, "The bot's resolved name cannot change here.");
        }

        return candidate.settingsNotices ?? [];
    } catch (error) {
        throw new HttpError(400, (error as Error).message);
    }
}

function replaceRawAgentFile(anchor: Anchor, expectedRevision: string, next: string) {
    const snapshot = rawSnapshot(anchor);
    const { path, before, guard, revisionFor } = snapshot;

    if (expectedRevision !== revisionFor(before.revision)) {
        throw new HttpError(409, "The agent file changed. Reload it before saving.");
    }

    const notices = validateCandidate(anchor.app, snapshot, next);
    let changed: boolean;

    try {
        changed = compareAndReplaceAgentFile(path, before, next, guard);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== undefined) {
            throw new HttpError(409, "The agent file or its folder changed or is not writable.");
        }

        throw new HttpError(409, (error as Error).message);
    }

    return { changed, revision: revisionFor(agentFileRevision(next)), notices };
}

export async function saveRawAgentFile(anchor: Anchor, expectedRevision: string, next: string) {
    // Keep the entire check and synchronous replacement on the delegation admission line.
    const { changed, revision, notices } = await anchor.app.harness.commit(
        () => replaceRawAgentFile(anchor, expectedRevision, next),
        BACKGROUND_CONTEXT,
    );

    if (changed) {
        // A refresh failure must not report the completed file replacement as a failed write.
        await anchor.app.bots.resyncAgentFiles().catch(() => {
            notices.push("The file was saved, but bot settings could not refresh yet.");
        });
    }

    return { revision, notices };
}
