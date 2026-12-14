import { root, until } from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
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
import { createServer } from "node:http";
import { delimiter, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { recordUpdate, sanitize } from "../../../src/launcher/recovery/update-state.ts";
import { takeLock } from "../../../src/server/runtime/lock.ts";

const exec = promisify(execFile);
const cli = resolve(import.meta.dirname, "../../../bin/nadi.js");
const updateUrl = new URL("../../../src/launcher/recovery/update.ts", import.meta.url).href;
const unix = { skip: process.platform === "win32" };
const linux = { skip: process.platform !== "linux" };
const driver = `
import { updateCommand } from ${JSON.stringify(updateUrl)};
const [checkout, data, flags, port = "40111"] = process.argv.slice(1);
if (process.env.TEST_NODE_PATH) process.execPath = process.env.TEST_NODE_PATH;
try { await updateCommand(checkout, data, data, Number(port), JSON.parse(flags)); }
catch (error) { console.error(error.message); process.exitCode = 1; }`;

function put(path: string, value: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
}

/** A bare remote with v0.9.0, a clone of it with installed modules, and a fake npm. */
function fixture(t: TestContext) {
    const parent = mkdtempSync(join(root, "update-"));
    const [remote, seed, checkout, data, fakes, home] = [
        "remote.git",
        "seed",
        "checkout",
        "data",
        "fakes",
        "home",
    ].map((name) => join(parent, name)) as [string, string, string, string, string, string];
    const env = {
        HOME: home,
        PATH: `${fakes}${delimiter}${process.env.PATH}`,
        AGENTS_HOME: join(home, ".agents"),
        ENGRAM_GLOBAL_DIR: join(parent, "engram"),
        NADI_BROWSER_PATH: process.execPath,
        NADI_DOCKER: join(parent, "no-docker"),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
    };
    const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", [...author, ...args], { cwd, env, encoding: "utf8", stdio: "pipe" })
            .toString()
            .trimEnd();

    const commit = (cwd: string, files: Record<string, string>, subject = "change") => {
        for (const [path, text] of Object.entries(files)) {
            put(join(cwd, path), text);
        }

        git(cwd, "add", "--force", ...Object.keys(files));
        git(cwd, "commit", "-qm", subject);

        return git(cwd, "rev-parse", "HEAD");
    };

    /** Publish a commit on the remote's main, with an annotated release tag if asked. */
    const publish = (files: Record<string, string>, tag?: string) => {
        const sha = commit(seed, files, `release ${tag ?? "main"}`);

        if (tag) {
            git(seed, "tag", "-am", tag, tag);
        }

        git(seed, "push", "-q", "--tags", "origin", "main");

        return sha;
    };

    t.after(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(home);
    put(join(data, "fixture"), "saved");
    put(
        join(fakes, "npm"),
        `#!/bin/sh
test -f npm-fails && { echo "GET https://me:hunter2@registry.test/x?X-Amz-Signature=hunter3#hunter4 failed" >&2; exit 72; }
mkdir node_modules && echo new > node_modules/version\n`,
    );
    chmodSync(join(fakes, "npm"), 0o700);
    git(parent, "init", "-q", "--bare", "-b", "main", remote);
    git(parent, "init", "-q", "-b", "main", seed);
    git(seed, "remote", "add", "origin", remote);
    const first = publish(
        {
            "package.json":
                '{"name":"nadi","version":"0.9.0","dependencies":{"@earendil-works/pi-durable":"1.7.0"}}',
            ".gitignore": "node_modules\nignored.txt\n",
            "a.txt": "one\n",
            "b.txt": "one\n",
            "bin/nadi.js":
                "const ok = !require('fs').existsSync('doctor-fails'); console.log(JSON.stringify({ ok, checks: [{ id: 'pi', detail: 'broken Pi', blocking: !ok }] })); process.exitCode = ok ? 0 : 1;",
        },
        "v0.9.0",
    );

    git(parent, "clone", "-q", remote, checkout);
    put(join(checkout, "node_modules", "version"), "old\n");

    const run = (flags: object = {}, port = "40111", childEnv = env) =>
        exec(
            process.execPath,
            ["--input-type=module", "-e", driver, checkout, data, JSON.stringify(flags), port],
            { env: childEnv, timeout: 60_000 },
        );
    const backups = join(home, "nadi-backups");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

    /** Put shell code before every Git command of the updater. It can call the real one as "$git". */
    const wrapGit = (script: string) => {
        put(join(fakes, "git"), `#!/bin/sh\ngit=${realGit}\n${script}\nexec "$git" "$@"\n`);
        chmodSync(join(fakes, "git"), 0o700);
    };

    return {
        ...{ parent, seed, checkout, data, fakes, backups, env, first },
        ...{ git, commit, publish, run, wrapGit },
        npm: (script: string) => writeFileSync(join(fakes, "npm"), `#!/bin/sh\n${script}\n`),
        previous: () => readdirSync(checkout).filter((name) => name.startsWith(".nadi-prev")),
        local: (...args: string[]) => git(checkout, ...args),
        read: (path: string) => readFileSync(join(checkout, path), "utf8"),
        backupCount: () => (existsSync(backups) ? readdirSync(backups).length : 0),
        state: () => JSON.parse(readFileSync(join(data, "update.json"), "utf8")),
        /** Branch, commit, main and modules: what a refusal or a rollback must leave as it was. */
        snapshot: () => ({
            refs: git(checkout, "for-each-ref", "refs/heads"),
            head: readFileSync(join(checkout, ".git", "HEAD"), "utf8"),
            status: git(checkout, "status", "--porcelain"),
            modules: readFileSync(join(checkout, "node_modules", "version"), "utf8"),
        }),
    };
}

const failure = (pattern: RegExp) => (error: { stderr: string }) => {
    assert.match(error.stderr, pattern);

    return true;
};

test(
    "stable installs the newest remote release by number, then finds nothing to do",
    unix,
    async (t) => {
        const f = fixture(t);
        const target = f.publish({ "computer/Dockerfile": "FROM x", "bin/new.js": "" }, "v0.10.0");

        f.publish({ "a.txt": "prerelease\n" }, "v0.11.0-rc.1");
        f.local("tag", "v9.9.9");
        const before = f.snapshot();
        const report = JSON.parse((await f.run({ check: true, json: true })).stdout);

        assert.deepEqual(
            [report.targetRef, report.targetSha, report.currentRef, report.upToDate],
            ["v0.10.0", target, "main", false],
        );
        assert.deepEqual(
            [report.commitCount, report.subjects, report.computerChanged, report.launcherChanged],
            [1, ["release v0.10.0"], true, true],
        );
        assert.deepEqual(f.snapshot(), before);
        assert.equal(f.backupCount(), 0);

        put(join(f.checkout, "notes.txt"), "an untracked file does not block an update");
        assert.match((await f.run()).stdout, /Updated to v0\.10\.0[^]*rebuild it in Settings/);
        assert.equal(f.local("rev-parse", "HEAD"), target);
        assert.equal(f.local("rev-parse", "main"), f.first);
        assert.equal(f.read("node_modules/version"), "new\n");
        assert.deepEqual(f.previous(), []);
        assert.equal(f.state().lastUpdate.ok, true);
        assert.equal(lstatSync(join(f.data, "update.json")).mode & 0o777, 0o600);
        assert.equal(f.backupCount(), 1);

        assert.match((await f.run()).stdout, /Already up to date \(v0\.10\.0 @/);
        assert.equal(f.backupCount(), 1);
    },
);

test("choosing a channel never updates, and an unfinished restore blocks it", unix, async (t) => {
    const f = fixture(t);
    const target = f.publish({ "a.txt": "two\n" });
    const before = f.snapshot();
    const release = takeLock(join(f.data, "harness.lock"));

    try {
        // Both work while Nadi runs; an update does not.
        const set = await exec(
            process.execPath,
            [cli, "update", "--set-channel", "main", "--data", f.data],
            { env: f.env },
        );

        assert.match(set.stdout, /Update channel set to main\./);
        assert.match((await f.run({ check: true })).stdout, /Update available \(main\)/);
        await assert.rejects(f.run(), failure(/already running/));
    } finally {
        release();
    }

    await assert.rejects(f.run({ channel: "beta" }), failure(/must be one of: stable, main/));
    assert.deepEqual(f.snapshot(), before);
    mkdirSync(join(f.parent, ".data.nadi-restore"));
    await assert.rejects(f.run({ "set-channel": "stable" }), failure(/restore is unfinished/));
    assert.equal(f.state().channel, "main");
    rmSync(join(f.parent, ".data.nadi-restore"), { recursive: true });
    await f.run();
    assert.equal(f.local("rev-parse", "main"), target);
    assert.equal(f.local("branch", "--show-current"), "main");
});

test("main refuses unpublished local commits, even from a detached release", unix, async (t) => {
    const f = fixture(t);

    f.commit(f.checkout, { "mine.txt": "unpublished" });
    f.local("checkout", "-q", "--detach", f.first);
    f.publish({ "a.txt": "two\n" });
    const before = f.snapshot();

    await assert.rejects(f.run({ channel: "main" }), failure(/local main branch has commits/));
    assert.deepEqual(f.snapshot(), before);
    f.local("checkout", "-q", "-b", "feature", "main");
    f.local("branch", "-q", "-f", "main", f.first);
    await assert.rejects(f.run({ channel: "main" }), failure(/branch feature has commits/));
    assert.equal(f.backupCount(), 0);
});

for (const channel of ["stable", "main"]) {
    test(
        `${channel}: an ignored file in the way is kept and the update undone`,
        unix,
        async (t) => {
            const f = fixture(t);

            f.publish({ "ignored.txt": "from the release" }, "v0.10.0");
            put(join(f.checkout, "ignored.txt"), "mine");
            const before = f.snapshot();

            await assert.rejects(
                f.run({ channel }),
                failure(/ignored\.txt[^]*Rolled back to main/),
            );
            assert.equal(f.read("ignored.txt"), "mine");
            assert.deepEqual(f.snapshot(), before);
        },
    );
}

test("--stash carries staged and unstaged edits, and keeps them on a conflict", unix, async (t) => {
    const f = fixture(t);

    f.publish({ "c.txt": "new\n" }, "v0.10.0");
    put(join(f.checkout, "a.txt"), "staged\n");
    f.local("add", "a.txt");
    put(join(f.checkout, "b.txt"), "unstaged\n");
    const status = f.local("status", "--porcelain");

    await assert.rejects(f.run(), failure(/local changes[^]*a\.txt\n {2}b\.txt/));
    assert.equal(f.backupCount(), 0);
    put(f.backups, "a file where the backup folder should go");
    await assert.rejects(f.run({ stash: true }), failure(/EEXIST/));
    assert.equal(f.local("stash", "list"), "");
    assert.equal(f.local("status", "--porcelain"), status);
    rmSync(f.backups);

    await f.run({ stash: true });
    assert.equal(f.local("status", "--porcelain"), status);
    assert.equal(f.local("stash", "list"), "");

    const target = f.publish({ "b.txt": "theirs\n" }, "v0.11.0");
    const { stderr } = await f.run({ stash: true });
    const oid = f.local("rev-parse", "stash@{0}");

    assert.ok(stderr.includes(`git stash apply ${oid}`));
    assert.equal(f.state().lastUpdate.stash, oid);
    assert.equal(f.local("rev-parse", "HEAD"), target);
    assert.equal(f.local("status", "--porcelain"), "");
    assert.equal(f.local("show", `${oid}:b.txt`), "unstaged");
    assert.equal(f.local("show", `${oid}^2:a.txt`), "staged");
});

for (const [channel, broken, reason] of [
    [
        "stable",
        "npm-fails",
        /npm ci failed \(exit 72\)[^]*https:\/\/\*\*\*@registry\.test\/x failed/,
    ],
    ["main", "doctor-fails", /Doctor failed\. pi: broken Pi/],
] as const) {
    test(`${channel}: ${broken} restores commit, branches, modules and edits`, unix, async (t) => {
        const f = fixture(t);

        // Detached with an older main: a rollback must also move main back.
        const second = f.publish({ "a.txt": "two\n" });

        f.local("fetch", "-q");
        f.local("checkout", "-q", "--detach", second);
        f.publish({ [broken]: "" }, "v0.10.0");
        put(join(f.checkout, "a.txt"), "staged\n");
        f.local("add", "a.txt");
        const before = f.snapshot();

        await assert.rejects(
            f.run({ channel, stash: true }),
            (error: { stdout: string; stderr: string }) => {
                assert.match(error.stderr, reason);
                assert.doesNotMatch(error.stderr, /hunter|X-Amz/);
                assert.match(error.stderr, /Rolled back to detached/);
                assert.ok(error.stdout.includes(`Previous Git SHA: ${second}`));
                assert.match(error.stdout, /rerun the installer[^]*nadi restore <backup>/);
                const backup = error.stdout.match(/Verified backup: (.+)/)![1]!;

                assert.equal(readFileSync(join(backup, "data", "fixture"), "utf8"), "saved");

                return true;
            },
        );
        assert.deepEqual(f.snapshot(), before);
        assert.equal(f.local("stash", "list"), "");
        const log = readFileSync(join(f.data, "update.log"), "utf8");

        assert.match(log, reason);
        assert.doesNotMatch(log + JSON.stringify(f.state()), /hunter|X-Amz/);
        assert.equal(f.state().lastUpdate.rolledBack, true);
    });
}

test("--stash refuses to delete untracked files in a tracked path's place", unix, async (t) => {
    const f = fixture(t);

    f.publish({ "c.txt": "new\n" }, "v0.10.0");
    rmSync(join(f.checkout, "a.txt"));
    put(join(f.checkout, "a.txt", "precious"), "mine");
    rmSync(join(f.checkout, "bin"), { recursive: true });
    put(join(f.checkout, "bin"), "also mine");
    const before = f.snapshot();

    await assert.rejects(f.run({ stash: true }), failure(/Git would delete[^]*a\.txt\n {2}bin\n/));
    assert.deepEqual([f.read("a.txt/precious"), f.read("bin")], ["mine", "also mine"]);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.local("stash", "list"), "");
    assert.equal(f.backupCount(), 0);
});

test("npm and Doctor check the edits that --stash carries", unix, async (t) => {
    const f = fixture(t);

    f.publish({ "a.txt": "two\n" }, "v0.10.0");
    f.npm(
        "mkdir node_modules; cp package.json node_modules; (git stash list; ls -d .nadi-prev*) > node_modules/kept",
    );
    const edited = f.read("package.json").replace("0.9.0", "0.9.0-mine");

    put(join(f.checkout, "package.json"), edited);
    await f.run({ stash: true });
    assert.equal(f.read("node_modules/package.json"), edited);
    assert.match(f.read("node_modules/kept"), /nadi-update-autostash[^]*\.nadi-prev-node_modules/);
    assert.equal(f.read("package.json"), edited);
    assert.equal(f.local("stash", "list"), "");
    assert.deepEqual(f.previous(), []);

    // A local edit that breaks the new build: it must not be reported as a good update.
    f.publish({ "a.txt": "three\n" }, "v0.11.0");
    put(join(f.checkout, "doctor-fails"), "");
    f.local("add", "doctor-fails");
    put(join(f.checkout, "node_modules", "version"), "old\n");
    const before = f.snapshot();

    await assert.rejects(f.run({ stash: true }), failure(/Doctor failed[^]*Rolled back/));
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.read("package.json"), edited);
    assert.equal(f.local("stash", "list"), "");
});

test("a stash conflict that cannot be cleaned up fails and keeps everything", unix, async (t) => {
    const f = fixture(t);

    f.publish({ "a.txt": "theirs\n" }, "v0.10.0");
    put(join(f.checkout, "a.txt"), "mine\n");
    f.wrapGit('[ "$1 $2" = "stash apply" ] && { "$git" "$@"; touch .git/index.lock; exit 1; }');
    await assert.rejects(
        f.run({ stash: true }),
        failure(/git reset failed[^]*ROLLBACK FAILED[^]*\.nadi-prev-node_modules-\w{8}\n.*\w{40}/),
    );
    const { ok, rolledBack, stash } = f.state().lastUpdate;

    assert.deepEqual([ok, rolledBack], [false, false]);
    assert.equal(f.local("rev-parse", "stash@{0}"), stash);
    assert.equal(f.local("show", `${stash}:a.txt`), "mine");
    assert.equal(f.read(`${f.previous()[0]}/version`), "old\n");
});

for (const stash of [false, true]) {
    test(`a failed rollback names everything it kept (stash: ${stash})`, unix, async (t) => {
        const f = fixture(t);

        f.publish({ "npm-fails": "", "a.txt": "two\n" }, "v0.10.0");

        if (stash) {
            put(join(f.checkout, "b.txt"), "mine\n");
        }

        // Someone edits a file the update changed while npm runs: the rollback must not delete that.
        f.npm("echo edited > a.txt; exit 72");
        await assert.rejects(
            f.run({ stash }),
            failure(
                /ROLLBACK FAILED[^]*SHA: \w{40} \(branch main\)[^]*\.nadi-prev-node_modules-\w{8}/,
            ),
        );
        assert.equal(f.read("a.txt"), "edited\n");
        assert.equal(f.read("b.txt"), stash ? "mine\n" : "one\n");
        assert.equal(f.state().lastUpdate.rolledBack, false);
        assert.equal(f.read(`${f.previous()[0]}/version`), "old\n");
    });
}

for (const [signal, setup] of [
    ["INT", ""],
    // Only a kill ends this one, and what it started.
    ["TERM", "trap '' TERM;"],
] as const) {
    test(`SIG${signal} to the updater alone stops npm and rolls back`, unix, async (t) => {
        const f = fixture(t);

        f.publish({ "a.txt": "two\n" }, "v0.10.0");
        const before = f.snapshot();

        f.npm(
            `${setup} mkdir node_modules; sleep 60 & echo $! > ../sleeper; kill -${signal} $PPID; wait; sleep 60`,
        );
        const started = Date.now();

        await assert.rejects(
            f.run(),
            failure(new RegExp(`interrupted \\(SIG${signal}\\)[^]*Rolled back to main`)),
        );
        assert.ok(Date.now() - started < 20_000);
        assert.throws(() => process.kill(Number(f.read("../sleeper")), 0), { code: "ESRCH" });
        assert.deepEqual(f.snapshot(), before);
    });
}

test("a remote that moves during the check is reported, not installed", unix, async (t) => {
    const f = fixture(t);

    f.publish({ "a.txt": "two\n" });
    f.commit(f.seed, { "a.txt": "three\n" });
    const before = f.snapshot();

    f.wrapGit(`[ "$1" = fetch ] && "$git" -C ${f.seed} push -q origin main`);
    await assert.rejects(f.run({ channel: "main" }), failure(/main moved on origin[^]*Try again/));
    assert.deepEqual(f.snapshot(), before);
});

test("a release that cannot open the migrated database is refused", unix, async (t) => {
    const f = fixture(t);
    const old = f.read("package.json");

    f.publish({ "package.json": old.replace("1.7.0", "1.8.0") });
    f.local("pull", "-q");
    const db = new DatabaseSync(join(f.data, "pocket.sqlite"));

    db.exec(`CREATE TABLE durable_schema (version INTEGER); INSERT INTO durable_schema VALUES (3);
        CREATE TABLE documents (id, kind, scope_kind, retired_at);
        CREATE TABLE document_revisions (document_id, kind, version, content, seq);`);
    db.close();
    const before = f.snapshot();

    await assert.rejects(f.run(), failure(/Downgrade refused: [^]*schema 3[^]*has 1\.7\.0/));
    // A newer commit that goes back to the old Pi Durable is no better.
    f.publish({ "package.json": old }, "v0.10.0");
    await assert.rejects(f.run(), failure(/Downgrade refused: [^]*schema 3[^]*has 1\.7\.0/));
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.backupCount(), 0);
});

