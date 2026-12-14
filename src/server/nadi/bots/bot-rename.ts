import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import {
    BotPoliciesDoc,
    type BotPolicies,
    type SessionMeta,
    SessionsDoc,
} from "../../storage/docs.ts";
import {
    agentFileRevision,
    NADI_SAVE,
    previewAgentFileEdit,
    stageAgentFileReplacement,
} from "../agent-files/agent-file-edit.ts";
import { editableAgentSource, rawAgentFileAnchor } from "../agent-files/agent-file-raw.ts";
import {
    agentFileInventory,
    agentFileName,
    agentFilesSignature,
    agentFrontmatter,
    checkAgentFileFolder,
    MAX_AGENT_NAME,
    parseDelegates,
    readAgentSource,
} from "../agent-files/agent-files.ts";
import type { ToolSelection } from "../tools/policy-types.ts";
import type { BotProfile } from "./bots.ts";

export type BotRenameRequest = {
    botId?: unknown;
    oldName?: unknown;
    name?: unknown;
    revision?: unknown;
    path?: unknown;
};
type Rename = { id: string; from: string; to: string; revision?: string; path?: string };
type Names = { from: string; to: string };
type FileEdit = { path: string; next: string } & ReturnType<typeof editableAgentSource>;
type PendingRename = {
    rename: Rename;
    writes: Map<string, { before: string; after: string }>;
    saved: Set<string>;
    db: string;
    backup?: string;
};

// A returned partial result can be retried on this server. Never infer a repair from dangling grants.
const pending = new WeakMap<NadiApp, PendingRename>();

export function botNameClash(
    app: NadiApp,
    items: Record<string, SessionMeta>,
    name: string,
    own?: ConversationId,
) {
    const key = name.toLowerCase();
    const repair = pending.get(app);

    return (
        (repair !== undefined && repair.rename.to.toLowerCase() === key) ||
        Object.entries(items).some(
            ([id, { bot, archived }]) =>
                id !== String(own) &&
                bot !== undefined &&
                !archived &&
                bot.name.toLowerCase() === key,
        )
    );
}

function rewrite(list: ToolSelection["delegates"], { from, to }: Names): string[] | undefined {
    if (!Array.isArray(list) || from === to) {
        return undefined;
    }

    const normalized = parseDelegates(list) as string[];

    if (normalized.includes(to)) {
        throw new HttpError(409, `A delegation list already grants “${to}”.`);
    }

    if (normalized.includes(from)) {
        return [...new Set(normalized.map((name) => (name === from ? to : name)))];
    }
}

function assertRosterAvailable(
    items: Record<string, SessionMeta>,
    anchor: ConversationId,
    names: Names,
) {
    for (const [id, { bot }] of Object.entries(items)) {
        if (bot === undefined || id === String(anchor) || bot.fileClaimReleased === true) {
            continue;
        }

        const key = bot.name.toLowerCase();

        if (key === names.from || key === names.to) {
            throw new HttpError(
                409,
                `There is a bot called ${bot.name} already, including retired bots.`,
            );
        }
    }
}

function planPolicyEdits(
    items: Record<string, SessionMeta>,
    policies: BotPolicies,
    names: Names,
    plan: ReturnType<typeof planFiles>,
) {
    const edits = [];

    for (const { bot } of Object.values(items)) {
        if (bot === undefined || bot.main === true || bot.fileClaimReleased === true) {
            continue;
        }

        const policy = policies.bots[bot.id];
        const selection = bot.file === undefined ? policy?.override : policy?.file;

        if (selection === undefined) {
            continue;
        }

        // Ordinary file lists are authoritative. A background sync may already have projected
        // a completed write on retry. Only independent DB grants need their own retry identity.
        const mirror = bot.file !== undefined && plan.ordinaryFiles.has(bot.file);
        const delegates = mirror
            ? plan.rewrittenLists.get(bot.file!)
            : rewrite(selection.delegates, names);

        if (delegates !== undefined) {
            edits.push({ id: bot.id, selection, delegates, mirror });
        }
    }

    return edits;
}

