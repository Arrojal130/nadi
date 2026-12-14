import assert from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkNodeVersion, checkTmpdir, fixtureTmpdir } from "../../scripts/tmpdir-check.ts";

test("checkTmpdir rejects checkout and overlong paths, and checkNodeVersion enforces Node 26", () => {
    assert.throws(() => checkTmpdir(process.cwd()), /TMPDIR is inside the project/);

    if (process.platform !== "win32") {
        assert.throws(() => checkTmpdir(`/tmp/${"a".repeat(50)}`), /TMPDIR path is too long/);
        assert.doesNotThrow(() => checkTmpdir("/tmp"));
    }

    assert.throws(() => checkNodeVersion(26, "22.14.0"), /Node 26 is required/);
    assert.doesNotThrow(() => checkNodeVersion(26, "26.12.1"));
});

test("a parent Git marker stays untouched and out of server fixtures", (t) => {
    const parent = mkdtempSync(join(tmpdir(), "nh-git-"));
    const dir = join(parent, "child");
    const marker = join(parent, ".git");

    t.after(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(dir);
    writeFileSync(marker, "gitdir: fixture");

    if (process.platform === "win32") {
        assert.throws(() => fixtureTmpdir(dir), /outside Git/);
    } else {
        assert.equal(fixtureTmpdir(dir), "/var/tmp");
    }

    assert.equal(readFileSync(marker, "utf8"), "gitdir: fixture");
});

test("Windows allows a long temporary path, but still refuses the checkout and missing directories", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "nh11-"));
    const long = join(realpathSync.native(dir), "a".repeat(55));

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(long);
    t.mock.property(process, "platform", "win32");
    assert.doesNotThrow(() => checkTmpdir(long));
    assert.throws(() => checkTmpdir(process.cwd()), /inside the project/);
    assert.throws(() => checkTmpdir(join(long, "missing")), /does not exist/);
});

test(
    "checkTmpdir rejects a symlink path whose parent resolves differently when normalized",
    { skip: process.platform === "win32" },
    (t) => {
        const dir = mkdtempSync("/tmp/nh11-");

        t.after(() => rmSync(dir, { recursive: true, force: true }));
        mkdirSync(`${dir}/a/b`, { recursive: true });
        symlinkSync("a/b", `${dir}/link`);
        // The filesystem resolves this to dir/a, but fixture path joining resolves it to dir.
        assert.throws(() => checkTmpdir(`${dir}/link/..`), /TMPDIR resolves differently/);
        assert.doesNotThrow(() => checkTmpdir("/tmp"));
    },
);