test("a release from before the stored data version is refused", unix, async (t) => {
    const f = fixture(t);
    const source = (version: number) => ({
        "src/data-version.ts": `export const NADI_DATA_VERSION = ${version};\n`,
    });

    f.publish({ "a.txt": "two\n" }, "v0.10.0");
    put(join(f.data, "data-version.json"), '{"version":1}');
    const before = f.snapshot();

    await assert.rejects(f.run(), failure(/Downgrade refused: [^]*version 1[^]*supports none/));
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.backupCount(), 0);
    const target = f.publish(source(1), "v0.11.0");

    await f.run();
    assert.equal(f.local("rev-parse", "HEAD"), target);
    put(join(f.data, "data-version.json"), '{"version":2}');
    f.publish({ "a.txt": "three\n" }, "v0.12.0");
    await assert.rejects(f.run(), failure(/Downgrade refused: [^]*version 2[^]*supports 1/));
});

test(
    "--under-launcher needs the launcher as its parent, and the confirmed commits",
    unix,
    async (t) => {
        const f = fixture(t);
        const target = f.publish({ "a.txt": "two\n" }, "v0.10.0");
        const before = f.snapshot();
        const flags = {
            "under-launcher": true,
            channel: "stable",
            "expected-from": f.first,
            "expected-to": target,
        };

        await assert.rejects(f.run(flags), failure(/only for the Nadi launcher/));
        put(join(f.data, "launcher.lock"), "1\n");
        await assert.rejects(f.run(flags), failure(/only for the Nadi launcher/));
        assert.equal(existsSync(join(f.data, "update.json")), false);
        rmSync(join(f.data, "launcher.lock"));

        // This test is the updater's parent, as the launcher would be.
        const release = takeLock(join(f.data, "launcher.lock"));

        try {
            if (process.platform === "linux") {
                const sidecar = join(f.data, "launcher.lock.identity");
                const identity = readFileSync(sidecar, "utf8");

                // The right live pid is not enough without the identity of this lock file.
                for (const damaged of [
                    "",
                    identity.replace(/"fileId":"/, "$&9"),
                    identity.replace(/"startTime":"/, "$&9"),
                    identity.replace(/,"startTime":"\d+"/, ""),
                ]) {
                    assert.notEqual(damaged, identity);
                    put(sidecar, damaged);
                    await assert.rejects(f.run(flags), failure(/only for the Nadi launcher/));
                }

                rmSync(sidecar);
                await assert.rejects(f.run(flags), failure(/only for the Nadi launcher/));
                put(sidecar, identity);
                assert.equal(existsSync(join(f.data, "update.json")), false);
                assert.deepEqual(f.snapshot(), before);
            }

            await assert.rejects(
                f.run({ ...flags, "expected-to": f.first }),
                failure(/changed after you confirmed/),
            );
            assert.deepEqual(f.snapshot(), before);
            assert.equal(f.backupCount(), 0);
            const { ok, rolledBack, toSha } = f.state().lastUpdate;

            assert.deepEqual([ok, rolledBack, toSha], [false, true, f.first]);
            await f.run(flags);
            assert.equal(f.local("rev-parse", "HEAD"), target);
            assert.equal(f.state().lastUpdate.ok, true);
        } finally {
            release();
        }
    },
);

test(
    "the launcher's message cancels an update, and the updater reports how it ended",
    unix,
    async (t) => {
        const f = fixture(t);
        const target = f.publish({ "a.txt": "two\n" }, "v0.10.0");
        const before = f.snapshot();
        const flags = {
            "under-launcher": true,
            channel: "stable",
            "expected-from": f.first,
            "expected-to": target,
        };

        t.after(takeLock(join(f.data, "launcher.lock")));

        /** Run it as the launcher does. Only a message can stop it here, never a signal. */
        const update = async (cancelAt?: string) => {
            const child = spawn(
                process.execPath,
                ["--input-type=module", "-e", driver, f.checkout, f.data, JSON.stringify(flags)],
                { env: f.env, stdio: ["ignore", "ignore", "pipe", "ipc"], timeout: 60_000 },
            );
            const messages: unknown[] = [];
            let stderr = "";

            child.stderr!.on("data", (text) => (stderr += text));
            child.on("message", (message) => messages.push(message));
            const closed = once(child, "close");

            if (cancelAt) {
                await until(() => existsSync(cancelAt), "npm to run", 30_000);
                child.send({ type: "cancel-update" });
            }

            const [code] = await closed;

            return { code, messages, stderr };
        };

        const outcome = { type: "update-outcome", runnable: true, installed: false };

        // Without the record of an update under way, nothing may change.
        put(join(f.data, "update.json", "in-the-way"), "");
        const unwritable = await update();

        assert.match(unwritable.stderr, /Update refused: could not write .*update\.json/);
        assert.deepEqual([unwritable.code, unwritable.messages], [1, [outcome]]);
        assert.deepEqual(f.snapshot(), before);
        rmSync(join(f.data, "update.json"), { recursive: true });

        f.npm("mkdir node_modules; touch ../npm-runs; sleep 60");
        const cancelled = await update(join(f.parent, "npm-runs"));

        assert.match(cancelled.stderr, /interrupted \(Nadi is quitting\)[^]*Rolled back to main/);
        assert.deepEqual([cancelled.code, cancelled.messages], [1, [outcome]]);
        assert.deepEqual(f.snapshot(), before);

        f.npm("mkdir node_modules");
        const done = await update();

        assert.deepEqual(
            [done.code, done.messages],
            [0, [{ ...outcome, installed: true, launcherChanged: false }]],
        );

        flags["expected-from"] = target;
        flags["expected-to"] = f.publish({ "a.txt": "three\n" }, "v0.11.0");
        f.npm("echo edited > a.txt; exit 72");
        const broken = await update();

        assert.match(broken.stderr, /ROLLBACK FAILED/);
        assert.deepEqual([broken.code, broken.messages], [1, [{ ...outcome, runnable: false }]]);
    },
);

/** An active managed service and a running Computer, both fake. `calls` lists what changed them. */
function running(t: TestContext, f: ReturnType<typeof fixture>) {
    const log = join(f.parent, "calls");
    const unit = join(f.env.HOME, ".config", "systemd", "user", "nadi.service");
    const cgroup = join(f.parent, "cgroup");
    const computer = "c".repeat(64);
    const docker = join(f.fakes, "docker");
    const server = createServer((request, response) => {
        const manifest = request.url === "/manifest.webmanifest";

        response.writeHead(manifest ? 200 : 401, { "content-type": "application/manifest+json" });
        response.end(JSON.stringify({ name: "Nadi", start_url: "/" }));
    });

    const register = (data: string) =>
        put(
            unit,
            `# Managed by nadi service (v1)\nWorkingDirectory=${f.checkout}\nExecStart="node" "nadi.js" "--data" "${data}" "--port" "40111"\n`,
        );

    const script = (path: string, text: string) => {
        put(path, `#!/bin/sh\n${text}\n`);
        chmodSync(path, 0o700);
    };

    put(log, "");
    put(join(f.parent, "active"), "");
    put(join(f.parent, "computer-runs"), "");
    put(cgroup, "0::/user.slice/app.slice/terminal.scope\n");
    register(f.data);
    script(
        join(f.fakes, "systemctl"),
        `cd "${f.parent}"
if [ "$2" = show ]; then
    test -f no-manager && exit 1
    test -f active && state=active || state=inactive
    printf 'LoadState=loaded\\nFragmentPath=%s\\nActiveState=%s\\n' "${unit}" "$state"
    exit
fi
echo "service $2" >> calls
test "$2" = stop && rm -f active || touch active`,
    );
    script(
        docker,
        `cd "${f.parent}"
test -f computer-runs && state=running || state=exited
case "$1" in
    context) echo unix:///var/run/docker.sock ;;
    info) echo '["Linux",[]]' ;;
    ps) case "$*" in *{{.ID}}*) test $state = exited || echo ${computer} ;; *) echo nadi-computer ;; esac ;;
    inspect) echo '["1","'$state'","sha256:${"a".repeat(64)}",[{"Destination":"/home/nadi","Type":"volume","Name":"nadi-computer-home","Driver":"local","RW":true}],"${computer}","1"]' ;;
    exec) case "$*" in *" ${computer} "*camofox.lock*) ;; *) exit 9 ;; esac
        test -f exec-fails && exit 1
        test -f browser-writes || echo ready ;;
    volume) echo '["local",null]' ;;
    run) test $state = exited || exit 9; case "$*" in *"du -sk"*) echo 1 ;; *--compare*) cat > /dev/null ;; *) echo tar ;; esac ;;
    stop | start)
        test "$2" = ${computer} || test "$4" = ${computer} || exit 9
        echo "computer $1" >> calls
        test -f "$1-fails" && exit 1
        test $1 = stop && rm computer-runs || touch computer-runs ;;
    *) exit 9 ;;
esac`,
    );
    Object.assign(f.env, { NADI_DOCKER: docker, NADI_CGROUP_FILE: cgroup });
    t.after(() => server.close());

    return {
        ...{ register, cgroup, docker },
        calls: () => {
            const lines = readFileSync(log, "utf8").split("\n").slice(0, -1);

            writeFileSync(log, "");

            return lines;
        },
        /** Answers like a started Nadi, on the port it returns. */
        listen: async () => {
            await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
            const port = String((server.address() as { port: number }).port);

            writeFileSync(unit, readFileSync(unit, "utf8").replace("40111", port));

            return port;
        },
    };
}

function missingNpm(f: ReturnType<typeof fixture>) {
    const path = join(f.parent, "no-npm");

    mkdirSync(path);

    for (const name of ["git", "unzip", "rm", "touch", "cat"]) {
        const binary = execFileSync("which", [name], { encoding: "utf8" }).trim();

        symlinkSync(binary, join(path, name));
    }

    symlinkSync(join(f.fakes, "systemctl"), join(path, "systemctl"));

    return { ...f.env, PATH: path, TEST_NODE_PATH: join(path, "node") };
}

const bounced = ["service stop", "computer stop", "computer start", "service restart"];

test("Git needs npm before stopping the service or Computer", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);
    const port = await live.listen();
    const env = missingNpm(f);

    assert.match((await f.run({}, port, env)).stdout, /Already up to date/);
    f.publish({ "a.txt": "two\n" }, "v0.10.0");
    const before = f.snapshot();

    await assert.rejects(f.run({}, port, env), failure(/Could not find npm/));
    assert.deepEqual([live.calls(), f.backupCount()], [[], 0]);
    assert.deepEqual(f.snapshot(), before);
});