function planForkEdits(items: Record<string, SessionMeta>, names: Names) {
    return Object.entries(items).flatMap(([id, meta]) => {
        const selection = meta.forkedFrom?.ownerBot;
        const delegates = rewrite(selection?.delegates, names);

        return selection && delegates
            ? [{ id: `fork:${id}`, selection, delegates, mirror: false }]
            : [];
    });
}

function conflictAt(path: string, error: unknown) {
    return new HttpError(409, `${path}: ${describe(error)}`);
}

function planFileEdit(
    { path, source }: ReturnType<typeof scanFile>,
    bot: BotProfile,
    rename: Rename,
    delegates: string[] | undefined,
) {
    const isTarget = path === bot.file;

    if (!isTarget && delegates === undefined) {
        return undefined;
    }

    const editable = editableAgentSource(path);

    if (
        editable.before.source !== source ||
        (isTarget && editable.before.revision !== rename.revision)
    ) {
        throw new HttpError(
            409,
            "The agent file changed. Reload the bot’s settings before renaming.",
        );
    }

    const { next } = previewAgentFileEdit(
        source,
        { delegates, ...(isTarget ? { name: rename.to } : {}) },
        NADI_SAVE,
    );

    return { path, ...editable, next };
}

function scanFile(path: string, target: string | undefined, names: Names) {
    const source = readAgentSource(path);
    const { frontmatter } = agentFrontmatter(source);
    const key = agentFileName(path, frontmatter).toLowerCase();

    if (path !== target && (key === names.from || key === names.to)) {
        throw new HttpError(409, `The agent file already claims “${key}”.`);
    }

    const delegates = Object.hasOwn(frontmatter, "delegates")
        ? parseDelegates(frontmatter.delegates)
        : undefined;

    return { path, source, main: Object.hasOwn(frontmatter, "main"), delegates };
}

function planFiles(
    app: NadiApp,
    bot: BotProfile,
    rename: Rename,
    names: Names,
    repair?: PendingRename,
) {
    const folders = app.bots.agentFolders();
    const signature = agentFilesSignature(folders);
    const { paths, unreadable } = agentFileInventory(folders);
    const edits: FileEdit[] = [];
    const writes = new Map<string, { before: string; after: string }>();
    const ordinaryFiles = new Set<string>();
    const rewrittenLists = new Map<string, string[]>();

    if (unreadable.size > 0) {
        throw new HttpError(409, `Cannot inspect agent files in ${[...unreadable].join(", ")}.`);
    }

    for (const path of paths) {
        try {
            const file = scanFile(path, bot.file, names);
            const previous = repair?.writes.get(path);

            if (!file.main) {
                ordinaryFiles.add(path);
            }

            if (repair?.saved.has(path) && previous?.after === agentFileRevision(file.source)) {
                writes.set(path, previous);

                if (Array.isArray(file.delegates)) {
                    rewrittenLists.set(path, file.delegates);
                }

                continue;
            }

            const delegates = rewrite(file.delegates, names);
            const edit = planFileEdit(file, bot, rename, delegates);

            if (delegates !== undefined) {
                rewrittenLists.set(path, delegates);
            }

            if (edit !== undefined) {
                edits.push(edit);
                writes.set(path, {
                    before: edit.before.revision,
                    after: agentFileRevision(edit.next),
                });
            }
        } catch (error) {
            throw conflictAt(path, error);
        }
    }

    // Publish the canonical name only after every other file's list is in place.
    const ordered = edits.filter(({ path }) => path !== bot.file);
    const target = edits.find(({ path }) => path === bot.file);

    if (target !== undefined) {
        ordered.push(target);
    }

    return {
        target,
        ordered,
        writes,
        ordinaryFiles,
        rewrittenLists,
        inventoryStillCurrent: () => signature === agentFilesSignature(folders),
    };
}

