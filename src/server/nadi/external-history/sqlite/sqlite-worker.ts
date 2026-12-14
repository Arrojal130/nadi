import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { SqliteInput, SqliteReply, SqliteResult } from "../connectors/hermes-sqlite.ts";
import { HttpError } from "../../../runtime/errors.ts";
import { permissionFailure } from "../connectors/registry.ts";
import { hostRealpath } from "../../../runtime/paths.ts";
import { CannotReadLive, liveFile, snapshotFile } from "./sqlite-files.ts";
import { changedResolution, MAX_BYTES } from "../bounds.ts";
import { matchPageBudget } from "../recall.ts";
import {
    readSqlite,
    readSqliteRecall,
    searchSqlite,
    searchSqliteRecall,
    sqliteLayout,
} from "./sqlite-query.ts";

class TimeLimit extends Error {}

function liveFailure(error: unknown) {
    const { errcode, code } = error as { errcode?: number; code?: string };

    // SQLite may report a vanished or inaccessible WAL sidecar as extended IOERR_SHM*.
    return (
        error instanceof CannotReadLive ||
        permissionFailure(error) ||
        code === "EROFS" ||
        code === "ENOENT" ||
        ((errcode ?? 0) & 255) === 5 || // SQLITE_BUSY, including SQLITE_BUSY_RECOVERY.
        [4618, 4874, 5130, 5386].includes(errcode ?? 0)
    );
}

function execute(
    input: SqliteInput,
    opened: ReturnType<typeof liveFile>,
    checkTime: () => void,
    caps: { remaining: number },
): SqliteResult {
    checkTime();
    const db = new DatabaseSync(opened.path, { readOnly: true, defensive: true });
    const { operation, source } = input;

    try {
        db.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA busy_timeout = 800;");
        db.function("eh_time", () => {
            checkTime();

            return 1;
        });
        db.exec("BEGIN");
        const layout = sqliteLayout(db, basename(source.path) === "lcm.db");
        const resolution = opened.resolution;

        switch (operation.kind) {
            case "probe":
                return { kind: "probe", ...resolution };

            case "search": {
                if (operation.args.userTurnsOnly) {
                    return {
                        kind: "search",
                        ...resolution,
                        ...searchSqliteRecall(
                            db,
                            layout,
                            operation.args,
                            opened.snapshotIdentity ?? "live",
                            caps,
                            operation.position,
                        ),
                        bytesRead: (operation.textBytes ?? MAX_BYTES) - caps.remaining,
                    };
                }

                return {
                    kind: "search",
                    ...resolution,
                    ...searchSqlite(db, layout, operation.args, operation.position),
                };
            }

            case "match": {
                if (operation.args.resolvedMode !== resolution.resolvedMode) {
                    throw changedResolution();
                }

                return {
                    kind: "match",
                    ...resolution,
                    page: readSqliteRecall(
                        db,
                        layout,
                        matchPageBudget(operation.args, source, resolution),
                    ),
                };
            }

            case "read":
                return { kind: "read", ...resolution, ...readSqlite(db, layout, operation.args) };
        }
    } finally {
        db.close();
    }
}

function run(input: SqliteInput): SqliteReply {
    const checkTime = () => {
        if (performance.now() >= input.deadline) {
            throw new TimeLimit();
        }
    };

    const caps = {
        remaining:
            input.operation.kind === "search"
                ? (input.operation.textBytes ?? MAX_BYTES)
                : MAX_BYTES,
    };

    try {
        const data = hostRealpath(input.dataDir);

        if (input.source.mode === "live") {
            try {
                return execute(input, liveFile(input.source, data), checkTime, caps);
            } catch (error) {
                if (!liveFailure(error)) {
                    throw error;
                }

                if (!input.source.snapshotDir) {
                    return { kind: "error", reason: "live" };
                }
            }
        }

        return execute(input, snapshotFile(input.source, data, checkTime), checkTime, caps);
    } catch (error) {
        if (error instanceof TimeLimit || performance.now() >= input.deadline) {
            return { kind: "error", reason: "deadline" };
        }

        const status = error instanceof HttpError ? error.status : undefined;
        const reason = new Map([
            [400, "invalid"],
            [409, "changed"],
            [413, "limit"],
        ] as const);

        return { kind: "error", reason: reason.get(status as 400 | 409 | 413) ?? "unavailable" };
    }
}

parentPort?.postMessage(run(workerData as SqliteInput));