test("a managed service and the Computer stop for the update and come back", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);
    const port = await live.listen();

    assert.match((await f.run({ channel: "main" }, port)).stdout, /Already up to date/);
    assert.deepEqual(live.calls(), []);
    const target = f.publish({ "a.txt": "two\n" }, "v0.10.0");

    put(join(f.checkout, "a.txt"), "mine\n");
    await assert.rejects(f.run({}, port), failure(/local changes/));
    assert.deepEqual(live.calls(), [], "a refusal does not interrupt Nadi");
    f.local("checkout", "-q", "a.txt");

    // The service lets go of its lock a moment after the stop.
    const release = takeLock(join(f.data, "harness.lock"));
    const timer = setInterval(() => {
        if (!existsSync(join(f.parent, "active"))) {
            clearInterval(timer);
            setTimeout(release, 500);
        }
    }, 50);

    t.after(() => clearInterval(timer));
    assert.match((await f.run({}, port)).stdout, /Doctor passed[^]*Nadi is ready on port/);
    assert.equal(f.local("rev-parse", "HEAD"), target);
    assert.deepEqual(live.calls(), bounced);

    // Without an active service only the Computer is paused, and nothing starts Nadi.
    rmSync(join(f.parent, "active"));
    f.publish({ "a.txt": "three\n" }, "v0.11.0");
    assert.match((await f.run({}, port)).stdout, /Start Nadi yourself/);
    assert.deepEqual(live.calls(), ["computer stop", "computer start"]);
});

