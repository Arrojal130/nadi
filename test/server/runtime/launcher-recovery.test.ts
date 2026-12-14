import {
    home,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { takeLock } from "../../../src/server/runtime/lock.ts";

const exec = promisify(execFile);
const cli = resolve(import.meta.dirname, "../../../bin/nadi.js");
const key = "fixture browser sign-in, never printed";
const image = `sha256:${"a".repeat(64)}`;
const unix = { skip: process.platform === "win32" };
const linux = { skip: process.platform !== "linux" };

function put(path: string, value: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
}

function fixture(t: TestContext) {
    const parent = mkdtempSync(join(root, "recovery é-"));
    const data = join(parent, "data é");
    const backups = join(parent, "backups");
    const marker = join(parent, ".data é.nadi-restore");
    const env = {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
        AGENTS_HOME: join(home, ".agents"),
        SAMSK_GLOBAL_DIR: join(parent, "samsk"),
        NADI_BROWSER_PATH: process.execPath,
        NADI_DOCKER: join(parent, "no-docker"),
    };

    mkdirSync(data);
    t.after(() => rmSync(parent, { recursive: true, force: true }));

    const run = (args: string[], preload?: string, launchData = data) =>
        exec(
            process.execPath,
            [...(preload ? ["--import", preload] : []), cli, ...args, "--data", launchData],
            { env, timeout: 30_000 },
        );

    const backup = async () => {
        const result = await run(["backup", "--to", backups]);

        assert.doesNotMatch(result.stdout + result.stderr, /fixture browser sign-in/);
        assert.match(result.stdout, /Verified backup:/);

        return join(backups, readdirSync(backups)[0]!);
    };

    return { parent, data, backups, marker, env, run, backup };
}

async function createState(data: string, folder: string) {
    const model = scriptedModel();
    const app = await openApp(model, data);

    try {
        const id = await newSession(app, folder);

        await say(app, id, "saved chat");
        await app.memory.remember(id, owner(app), { text: "a saved lesson", scope: "everywhere" });
        await app.bots.create(owner(app), { name: "Saved bot" });

        return { model, id };
    } finally {
        await app.close();
    }
}

test(
    "backup and restore bring back a real Nadi chat and bot, browser bytes, and missing external files",
    unix,
    async (t) => {
        const f = fixture(t);
        const cookies = join(f.data, "browser", "profile", "cookies.test");
        const agent = join(home, ".agents", "agents", "backed-up.md");
        const globals = join(f.env.SAMSK_GLOBAL_DIR, "facts.md");
        const globalArchive = join(f.env.SAMSK_GLOBAL_DIR, "archive.md");
        const profileArchive = join(f.env.SAMSK_GLOBAL_DIR, "profiles", "demo", "archive.md");
        const project = join(f.parent, "project");
        const lessons = join(project, ".agents", "memory", "lessons.md");

        mkdirSync(dirname(lessons), { recursive: true });
        const { model, id } = await createState(f.data, project);

        const linked = join(dirname(agent), "source.txt");

        put(linked, "Agent file fixture");
        symlinkSync("source.txt", agent);
        t.after(() => rmSync(agent, { force: true }));
        t.after(() => rmSync(linked, { force: true }));
        put(cookies, key);
        put(globals, "original facts");
        put(globalArchive, "archived global card");
        put(profileArchive, "archived profile card");
        put(lessons, "original lessons");
        const backup = await f.backup();

        assert.equal(lstatSync(backup).mode & 0o077, 0);
        put(globals, "new facts must survive");
        put(cookies, "new browser profile");
        rmSync(agent);
        rmSync(linked);
        rmSync(globalArchive);
        rmSync(profileArchive);
        rmSync(lessons);
        const result = await f.run(["restore", backup]);

        assert.match(result.stdout, /External file differs; kept current/);
        assert.equal(readFileSync(agent, "utf8"), "Agent file fixture");
        assert.equal(readFileSync(globalArchive, "utf8"), "archived global card");
        assert.equal(readFileSync(profileArchive, "utf8"), "archived profile card");
        assert.equal(readFileSync(lessons, "utf8"), "original lessons");
        assert.equal(readFileSync(globals, "utf8"), "new facts must survive");
        assert.equal(readFileSync(cookies, "utf8"), key);
        assert.equal(existsSync(f.marker), false);
        const old = readdirSync(f.parent).find((path) => path.startsWith("data é.before-restore-"));

        assert.ok(old);
        assert.equal(
            readFileSync(join(f.parent, old, "data/browser/profile/cookies.test"), "utf8"),
            "new browser profile",
        );
        const restored = await openApp(model, f.data);

        try {
            assert.match((await modelTexts(restored, id)).join(" "), /saved chat/);
            assert.ok(restored.bots.list().some(({ bot }) => bot.name === "Saved bot"));
            const memory = await restored.memory.view(id, owner(restored));

            assert.ok(memory.lessons.some(({ text }) => text === "a saved lesson"));
        } finally {
            await restored.close();
        }

        rmSync(dirname(lessons), { recursive: true });
        const manual = await f.run(["restore", backup]);
        const projectKey = createHash("sha256").update(project).digest("hex");
        const archived = join(backup, "external", `project-${projectKey}`, "lessons.md");

        assert.ok(manual.stdout.includes(`Archived: ${archived}; original: ${lessons}`));
        assert.equal(readFileSync(archived, "utf8"), "original lessons");
        assert.equal(existsSync(lessons), false);
    },
);

test(
    "backup, restore, and update refuse a live harness lock; corrupt bytes never get promoted",
    unix,
    async (t) => {
        const f = fixture(t);
        const file = join(f.data, "fixture");

        put(file, "original");
        const backup = await f.backup();
        const release = takeLock(join(f.data, "harness.lock"));

        try {
            for (const args of [["backup", "--to", f.backups], ["restore", backup], ["update"]]) {
                await assert.rejects(f.run(args), /already running/);
            }
        } finally {
            release();
        }

        put(join(backup, "data", "fixture"), "tampered");
        await assert.rejects(f.run(["restore", backup]), /hashes do not match/);
        assert.equal(readFileSync(file, "utf8"), "original");
        assert.equal(existsSync(f.marker), false);
    },
);

test(
    "a restore interrupted between data renames blocks startup and resumes using the same backup",
    unix,
    async (t) => {
        const f = fixture(t);

        put(join(f.data, "fixture"), "backup data");
        const backup = await f.backup();

        put(join(f.data, "fixture"), "old data to retain");
        const preload = join(f.parent, "interrupt.mjs");

        put(
            preload,
            `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (src, dst) => {
    if (String(src).endsWith('staged-data') && dst === ${JSON.stringify(f.data)}) process.exit(91);
    return rename(src, dst);
};
syncBuiltinESMExports();`,
        );
        await assert.rejects(f.run(["restore", backup], preload), { code: 91 });
        assert.equal(existsSync(f.data), false);
        await assert.rejects(
            f.run(["--access", "local", "--port", "40111"]),
            /restore is unfinished/,
        );
        const server = resolve(import.meta.dirname, "../../../src/server/main.ts");

        await assert.rejects(
            exec(process.execPath, [server, "--data", f.data, "--port", "40111"], {
                env: f.env,
                timeout: 5000,
            }),
            /restore is unfinished/,
        );
        assert.equal(
            existsSync(f.data),
            false,
            "start must not initialize a new store between renames",
        );
        const listener = createServer((_, response) => response.writeHead(404).end()).listen(
            0,
            "127.0.0.1",
        );

        await once(listener, "listening");
        t.after(() => listener.close());
        const { port } = listener.address() as { port: number };

        await assert.rejects(
            f.run(["doctor", "--port", String(port), "--json"]),
            (error: { stdout: string; code: number }) => {
                assert.equal(error.code, 1);
                const report = JSON.parse(error.stdout);

                assert.ok(
                    report.checks.some(
                        (check: { id: string; blocking: boolean; fix?: string }) =>
                            check.id === "data" &&
                            check.blocking &&
                            check.fix?.includes("nadi restore"),
                    ),
                );

                return true;
            },
        );
        await f.run(["restore", backup]);
        assert.equal(readFileSync(join(f.data, "fixture"), "utf8"), "backup data");
        assert.equal(existsSync(f.marker), false);
    },
);

test(
    "restore refuses a newer actual SQLite schema even when the backup's hashes are valid",
    unix,
    async (t) => {
        const f = fixture(t);

        await createState(f.data, f.parent);
        const backup = await f.backup();
        const file = join(backup, "data", "pocket.sqlite");
        const db = new DatabaseSync(file);

        db.exec(
            "UPDATE durable_schema SET version = 999 WHERE version = (SELECT MAX(version) FROM durable_schema)",
        );
        db.close();
        const manifestFile = join(backup, "manifest.json");
        const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
        const entry = manifest.entries.find(
            ({ path }: { path: string }) => path === "data/pocket.sqlite",
        );
        const bytes = readFileSync(file);

        entry.bytes = bytes.length;
        entry.sha256 = createHash("sha256").update(bytes).digest("hex");
        manifest.sqliteSchema = 999;
        put(manifestFile, JSON.stringify(manifest));
        await assert.rejects(f.run(["restore", backup]), /Cannot open Durable schema 999/);
        assert.equal(existsSync(f.marker), false);
    },
);

function fakeDocker(
    f: ReturnType<typeof fixture>,
    volume: string,
    broken: string,
    stateFile?: string,
): void {
    const expected = "nadi-computer-home";
    const path = join(f.parent, "docker-fake");

    put(
        path,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const output = (value) => console.log(value);
const volume = ${JSON.stringify(volume)};
const stateFile = ${JSON.stringify(stateFile ?? "")};
const state = stateFile && fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8').trim() : 'exited';
if (args[0] === 'context') output('unix:///var/run/docker.sock');
else if (args[0] === 'info') output(JSON.stringify(['Linux', []]));
else if (args[0] === 'ps' && args[1] === '-a') output(state === 'missing' ? '' : 'nadi-computer');
else if (args[0] === 'ps' && args.includes('volume=${expected}')) { if (state === 'running') output('running-id'); }
else if (args[0] === 'inspect') output(JSON.stringify(['1', state, '${image}', [{Destination:'/home/nadi',Type:'volume',Name:'${expected}',Driver:'local',RW:true}]]));
else if (args[0] === 'volume') output(JSON.stringify(['local', null]));
else if (args[0] === 'run') {
    if (!args.includes('${image}') || !args.includes('--network=none')) process.exit(79);
    const action = args.at(-1);
    if (action.startsWith('du')) output('2 /nadi-volume');
    else if (action.startsWith('df')) output('10240000');
    else if (action.includes('-cpf')) process.stdout.write(fs.readFileSync(volume));
    else if (action.includes('-tf')) { if (!fs.readFileSync(0,'utf8').startsWith('fixture:')) process.exit(72); }
    else if (action.includes('-xpf')) {
        const next = fs.readFileSync(0);
        if (fs.existsSync(${JSON.stringify(broken)})) { fs.writeFileSync(volume, 'partial write'); process.exit(78); }
        fs.writeFileSync(volume, next);
    } else if (action.includes('--compare')) {
        if (!fs.readFileSync(0).equals(fs.readFileSync(volume))) process.exit(80);
    } else process.exit(81);
} else process.exit(99);`,
    );
    chmodSync(path, 0o700);
    f.env.NADI_DOCKER = path;
}

test(
    "Computer restore archives the prior volume before refill and recovers after a failed extraction",
    linux,
    async (t) => {
        const f = fixture(t);
        const volume = join(f.parent, "docker-home");
        const broken = join(f.parent, "fail-extraction");

        fakeDocker(f, volume, broken);
        put(volume, "fixture: backed-up Computer home");
        const backup = await f.backup();

        put(volume, "fixture: current Computer home");
        put(broken, "fail once");
        await assert.rejects(f.run(["restore", backup]), /Docker run failed/);
        assert.equal(existsSync(f.marker), true);
        const retained = readdirSync(f.parent).find((path) =>
            path.startsWith("data é.before-restore-"),
        )!;
        const before = join(f.parent, retained, "computer-home.tar");

        assert.equal(readFileSync(before, "utf8"), "fixture: current Computer home");
        rmSync(broken);
        await f.run(["restore", backup]);
        assert.equal(readFileSync(volume, "utf8"), "fixture: backed-up Computer home");
        assert.equal(readFileSync(before, "utf8"), "fixture: current Computer home");
    },
);

test(
    "an interrupted default legacy restore cannot silently open a new canonical store",
    unix,
    async (t) => {
        const f = fixture(t);
        const interruptedHome = join(f.parent, "legacy-home");

        mkdirSync(join(interruptedHome, "..noid.nadi-restore"), { recursive: true });
        await assert.rejects(
            exec(process.execPath, [cli, "--access", "local", "--port", "40111"], {
                env: { ...f.env, HOME: interruptedHome, USERPROFILE: interruptedHome },
            }),
            /restore is unfinished/,
        );
        assert.equal(existsSync(join(interruptedHome, ".nadi")), false);
    },
);

test(
    "a ZIP update preserves aliased data spelling and backs up the matching Snap profile",
    unix,
    async (t) => {
        const f = fixture(t);
        const old = join(f.parent, "Nadi old");
        const source = join(f.parent, "Nadi source é");
        const fakes = join(f.parent, "commands");
        const npm = join(fakes, "npm");
        const alias = join(f.parent, "data alias");
        const profile = createHash("sha256").update(alias).digest("hex").slice(0, 12);
        const cookies = join(
            f.parent,
            "snap",
            "fake-chromium",
            "common",
            "pi-pocket",
            profile,
            "cookies.test",
        );

        f.env.HOME = f.parent;
        f.env.NADI_BROWSER_PATH = join(fakes, "fake-chromium");
        put(f.env.NADI_BROWSER_PATH, '#!/bin/sh\nexec /snap/bin/fake-chromium "$@"\n');
        symlinkSync(f.data, alias);
        put(cookies, key);
        put(join(old, "keep"), "previous checkout");
        put(join(source, "package.json"), '{"name":"nadi"}');
        put(join(source, "package-lock.json"), "{}");
        put(
            join(source, "bin", "nadi.js"),
            `if (process.argv[2] !== 'doctor' || !process.argv.includes(${JSON.stringify(f.data)})) process.exit(14); console.log('{"ok":true}');`,
        );
        put(npm, '#!/bin/sh\ntest "$1" = ci && printf installed > installed\n');
        chmodSync(npm, 0o700);
        const updateUrl = new URL("../../../src/launcher/recovery/update.ts", import.meta.url).href;
        const { stdout } = await exec(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `
import {update} from ${JSON.stringify(updateUrl)};
await update(process.argv[1], process.argv[2], 40111, process.argv[3], process.argv[4]);`,
                old,
                f.data,
                source,
                alias,
            ],
            {
                env: { ...f.env, PATH: `${fakes}${delimiter}${f.env.PATH}` },
            },
        );
        const prepared = stdout.match(/New checkout: ([^\r\n]+)/)![1]!;

        assert.equal(dirname(prepared), f.parent);
        assert.equal(readFileSync(join(prepared, "installed"), "utf8"), "installed");
        assert.equal(readFileSync(join(old, "keep"), "utf8"), "previous checkout");
        assert.equal(existsSync(join(source, "installed")), false);
        assert.ok(stdout.includes(`--data "${alias}"`));
        const backup = stdout.match(/Verified backup: ([^\r\n]+)/)![1]!;
        const archived = join(backup, "external", "snap-browser", profile, "cookies.test");

        assert.equal(readFileSync(archived, "utf8"), key);
        rmSync(cookies);
        await f.run(["restore", backup], undefined, alias);
        assert.equal(readFileSync(cookies, "utf8"), key);
    },
);

test("restore refuses a Linux mount point before making a marker", linux, async (t) => {
    const f = fixture(t);
    const backup = await f.backup();
    const preload = join(f.parent, "mountinfo.mjs");
    const mount = `91 43 0:40 / ${f.data.replaceAll(" ", "\\040")} rw - tmpfs tmpfs rw\n`;

    put(
        preload,
        `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => path === '/proc/self/mountinfo' ? ${JSON.stringify(mount)} : read(path, ...args);
syncBuiltinESMExports();`,
    );
    await assert.rejects(f.run(["restore", backup], preload), /directory inside the mount/);
    assert.equal(existsSync(f.marker), false);
});

test("backup warns about an absent chat database but refuses an omitted one", unix, async (t) => {
    const f = fixture(t);
    const result = await f.run(["backup", "--to", f.backups]);

    assert.match(result.stdout, /This backup contains no chats; check --data/);
    const external = join(f.parent, "db-outside-data");

    put(external, "fixture not to copy");
    symlinkSync(external, join(f.data, "pocket.sqlite"));
    await assert.rejects(f.run(["backup", "--to", f.backups]), /pocket.sqlite was not copied/);
    assert.equal(readdirSync(f.backups).length, 1);
});

test(
    "scratch restore and legacy manifests without a recorded source path leave the Computer volume untouched unless opted in",
    linux,
    async (t) => {
        const f = fixture(t);
        const volume = join(f.parent, "docker-home");
        const broken = join(f.parent, "fail-extraction");
        const stateFile = join(f.parent, "docker-state");
        const scratch = join(f.parent, "scratch-data");

        fakeDocker(f, volume, broken, stateFile);
        put(join(f.data, "fixture"), "backed-up data");
        put(volume, "fixture: backed-up Computer home");
        const backup = await f.backup();
        const manifestFile = join(backup, "manifest.json");
        const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));

        assert.equal(manifest.data, f.data);
        put(volume, "fixture: live Computer home");
        put(stateFile, "running");

        const rehearsal = await f.run(["restore", backup], undefined, scratch);

        assert.match(rehearsal.stdout, /Computer home volume not restored/);
        assert.equal(readFileSync(join(scratch, "fixture"), "utf8"), "backed-up data");
        assert.equal(readFileSync(volume, "utf8"), "fixture: live Computer home");
        assert.equal(existsSync(join(f.parent, ".scratch-data.nadi-restore")), false);

        delete manifest.data;
        rmSync(manifestFile);
        put(manifestFile, JSON.stringify(manifest));

        const legacy = await f.run(["restore", backup]);

        assert.match(legacy.stdout, /does not record its source --data path/);
        assert.equal(readFileSync(volume, "utf8"), "fixture: live Computer home");

        put(stateFile, "exited");
        await f.run(["restore", backup, "--restore-computer-volume"]);
        assert.equal(readFileSync(volume, "utf8"), "fixture: backed-up Computer home");
    },
);

test(
    "restore preflights Computer volume eligibility before creating a marker, while keeping an existing marker",
    linux,
    async (t) => {
        const f = fixture(t);
        const volume = join(f.parent, "docker-home");
        const broken = join(f.parent, "fail-extraction");
        const stateFile = join(f.parent, "docker-state");
        const { refuseDuringRestore } = await import("../../../src/restore-marker.ts");

        fakeDocker(f, volume, broken, stateFile);
        put(join(f.data, "fixture"), "backed-up data");
        put(volume, "fixture: backed-up Computer home");
        const backup = await f.backup();

        put(volume, "fixture: live Computer home");
        put(stateFile, "running");
        await assert.rejects(f.run(["restore", backup]), /must already be stopped/);
        assert.equal(existsSync(f.marker), false);
        assert.doesNotThrow(() => refuseDuringRestore(f.data));

        put(stateFile, "missing");
        await assert.rejects(f.run(["restore", backup]), /matching stopped local Computer/);
        assert.equal(existsSync(f.marker), false);
        assert.equal(readFileSync(volume, "utf8"), "fixture: live Computer home");

        put(stateFile, "exited");
        put(broken, "fail once");
        await assert.rejects(f.run(["restore", backup]), /Docker run failed/);
        assert.equal(existsSync(f.marker), true);
        put(stateFile, "running");
        await assert.rejects(f.run(["restore", backup]), /must already be stopped/);
        assert.equal(existsSync(f.marker), true);
    },
);

test(
    "resuming a legacy restore plan without restoreVolume requires --restore-computer-volume for volume backups",
    linux,
    async (t) => {
        const f = fixture(t);
        const volume = join(f.parent, "docker-home");
        const broken = join(f.parent, "fail-extraction");
        const stateFile = join(f.parent, "docker-state");

        fakeDocker(f, volume, broken, stateFile);
        put(join(f.data, "fixture"), "backed-up data");
        put(volume, "fixture: backed-up Computer home");
        const backup = await f.backup();
        const manifestFile = join(backup, "manifest.json");
        const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));

        delete manifest.data;
        rmSync(manifestFile);
        put(manifestFile, JSON.stringify(manifest));

        put(volume, "fixture: current Computer home");
        put(stateFile, "exited");
        put(broken, "fail once");
        await assert.rejects(
            f.run(["restore", backup, "--restore-computer-volume"]),
            /Docker run failed/,
        );

        const planFile = join(f.marker, "restore.json");
        const plan = JSON.parse(readFileSync(planFile, "utf8"));

        delete plan.restoreVolume;
        rmSync(planFile);
        put(planFile, JSON.stringify(plan));
        rmSync(broken);

        await assert.rejects(f.run(["restore", backup]), /--restore-computer-volume/);
        assert.equal(existsSync(f.marker), true);
        assert.equal(readFileSync(volume, "utf8"), "partial write");

        await f.run(["restore", backup, "--restore-computer-volume"]);
        assert.equal(existsSync(f.marker), false);
        assert.equal(readFileSync(volume, "utf8"), "fixture: backed-up Computer home");
    },
);

test(
    "Desktop backup copies managed project Samskara cards for fresh profile chats via profileSession.anchor",
    unix,
    async (t) => {
        const f = fixture(t);
        const testHome = join(f.parent, "desktop-home");
        const managed = join(testHome, "Nadi", "computer");
        const builderWs = join(managed, "bots", "builder");
        const orphanWs = join(managed, "bots", "orphan");
        const dockerConfig = join(testHome, ".docker");
        const fakeBin = join(f.parent, "desktop-docker");
        const preload = join(f.parent, "desktop-platform.mjs");

        mkdirSync(dockerConfig, { recursive: true });
        put(join(builderWs, ".agents", "memory", "lessons.md"), "builder fresh-chat lesson\n");
        put(join(orphanWs, ".agents", "memory", "lessons.md"), "orphan must stay omitted\n");

        const db = new DatabaseSync(join(f.data, "pocket.sqlite"));

        db.exec(`
            CREATE TABLE durable_schema (version INTEGER);
            CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT, scope_kind TEXT, retired_at INTEGER);
            CREATE TABLE document_revisions (document_id INTEGER, seq INTEGER, kind TEXT, version INTEGER, content TEXT);
        `);
        // A store Pi Durable 1.8 has not opened yet (schema 2): its kinds are JSON string literals.
        db.prepare("INSERT INTO durable_schema (version) VALUES (2)").run();
        db.prepare(
            "INSERT INTO documents (id, kind, scope_kind, retired_at) VALUES (1, ?, 'session', NULL)",
        ).run(JSON.stringify("pocket.sessions"));
        db.prepare(
            "INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (1, 1, 'base', 1, ?)",
        ).run(
            JSON.stringify({
                items: {
                    "1": { cwd: "/home/nadi/bots/builder", bot: { kind: "computer" } },
                    "2": { cwd: "/nadi/bots/builder", profileSession: { anchor: 1 } },
                    "3": { cwd: "/nadi/bots/orphan" },
                },
            }),
        );
        db.close();

        put(
            fakeBin,
            `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'context') console.log(JSON.stringify(['unix:///Users/test/.docker/run/docker.sock', 'desktop-linux']));
else if (args[0] === 'info') console.log(JSON.stringify(['Docker Desktop', 'linux', []]));
else if (args[0] === 'inspect') console.log(JSON.stringify(['1', '${image}', [{ Type: 'bind', Source: '/host_mnt' + ${JSON.stringify(managed)}, Destination: '/nadi', RW: true }]]));
else process.exit(1);`,
        );
        chmodSync(fakeBin, 0o700);
        put(
            preload,
            `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
Object.defineProperty(process, 'platform', { value: 'darwin' });
const orig = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => cmd === '/bin/chmod' && args?.[0] === '-N' ? { status: 0 } : orig(cmd, args, opts);
syncBuiltinESMExports();`,
        );

        Object.assign(f.env, {
            HOME: testHome,
            USERPROFILE: testHome,
            AGENTS_HOME: join(testHome, ".agents"),
            DOCKER_CONFIG: dockerConfig,
            DOCKER_HOST: "",
            NADI_DOCKER: fakeBin,
        });

        const { stdout } = await f.run(["backup", "--to", f.backups], preload);

        assert.match(stdout, /Verified backup:/);
        const backup = join(f.backups, readdirSync(f.backups)[0]!);
        const manifest = JSON.parse(readFileSync(join(backup, "manifest.json"), "utf8"));

        assert.equal(manifest.volume, undefined);
        assert.equal(existsSync(join(backup, "computer-home.tar")), false);
        assert.ok(
            manifest.omitted.some((msg: string) => /Docker Desktop volume archiving/.test(msg)),
        );

        const builderKey = createHash("sha256").update(builderWs).digest("hex");
        const orphanKey = createHash("sha256").update(orphanWs).digest("hex");

        assert.equal(
            readFileSync(join(backup, "external", `project-${builderKey}`, "lessons.md"), "utf8"),
            "builder fresh-chat lesson\n",
        );
        assert.equal(existsSync(join(backup, "external", `project-${orphanKey}`)), false);
    },
);
