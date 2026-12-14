import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HistoryBudget } from "../../../src/server/nadi/external-history/bounds.ts";
import { queryHermes } from "../../../src/server/nadi/external-history/connectors/hermes-sqlite.ts";
import type { HistorySource } from "../../../src/server/nadi/external-history/types.ts";

function scratch(t: TestContext) {
    const root = mkdtempSync("/tmp/nadi-eh-wal-");
    const data = join(root, "noid");
    const writer = join(root, "writer");

    for (const dir of [data, writer]) {
        mkdirSync(dir);
    }

    t.after(() => {
        chmodSync(writer, 0o700);
        rmSync(root, { recursive: true, force: true });
    });

    return { root, data, writer, file: join(writer, "state.db") };
}

function setup(file: string) {
    const db = new DatabaseSync(file);

    db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT, cwd TEXT, parent_session_id TEXT);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
        CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');
        CREATE TRIGGER ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid,content) VALUES(new.id,new.content);
        END;
        CREATE TRIGGER au AFTER UPDATE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts,rowid,content) VALUES('delete',old.id,old.content);
            INSERT INTO messages_fts(rowid,content) VALUES(new.id,new.content);
        END;
        INSERT INTO sessions VALUES('thread','cli','/disposable/project',NULL);
        INSERT INTO messages VALUES(1,'thread','user','marker 0',1),(2,'thread','assistant','marker 0',2);`);

    return db;
}

function commit(db: DatabaseSync, seq: number) {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE messages SET content = ? WHERE id IN (1,2)").run(`marker ${seq}`);
    db.prepare("INSERT INTO messages VALUES(?, 'thread', 'assistant', ?, 1)").run(
        seq + 2,
        `archive ${seq}`,
    );
    db.exec("COMMIT");
}

const readerImports = `
import assert from 'node:assert/strict';
import { accessSync, constants, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { HistoryBudget } from './src/server/nadi/external-history/bounds.ts';
import { queryHermes } from './src/server/nadi/external-history/connectors/hermes-sqlite.ts';
const [dir, dataDir, snapshotDir] = process.argv.slice(1);
const source = { id: 'hermes', path: dir + '/state.db', harness: 'hermes-sqlite', mode: 'live', enabled: true,
    revision: '1', pathDigest: 'fixture', snapshotDir: snapshotDir || undefined, snapshotLabel: 'state.db' };
const query = (op = { kind: 'probe' }, input = source) => queryHermes(input, dataDir, op, new HistoryBudget());
const search = { kind: 'search', args: { limit: 10, since: 0, project: '', query: 'marker', includeSubagents: false, includeToolOutput: false } };
assert.throws(() => accessSync(dir, constants.W_OK));
`;

const concurrentReader = `
assert.throws(() => accessSync(dir, constants.W_OK), { code: 'EROFS' });
const ack = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
let last = -1;
for (let i = 0; i < 110; i++) {
    if (i === 55) {
        console.log('CLOSE');
        assert.equal((await ack.next()).value, 'closed');
        for (const suffix of ['-wal', '-shm']) assert.equal(existsSync(source.path + suffix), false);
        await assert.rejects(query(), /read-only filesystem boundary/);
        for (const suffix of ['-wal', '-shm']) assert.equal(existsSync(source.path + suffix), false);
        console.log('REOPEN');
        assert.equal((await ack.next()).value, 'reopened');
    }
    const op = i % 2 ? search : { kind: 'read', args: { session: 'thread', mode: 'range', offset: 0, window: 2, includeToolOutput: false } };
    const result = await query(op);
    assert.equal(result.resolvedMode, 'live');
    const rows = result.kind === 'search' ? result.matches : result.messages;
    assert.equal(rows.length, op.kind === 'search' ? 1 : 2);
    const seq = Number(/^marker (\\d+)$/.exec(rows[0].text)?.[1]);
    assert.ok(seq >= last);
    assert.ok(rows.every(row => row.text === 'marker ' + seq));
    last = seq;
}
console.log('DONE ' + last);
process.stdin.destroy();
`;

function mountedReader(f: ReturnType<typeof scratch>, code: string, dest?: string) {
    const child = spawn("unshare", [
        "-Ur",
        "-m",
        "/bin/sh",
        "-ec",
        'mount --bind "$1" "$1"; mount -o remount,bind,ro "$1"; exec setpriv --bounding-set=-dac_override,-dac_read_search "$2" --input-type=module --eval "$3" "$1" "$4" "${5-}"',
        "wal-reader",
        f.writer,
        process.execPath,
        readerImports + code,
        f.data,
        ...(dest ? [dest] : []),
    ]);
    let errors = "";

    child.stderr.setEncoding("utf8").on("data", (text: string) => {
        errors += text;
    });
    const exited = new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (status) => {
            if (status === 0) {
                resolve();
            } else {
                reject(new Error(`WAL reader exited ${status}: ${errors}`));
            }
        });
    });

    // Callers also consume stdout before waiting for exit.
    void exited.catch(() => undefined);

    return { child, exited };
}

async function readWhileWriting(
    f: ReturnType<typeof scratch>,
    close: () => void,
    reopen: () => void,
) {
    const { child, exited } = mountedReader(f, concurrentReader);
    let seen: number | undefined;

    try {
        for await (const line of createInterface({ input: child.stdout })) {
            if (line === "CLOSE") {
                close();
                child.stdin.write("closed\n");
            } else if (line === "REOPEN") {
                reopen();
                child.stdin.end("reopened\n");
            } else if (line.startsWith("DONE ")) {
                seen = Number(line.slice(5));
            }
        }

        await exited;
        assert.ok(seen !== undefined && Number.isInteger(seen));

        return seen;
    } finally {
        if (child.exitCode === null) {
            child.kill();
        }
    }
}

test("workers read committed WAL rows on a read-only mount", mountOnly(), async (t) => {
    const f = scratch(t);
    let db: DatabaseSync | undefined = setup(f.file);
    const errors: unknown[] = [];
    let seq = 0;
    let checkpoints = 0;
    const timer = setInterval(() => {
        if (!db) {
            return;
        }

        try {
            commit(db, ++seq);

            if (seq % 9 === 0) {
                db.exec("PRAGMA wal_checkpoint(PASSIVE)");
                checkpoints++;
            }
        } catch (error) {
            errors.push(error);
        }
    }, 7);

    try {
        const seen = await readWhileWriting(
            f,
            () => {
                db!.exec("PRAGMA wal_checkpoint(TRUNCATE)");
                db!.close();
                db = undefined;
                assert.equal(existsSync(f.file + "-wal"), false);
                assert.equal(existsSync(f.file + "-shm"), false);
            },
            () => {
                db = new DatabaseSync(f.file);
                db.exec("PRAGMA wal_autocheckpoint = 0");
                commit(db, ++seq);
            },
        );

        assert.ok(db);

        assert.ok(seen > 50 && seen <= seq, `${seen} of ${seq}`);
        assert.ok(checkpoints > 1);
        assert.deepEqual(errors, []);
        assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE id > 2").get()?.n, seq);
        assert.equal(
            db
                .prepare(
                    "SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'archive'",
                )
                .get()?.n,
            seq,
        );
    } finally {
        clearInterval(timer);
        db?.close();
    }
});

function sqliteSource(path: string, snapshotDir?: string): HistorySource {
    return {
        id: "hermes",
        path,
        harness: "hermes-sqlite",
        mode: "live",
        enabled: true,
        revision: "1",
        pathDigest: "fixture",
        snapshotDir,
        snapshotLabel: "state.db",
    };
}

async function browse(
    source: HistorySource,
    data: string,
    query = "marker",
    includeToolOutput = false,
) {
    const result = await queryHermes(
        source,
        data,
        {
            kind: "search",
            args: {
                query,
                limit: 10,
                project: "",
                since: 0,
                includeSubagents: false,
                includeToolOutput,
            },
        },
        new HistoryBudget(),
    );

    assert.equal(result.kind, "search");

    return result;
}

function backup(path: string, dest: string) {
    const command = spawnSync(
        "python3",
        [
            "scripts/sqlite-wal-backup.py",
            "--source",
            `state.db=${path}`,
            "--dest",
            dest,
            "--min-free-mb",
            "0",
        ],
        { encoding: "utf8" },
    );

    assert.equal(command.status, 0, command.stderr);
}

test("live WAL falls back if its read-only boundary fails", mountOnly(), async (t) => {
    const f = scratch(t);
    const db = setup(f.file);
    const dest = join(f.root, "eh0");

    try {
        backup(f.file, dest);
        commit(db, 1);
        chmodSync(f.writer, 0o500);
        chmodSync(f.file, 0o400);
        chmodSync(f.file + "-shm", 0o400);
        chmodSync(f.file + "-wal", 0o400);
        await assert.rejects(browse(sqliteSource(f.file), f.data), /read-only filesystem boundary/);
        await mountedReader(f, `assert.equal((await query()).resolvedMode, 'live');`).exited;
        chmodSync(f.file + "-wal", 0o000);
        const { exited } = mountedReader(
            f,
            `
            assert.throws(() => accessSync(source.path + '-wal', constants.R_OK), { code: 'EACCES' });
            await assert.rejects(query(search, { ...source, snapshotDir: undefined }), /read-only filesystem boundary/);
            const result = await query(search);
            assert.equal(result.resolvedMode, 'snapshot');
            assert.ok(result.snapshotAgeSeconds >= 0);
            assert.equal(result.matches[0]?.text, 'marker 0');
        `,
            dest,
        );

        await exited;
    } finally {
        chmodSync(f.writer, 0o700);
        chmodSync(f.file, 0o600);
        chmodSync(f.file + "-shm", 0o600);
        chmodSync(f.file + "-wal", 0o600);
        db.close();
    }

    const { exited } = mountedReader(
        f,
        `
        assert.equal((await query(search)).resolvedMode, 'snapshot');
        assert.equal(existsSync(source.path + '-shm'), false);
        assert.equal(existsSync(source.path + '-wal'), false);
    `,
        dest,
    );

    await exited;
});

test("EH0 verifies the canonical source and copy hash", eh0Only(), async (t) => {
    const f = scratch(t);
    const other = scratch(t);

    setup(f.file).close();
    setup(other.file).close();
    const dest = join(f.root, "eh0");

    backup(f.file, dest);
    assert.equal((await browse(sqliteSource(f.file, dest), f.data)).matches[0]?.text, "marker 0");
    await assert.rejects(browse(sqliteSource(other.file, dest), f.data), /source is unavailable/);

    const copy = join(dest, readlinkSync(join(dest, "latest")), "0001.db");
    const bytes = readFileSync(copy);

    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    writeFileSync(copy, bytes);
    await assert.rejects(browse(sqliteSource(f.file, dest), f.data), /source is unavailable/);
});

test("default Hermes recall excludes legacy tool arguments", eh0Only(), async (t) => {
    const f = scratch(t);
    const db = setup(f.file);
    const dest = join(f.root, "eh0");

    db.exec(`DROP TRIGGER ai; DROP TRIGGER au; DROP TABLE messages_fts;
        ALTER TABLE messages ADD COLUMN tool_calls TEXT;
        UPDATE messages SET tool_calls = 'private argument sentinel' WHERE id = 2;
        CREATE VIRTUAL TABLE messages_fts USING fts5(content);
        INSERT INTO messages_fts(rowid, content) SELECT id, content || ' ' || coalesce(tool_calls, '') FROM messages;`);
    db.close();
    backup(f.file, dest);
    const source = sqliteSource(f.file, dest);

    assert.deepEqual((await browse(source, f.data, "sentinel")).matches, []);
    assert.deepEqual((await browse(source, f.data, "marker sentinel")).matches, []);
    assert.equal((await browse(source, f.data)).matches[0]?.text, "marker 0");
    assert.match(
        (await browse(source, f.data, "sentinel", true)).matches[0]!.text,
        /private argument sentinel/,
    );
});

test("busy live WAL falls back within one deadline", mountOnly(), async (t) => {
    const f = scratch(t);
    const db = setup(f.file);
    const dest = join(f.root, "eh0");

    t.after(() => db.close());

    backup(f.file, dest);
    commit(db, 1);
    const locker = spawn("python3", [
        "-u",
        "-c",
        `
import os, fcntl, sys
fd = os.open(sys.argv[1], os.O_RDWR)
# SQLite's pending byte: new readers briefly take a shared lock here, even in WAL mode.
fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 0x40000000)
print("locked")
sys.stdin.read()
`,
        f.file,
    ]);
    const lines = createInterface({ input: locker.stdout })[Symbol.asyncIterator]();
    const lockerExited = new Promise((resolve) => locker.once("close", resolve));

    try {
        assert.equal((await lines.next()).value, "locked");
        const { exited } = mountedReader(
            f,
            `
            const result = await query(search);
            assert.equal(result.resolvedMode, 'snapshot');
            assert.equal(result.matches[0]?.text, 'marker 0');
        `,
            dest,
        );

        await exited;
    } finally {
        locker.stdin.end();
        assert.equal(await lockerExited, 0);
    }
});

function mountOnly() {
    return { skip: process.platform !== "linux" && "requires Linux unshare and read-only mounts" };
}

function eh0Only() {
    return { skip: process.platform !== "linux" && "fixture uses the Linux EH0 exporter" };
}
