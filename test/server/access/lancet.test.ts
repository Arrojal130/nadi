// Lancet Guard when the installed guard cannot load: it blocks only while its settings turn it on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "nadi-lancet-"));
const guard = join(root, "guard");

mkdirSync(join(guard, "src"), { recursive: true });
writeFileSync(join(guard, "src", "gate.ts"), 'throw new Error("broken guard");\n');
// This file runs in its own process: point the guard and its settings file at the temp folder.
process.env.PI_POCKET_LANCET_DIR = guard;
process.env.HOME = join(root, "home");
// Windows finds the home folder through USERPROFILE.
process.env.USERPROFILE = join(root, "home");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
delete process.env.PI_POCKET_GUARD;
mkdirSync(join(root, "home", ".pi"), { recursive: true });

const { LancetGuard } = await import("../../../src/server/access/lancet.ts");

after(() => rmSync(root, { recursive: true, force: true }));

test("a guard that cannot load stays out of the way while off, and blocks while on", async () => {
    const lancet = new LancetGuard();
    const settings = join(root, "home", ".pi", "lancet-guard.json");

    // No settings file: off, as the guard's own default.
    assert.equal(await lancet.judge("bash", { command: "ls" }, root), undefined);

    // On, with a byte order mark as some editors write: every guarded call is blocked.
    writeFileSync(settings, '\uFEFF{"enabled": true}');
    const judged = await lancet.judge("bash", { command: "ls" }, root);

    assert.equal(judged?.decision.action, "block");
    const dbBlocked = await lancet.judge("bash", { command: "cp pocket.sqlite /tmp/bak" }, root);

    assert.equal(dbBlocked?.decision.action, "block");
});

test("live pocket.sqlite calls require approval even with NADI_GUARD=off and Lancet uninstalled", async () => {
    const prevDir = process.env.PI_POCKET_LANCET_DIR;
    const prevGuard = process.env.NADI_GUARD;

    process.env.PI_POCKET_LANCET_DIR = join(root, "missing-lancet");
    process.env.NADI_GUARD = "off";

    try {
        const lancet = new LancetGuard();

        assert.equal(lancet.disabled, true);
        assert.equal(lancet.directory, undefined);

        for (const command of [
            "cp ~/.nadi/pocket.sqlite /tmp/bak.sqlite",
            "sqlite3 /data/pocket.sqlite '.backup /tmp/b.db'",
            "ls pocket.sqlite-wal",
            "cat pocket.sqlite-shm",
        ]) {
            const judged = await lancet.judge("bash", { command }, root);

            assert.equal(judged?.decision.action, "ask", command);
            assert.equal(judged?.decision.source, "live-database", command);
        }

        const bg = await lancet.judge(
            "background",
            { action: "start", command: "cp pocket.sqlite /tmp/x" },
            root,
        );

        assert.equal(bg?.decision.action, "ask");
        assert.equal(bg?.decision.source, "live-database");

        for (const [tool, path, cwd] of [
            ["write", "pocket.sqlite", root],
            ["edit", "../data/pocket.sqlite-wal", root],
            ["write", "/var/lib/nadi/pocket.sqlite-shm", root],
            ["edit", ".", join(root, "pocket.sqlite")],
        ] as const) {
            const judged = await lancet.judge(tool, { path }, cwd);

            assert.equal(judged?.decision.action, "ask", `${tool} ${path}`);
            assert.equal(judged?.decision.source, "live-database", `${tool} ${path}`);
        }

        for (const action of ["list", "output", "stop"]) {
            assert.equal(
                await lancet.judge("background", { action, id: "x" }, root),
                undefined,
                action,
            );
        }

        assert.equal(await lancet.judge("bash", { command: "rm -rf /tmp/x" }, root), undefined);
        assert.equal(await lancet.judge("write", { path: "notes.txt" }, root), undefined);
        assert.equal(await lancet.judge("read", { path: "pocket.sqlite" }, root), undefined);
    } finally {
        process.env.PI_POCKET_LANCET_DIR = prevDir;

        if (prevGuard === undefined) {
            delete process.env.NADI_GUARD;
        } else {
            process.env.NADI_GUARD = prevGuard;
        }
    }
});