test("another installation's service, or its own, is refused before any stop", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);

    f.publish({ "a.txt": "two\n" }, "v0.10.0");
    const before = f.snapshot();

    await assert.rejects(f.run({}, "40112"), failure(/another installation[^]*--port 40111/));
    live.register(join(f.parent, "other data"));
    await assert.rejects(f.run(), failure(/another installation[^]*other data/));
    live.register(f.data);
    // Registered, but nobody can say whether it runs.
    put(join(f.parent, "no-manager"), "");
    await assert.rejects(f.run(), failure(/could not check[^]*your own login session/));
    rmSync(join(f.parent, "no-manager"));
    assert.equal(f.backupCount(), 0);
    put(live.cgroup, "0::/user.slice/app.slice/nadi.service\n");
    await assert.rejects(f.run(), failure(/inside the Nadi service[^]*Settings → Server/));
    assert.deepEqual(live.calls(), []);
    assert.deepEqual(f.snapshot(), before);
});

test("after any failure Nadi and the Computer come back on their own", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);
    const port = await live.listen();

    f.publish({ "npm-fails": "", "a.txt": "two\n" }, "v0.10.0");
    const before = f.snapshot();

    put(join(f.parent, "stop-fails"), "");
    await assert.rejects(f.run({}, port), failure(/Docker stop failed/));
    assert.deepEqual(live.calls(), bounced);
    rmSync(join(f.parent, "stop-fails"));

    put(join(f.parent, "start-fails"), "");
    await assert.rejects(f.run({}, port), (error: { stdout: string; stderr: string }) => {
        assert.match(error.stderr, /Could not start the Computer[^]*Rolled back/);
        assert.match(error.stdout, /Nadi is ready again on port \d+, without the update/);

        return true;
    });
    assert.deepEqual(live.calls(), bounced, "a Computer that fails to start does not hold Nadi");
    assert.deepEqual(f.snapshot(), before);

    // Ctrl-C during the backup, long before anything is installed.
    put(join(f.parent, "computer-runs"), "");
    rmSync(join(f.parent, "start-fails"));
    const docker = readFileSync(live.docker, "utf8");

    writeFileSync(live.docker, docker.replace("    run) ", "    run) kill -INT $PPID; "));
    await assert.rejects(f.run({}, port), failure(/interrupted \(SIGINT\)/));
    assert.deepEqual(live.calls(), bounced);
    assert.deepEqual(f.snapshot(), before);
    writeFileSync(live.docker, docker);

    // The rollback itself fails: neither Nadi nor the Computer may start from what is left.
    f.npm("echo edited > a.txt; exit 72");
    await assert.rejects(
        f.run({}, port),
        failure(
            /Computer stays stopped[^]*docker start c{64}[^]*Nadi stays stopped[^]*ROLLBACK FAILED/,
        ),
    );
    assert.deepEqual(live.calls(), bounced.slice(0, 2));
});