function assertBoundTarget(
    app: NadiApp,
    meta: SessionMeta,
    bot: BotProfile,
    rename: Rename,
    target: FileEdit | undefined,
) {
    if (bot.file === undefined) {
        return;
    }

    const previous = target && app.bots.boundAgentFile(bot, target.before.source);
    const next = target && app.bots.boundAgentFile(bot, target.next);

    if (previous?.name !== rename.from || next?.name !== rename.to) {
        throw new HttpError(
            409,
            "The bot’s agent-file name or binding changed. Reload its settings.",
        );
    }

    checkAgentFileFolder(next, bot.kind, meta.cwd);
}

function sameWrites(expected: PendingRename["writes"], actual: PendingRename["writes"]) {
    return (
        expected.size === actual.size &&
        [...expected].every(([path, revision]) => {
            const found = actual.get(path);

            return found?.before === revision.before && found.after === revision.after;
        })
    );
}

function backUpRename(app: NadiApp, files: FileEdit[], botId: string): string {
    const stamp = new Date().toISOString().replaceAll(":", "-");
    let folder: string | undefined;

    try {
        const created = mkdtempSync(join(app.dataDir, `agent-rename-${stamp}-`));

        folder = created;
        const paths = Object.fromEntries(
            files.map(({ path, before }, index) => {
                const copy = `${index + 1}-${basename(path)}`;

                writeFileSync(join(created, copy), before.bytes, { flag: "wx", mode: 0o600 });

                return [copy, path];
            }),
        );

        writeFileSync(join(created, "paths.json"), JSON.stringify(paths, null, 2), {
            flag: "wx",
            mode: 0o600,
        });
        app.log(`Agent-file rename beforeimages for bot ${botId}: ${created}`);

        return created;
    } catch (error) {
        if (folder !== undefined) {
            try {
                rmSync(folder, { recursive: true, force: true });
            } catch (cleanup) {
                app.log(
                    `Could not clean incomplete agent-file beforeimages in ${folder}: ${describe(cleanup)}`,
                );
            }
        }

        throw new HttpError(
            409,
            `Cannot back up the agent files. No replacements made: ${describe(error)}`,
        );
    }
}

function applyFiles(app: NadiApp, plan: ReturnType<typeof planFiles>, repair: PendingRename) {
    const stages = new Map<string, ReturnType<typeof stageAgentFileReplacement>>();

    try {
        for (const { path, before, next, guard } of plan.ordered) {
            try {
                const stage = stageAgentFileReplacement(path, before, next, guard);

                stages.set(path, stage);
                stage.check();
            } catch (error) {
                throw conflictAt(path, error);
            }
        }

        if (!plan.inventoryStillCurrent()) {
            throw new HttpError(409, "The agent files changed during the rename. Try again.");
        }

        if (stages.size > 0) {
            repair.backup ??= backUpRename(app, plan.ordered, repair.rename.id);
        }

        for (const [path, stage] of stages) {
            try {
                stage.replace();
                repair.saved.add(path);
            } catch (error) {
                const { from, to, id } = repair.rename;

                if (repair.saved.size > 0) {
                    pending.set(app, repair);
                }

                const saved = [...repair.saved].join(", ") || "none";
                const remaining = [...stages.keys()].filter(
                    (each) => each !== path && !repair.saved.has(each),
                );

                throw new HttpError(
                    409,
                    `Rename “${from}” to “${to}” (bot ${id}). Saved: ${saved}. Failed: ${path} (${describe(error)}). Not attempted: ${remaining.join(", ") || "none"}. Beforeimages: ${repair.backup}. Retry the same rename.`,
                );
            }
        }
    } finally {
        for (const stage of stages.values()) {
            // Staging cleanup must not turn a published canonical name into a failed write.
            try {
                stage.clean();
            } catch (error) {
                app.log(`Could not clean an agent-file rename stage: ${describe(error)}`);
            }
        }
    }
}

