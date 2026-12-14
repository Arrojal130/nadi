import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apply, type Op } from "@earendil-works/chord/delta";
import { checkSpace, secureDirectory } from "./files.ts";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { legacyBotSlug } from "../../server/nadi/bots/bot-workspaces.ts";

export const CHAT_DB = "pocket.sqlite";

export type ChatFolder = { cwd: string; computerSlug?: string; computer?: boolean };
type SessionItem = {
    cwd?: string;
    bot?: { kind?: string; computerSlug?: string };
    profileSession?: { anchor?: number };
};
type Catalogue = {
    items?: Record<string, SessionItem>;
};

/** Durable schema 3 (Pi Durable 1.8.0) stores a document's kind as plain text; older ones as a JSON string literal. */
const PLAIN_KIND_SCHEMA = 3;

function folders(db: DatabaseSync, schema: number): ChatFolder[] {
    const revisions = db
        .prepare(
            `SELECT r.kind, r.version, r.content
        FROM document_revisions r JOIN documents d ON r.document_id = d.id
        WHERE d.kind = ? AND d.scope_kind = 'session' AND d.retired_at IS NULL
        ORDER BY r.seq`,
        )
        .iterate(
            schema >= PLAIN_KIND_SCHEMA ? "pocket.sessions" : JSON.stringify("pocket.sessions"),
        );
    let sessions: Catalogue | undefined;

    for (const { kind, version, content } of revisions) {
        if (version !== 1 || typeof content !== "string") {
            throw new Error("Unsupported Nadi sessions catalogue.");
        }

        if (kind === "base") {
            sessions = JSON.parse(content) as Catalogue;
        } else if (kind === "delta" && sessions) {
            sessions = apply(sessions, JSON.parse(content) as Op[]);
        }
    }

    const items = sessions?.items ?? {};

    return Object.values(items).flatMap((item) => {
        if (typeof item.cwd !== "string") {
            return [];
        }

        const anchorKey =
            item.bot === undefined && item.profileSession?.anchor !== undefined
                ? String(item.profileSession.anchor)
                : undefined;
        const anchor =
            anchorKey !== undefined && Object.hasOwn(items, anchorKey)
                ? items[anchorKey]
                : undefined;
        const owner = item.bot ?? anchor?.bot;
        const ownerCwd = item.bot !== undefined ? item.cwd : anchor?.cwd;
        const computer = owner?.kind === "computer";
        const computerSlug = computer
            ? (owner?.computerSlug ??
              (typeof ownerCwd === "string" ? legacyBotSlug(ownerCwd) : undefined))
            : undefined;

        return [{ cwd: item.cwd, computerSlug, computer }];
    });
}

/** SQLite can modify a WAL shared-memory file even in read-only mode: open a disposable copy of the snapshot. */
export function inspectStore(snapshot: string): { schema: number | null; cwd: ChatFolder[] } {
    if (!existsSync(join(snapshot, CHAT_DB))) {
        return { schema: null, cwd: [] };
    }

    const scratch = mkdtempSync(join(tmpdir(), "nadi-sqlite-check-"));

    try {
        secureDirectory(scratch);

        for (const name of [CHAT_DB, `${CHAT_DB}-wal`]) {
            if (existsSync(join(snapshot, name))) {
                checkSpace(scratch, statSync(join(snapshot, name)).size);
                copyFileSync(join(snapshot, name), join(scratch, name));
            }
        }

        const db = new DatabaseSync(join(scratch, CHAT_DB), { readOnly: true });

        try {
            const schema = db
                .prepare("SELECT MAX(version) AS version FROM durable_schema")
                .get()?.version;

            if (
                typeof schema !== "number" ||
                schema < 1 ||
                schema > CURRENT_SQLITE_SCHEMA_VERSION
            ) {
                throw new Error(
                    `Cannot open Durable schema ${String(schema)}; this Nadi supports up to ${CURRENT_SQLITE_SCHEMA_VERSION}.`,
                );
            }

            const quality = db.prepare("PRAGMA quick_check(1)").get();

            if (quality?.quick_check !== "ok") {
                throw new Error("SQLite quick_check failed for the copied Nadi database.");
            }

            return { schema, cwd: folders(db, schema) };
        } finally {
            db.close();
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