test("without a service, a failed rollback also leaves the Computer stopped", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);

    rmSync(join(f.parent, "active"));
    f.publish({ "a.txt": "two\n" }, "v0.10.0");
    f.npm("echo edited > a.txt; exit 72");
    await assert.rejects(
        f.run(),
        failure(/Computer stays stopped[^]*docker start c{64}[^]*ROLLBACK FAILED/),
    );
    assert.deepEqual(live.calls(), ["computer stop"]);
});

test(
    "a Computer browser that may still write stops the update, not the Computer",
    linux,
    async (t) => {
        const f = fixture(t);
        const live = running(t, f);
        const port = await live.listen();

        f.publish({ "a.txt": "two\n" }, "v0.10.0");
        const before = f.snapshot();

        for (const problem of ["browser-writes", "exec-fails"]) {
            put(join(f.parent, problem), "");
            await assert.rejects(
                f.run({}, port),
                failure(/Camofox browser is still running or could/),
            );
            rmSync(join(f.parent, problem));
            assert.deepEqual(live.calls(), ["service stop", "service restart"]);
        }

        assert.deepEqual(f.snapshot(), before);
        assert.equal(f.backupCount(), 0);
    },
);

test("an installed update fails when only the Computer does not come back", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);
    const port = await live.listen();
    const target = f.publish({ "a.txt": "two\n" }, "v0.10.0");

    put(join(f.parent, "start-fails"), "");
    await assert.rejects(
        f.run({}, port),
        failure(/Update installed; Nadi ready; Computer not restarted \(c{64}\)\./),
    );
    assert.equal(f.local("rev-parse", "HEAD"), target);
    const { ok, computerDown } = f.state().lastUpdate;

    assert.deepEqual([ok, computerDown], [true, "c".repeat(64)]);
    assert.deepEqual(live.calls(), bounced);
});