function renameAnchor(meta: SessionMeta | undefined, rename: Rename) {
    const bot = meta?.bot;

    if (
        meta === undefined ||
        bot?.id !== rename.id ||
        bot.name !== rename.from ||
        bot.file !== rename.path ||
        meta.archived ||
        bot.fileGone ||
        bot.fileClaimReleased
    ) {
        throw new HttpError(409, "The bot changed. Reload its settings before renaming.");
    }

    if (bot.main === true) {
        throw new HttpError(409, "Om cannot be renamed.");
    }

    return { meta, bot };
}

function pendingRepair(app: NadiApp, rename: Rename) {
    const repair = pending.get(app);

    if (
        repair &&
        (repair.rename.id !== rename.id ||
            repair.rename.path !== rename.path ||
            repair.rename.from !== rename.from ||
            repair.rename.to !== rename.to)
    ) {
        throw new HttpError(
            409,
            `Finish renaming “${repair.rename.from}” to “${repair.rename.to}” first.`,
        );
    }

    return repair;
}

/** Runs on the same commit line as recipient saves and delegation admission. No awaits after preflight. */
export async function renameBotInCommit(
    app: NadiApp,
    tx: Tx,
    anchor: ConversationId,
    rename: Rename,
) {
    const { items } = await tx.doc(SessionsDoc);
    const policies = await tx.doc(BotPoliciesDoc);
    const { meta, bot } = renameAnchor(items[String(anchor)], rename);
    const repair = pendingRepair(app, rename);

    if (rename.from === rename.to) {
        return;
    }

    const names = { from: rename.from.toLowerCase(), to: rename.to.toLowerCase() };

    if (names.from !== names.to && ["om", "main", "noid"].includes(names.to)) {
        throw new HttpError(409, "That name is reserved for Om.");
    }

    assertRosterAvailable(items, anchor, names);
    const plan = planFiles(app, bot, rename, names, repair);
    const edits = [
        ...planPolicyEdits(items, policies, names, plan),
        ...planForkEdits(items, names),
    ];
    const db = JSON.stringify(
        edits.filter(({ mirror }) => !mirror).map(({ id, selection }) => [id, selection.delegates]),
    );

    assertBoundTarget(app, meta, bot, rename, plan.target);

    if (repair && (repair.db !== db || !sameWrites(repair.writes, plan.writes))) {
        throw new HttpError(
            409,
            "The pending rename’s grants changed. Restore the reported file revisions before retrying.",
        );
    }

    applyFiles(app, plan, repair ?? { rename, writes: plan.writes, saved: new Set(), db });

    for (const { selection, delegates } of edits) {
        selection.delegates = delegates;
    }

    bot.name = rename.to;
    meta.title = rename.to;
    meta.updatedAt = Date.now();
    pending.delete(app);
}

export async function renameFileBot(
    app: NadiApp,
    user: User,
    id: ConversationId,
    request: BotRenameRequest | null,
) {
    const { path } = rawAgentFileAnchor({ app, user, id });
    const name = typeof request?.name === "string" ? request.name.replace(/\s+/g, " ").trim() : "";

    if (
        !name ||
        name.length > MAX_AGENT_NAME ||
        typeof request?.oldName !== "string" ||
        typeof request.botId !== "string" ||
        typeof request.revision !== "string"
    ) {
        throw new HttpError(
            400,
            "Send the bot’s current name, ID, file revision and a new name (1–40 characters).",
        );
    }

    if (request.path !== path) {
        throw new HttpError(409, "The bot’s agent-file binding changed. Reload its settings.");
    }

    const rename = {
        id: request.botId,
        from: request.oldName,
        to: name,
        revision: request.revision,
        path,
    };

    await app.harness.commit((tx) => renameBotInCommit(app, tx, id, rename), BACKGROUND_CONTEXT);

    return { botId: rename.id, name };
}