test("--from never touches the service, the Computer or the old checkout", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);
    const from = join(f.parent, "release");

    rmSync(join(f.parent, "computer-runs"));
    f.git(f.parent, "clone", "-q", join(f.parent, "remote.git"), from);
    put(join(from, "package-lock.json"), "{}");
    rmSync(join(f.checkout, ".git"), { recursive: true });
    const env = missingNpm(f);
    const before = readdirSync(f.parent);

    await assert.rejects(f.run({ from }, undefined, env), failure(/Could not find npm/));
    assert.deepEqual([live.calls(), f.backupCount()], [[], 0]);
    assert.deepEqual(readdirSync(f.parent), before);
    assert.equal(f.read("node_modules/version"), "old\n");
    const { stdout } = await f.run({ from });

    assert.match(stdout, /New checkout: [^]*Nothing was restarted/);
    assert.deepEqual(live.calls(), []);
    assert.equal(f.read("node_modules/version"), "old\n");
});

test("stored command output has no credentials or control characters", () => {
    const text = sanitize(
        "\u001b[31mred\u001b[0m\u0007\tok\nAuthorization: Basic c2VjcmV0\n//r/:_authToken=secret1\nhttps://x/?token=secret2&a=1\nghp_secret3secret3secret3",
    );

    assert.equal(text, "red\tok\nAuthorization: ***\n//r/:_authToken=***\nhttps://x/\n***");
    assert.ok(sanitize("long line\n".repeat(50_000)).length <= 2001);
});

test("the update log keeps its recent end and never follows a link", unix, (t) => {
    const data = mkdtempSync(join(root, "update-log-"));
    const log = join(data, "update.log");

    t.after(() => rmSync(data, { recursive: true, force: true }));
    put(join(data, "private"), "elsewhere\n");
    symlinkSync("private", log);
    recordUpdate(data, {}, "first");
    assert.match(readFileSync(log, "utf8"), /^\S+ first\n$/);
    rmSync(log);
    execFileSync("mkfifo", [log]);
    recordUpdate(data, {}, "second");
    assert.match(readFileSync(log, "utf8"), /^\S+ second\n$/);
    put(log, `${"old line\n".repeat(50_000)}recent\n`);
    recordUpdate(data, {}, "third");
    assert.match(readFileSync(log, "utf8"), /^(old line\n)+recent\n\S+ third\n$/);
    assert.ok(lstatSync(log).size <= 256 * 1024);
});

test("ZIP updater without npm reports a runnable checkout", linux, async (t) => {
    const f = fixture(t);
    const live = running(t, f);
    const source = join(f.parent, "release");

    put(join(source, "package.json"), '{"name":"nadi","version":"0.99.0"}');
    put(join(source, "package-lock.json"), "{}");
    put(join(source, "bin/nadi.js"), "");
    put(join(source, "src/server/main.ts"), "");
    put(join(source, "src/launcher/main.ts"), "");
    const archive = join(f.data, `.update-upload-${randomUUID()}.zip`);

    execFileSync("zip", ["-qr", archive, "."], { cwd: source });
    const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
    const flags = { "under-launcher": true, from: archive, "expected-sha256": sha256 };
    const before = f.snapshot();

    t.after(takeLock(join(f.data, "launcher.lock")));
    const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", driver, f.checkout, f.data, JSON.stringify(flags)],
        { env: missingNpm(f), stdio: ["ignore", "ignore", "pipe", "ipc"], timeout: 60_000 },
    );
    const messages: unknown[] = [];
    let stderr = "";

    child.stderr!.on("data", (text) => (stderr += text));
    child.on("message", (message) => messages.push(message));
    const [code] = await once(child, "close");

    assert.match(stderr, /Could not find npm/);
    assert.deepEqual(
        [code, messages],
        [1, [{ type: "update-outcome", runnable: true, installed: false }]],
    );
    assert.deepEqual([live.calls(), f.backupCount()], [[], 0]);
    assert.deepEqual(f.snapshot(), before);
    assert.ok(existsSync(archive));
});

test(
    "launcher ZIP update swaps entries in place and rolls back a failed Doctor",
    unix,
    async (t) => {
        const f = fixture(t);
        const inode = lstatSync(f.checkout).ino;
        const source = join(f.parent, "release");

        put(
            join(source, "package.json"),
            JSON.stringify({
                name: "nadi",
                version: "0.99.0",
                dependencies: { "@earendil-works/pi-durable": "^1.8.0" },
            }),
        );
        put(join(source, "package-lock.json"), "{}");
        put(join(source, "src", "server", "main.ts"), "");
        put(join(source, "src", "launcher", "main.ts"), "");
        put(join(source, "computer", "Dockerfile"), "FROM scratch\n");
        put(
            join(source, "bin", "nadi.js"),
            'console.log(JSON.stringify({ ok: !require("node:fs").existsSync("node_modules/doctor-fails") }));',
        );
        const archive = join(f.data, `.update-upload-${randomUUID()}.zip`);

        execFileSync("zip", ["-qr", archive, "."], { cwd: source });
        const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
        const flags = { "under-launcher": true, from: archive, "expected-sha256": sha256 };

        t.after(takeLock(join(f.data, "launcher.lock")));

        // On a Git checkout, ZIP overlay refuses dirty/colliding files, rolls back cleanly, and keeps local folders.
        put(join(f.checkout, ".worktrees", "keep", "x.txt"), "wt\n");
        put(join(f.checkout, "tasks", "note.md"), "local\n");
        put(join(f.checkout, "a.txt"), "dirty\n");
        await assert.rejects(f.run(flags), failure(/commit or stash/i));
        put(join(f.checkout, "a.txt"), "one\n");
        put(join(f.checkout, "computer", "Dockerfile"), "untracked-collision\n");
        await assert.rejects(f.run(flags), failure(/untracked file would be overwritten/i));
        rmSync(join(f.checkout, "computer"), { recursive: true, force: true });

        const priorPkg = f.read("package.json");

        f.npm("mkdir node_modules; touch node_modules/doctor-fails");
        await assert.rejects(f.run(flags), failure(/Doctor did not confirm/));
        assert.equal(f.read("a.txt"), "one\n");
        assert.equal(f.read("package.json"), priorPkg);
        assert.equal(f.read("node_modules/version"), "old\n");
        assert.equal(existsSync(join(f.checkout, "computer", "Dockerfile")), false);
        assert.equal(f.read(".worktrees/keep/x.txt"), "wt\n");
        assert.equal(f.read("tasks/note.md"), "local\n");

        f.npm("mkdir node_modules; echo new > node_modules/version");
        await f.run(flags);
        assert.equal(existsSync(join(f.checkout, ".git")), true);
        assert.equal(f.read(".worktrees/keep/x.txt"), "wt\n");
        assert.equal(f.read("tasks/note.md"), "local\n");
        assert.equal(f.read("a.txt"), "one\n");
        assert.equal(f.read("computer/Dockerfile"), "FROM scratch\n");
        assert.equal(f.state().lastUpdate.ok, true);

        // Non-Git checkout replaces the full tree in place and rolls back a failed Doctor.
        const archive2 = join(f.data, `.update-upload-${randomUUID()}.zip`);

        execFileSync("zip", ["-qr", archive2, "."], { cwd: source });
        const sha256_2 = createHash("sha256").update(readFileSync(archive2)).digest("hex");
        const flags2 = { "under-launcher": true, from: archive2, "expected-sha256": sha256_2 };

        rmSync(join(f.checkout, ".git"), { recursive: true, force: true });
        rmSync(join(f.checkout, "computer"), { recursive: true, force: true });

        await assert.rejects(
            f.run({ ...flags2, "expected-sha256": "0".repeat(64) }),
            failure(/ZIP changed/),
        );
        f.npm("mkdir node_modules; touch node_modules/doctor-fails");
        await assert.rejects(f.run(flags2), failure(/Doctor did not confirm/));
        assert.equal(f.read("a.txt"), "one\n");
        assert.equal(f.state().lastUpdate.rolledBack, true);
        assert.deepEqual(f.previous(), []);

        f.npm("mkdir node_modules; echo new > node_modules/version");
        await f.run(flags2);
        assert.equal(lstatSync(f.checkout).ino, inode);
        assert.equal(existsSync(join(f.checkout, "a.txt")), false);
        assert.equal(existsSync(archive2), false);
        assert.deepEqual(f.previous(), []);
        const { ok, targetRef, toSha, computerChanged } = f.state().lastUpdate;

        assert.deepEqual(
            [ok, targetRef, toSha, computerChanged],
            [true, "v0.99.0", sha256_2, true],
        );
    },
);
