import { cleanUp, root } from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { listFiles, skipWalkDirectory } from "../../../src/server/work/files/files.ts";

after(() => cleanUp());

/** Make the files at `paths` (each holding its own name) under `dir`. */
function files(dir: string, paths: string[]): void {
    for (const path of paths) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), path);
    }
}

test("in a repository, the list is git's: tracked and untracked files, not ignored ones, relative to the folder", async () => {
    const repo = join(root, "mention-repo");

    files(repo, [
        ".gitignore",
        "README.md",
        "src/app.ts",
        "src/deep/util.ts",
        "build/out.js",
        "notes.txt",
    ]);
    writeFileSync(join(repo, ".gitignore"), "build/\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });

    git("init", "-q");
    git("add", ".gitignore", "README.md", "src");
    const list = await listFiles(repo);

    assert.deepEqual(list.files.sort(), [
        ".gitignore",
        "README.md",
        "notes.txt",
        "src/app.ts",
        "src/deep/util.ts",
    ]);
    assert.equal(list.truncated, false);
    // From a folder inside the repository: its own files, relative to it.
    assert.deepEqual((await listFiles(join(repo, "src"))).files.sort(), ["app.ts", "deep/util.ts"]);
});

test("outside a repository, a walk lists what it can read, passes over a folder it cannot open, and stops at its limit", async () => {
    const folder = join(root, "mention-walk");
    const locked = join(folder, "locked");

    files(folder, ["a.txt", "notes.txt", "src/app.ts", ".cache/private", "node_modules/pkg"]);
    mkdirSync(locked, { mode: 0o000 });

    try {
        assert.deepEqual((await listFiles(folder)).files.sort(), [
            "a.txt",
            "notes.txt",
            "src/app.ts",
        ]);
        assert.deepEqual(
            await listFiles(folder, 1).then(({ files, truncated }) => ({ files, truncated })),
            {
                files: ["a.txt"],
                truncated: true,
            },
        );
    } finally {
        chmodSync(locked, 0o755);
    }
});

test("the walk prunes OS folders, not ordinary folders with the same names", () => {
    for (const name of ["proc", "sys", "dev", "run"]) {
        assert.equal(skipWalkDirectory("/", "", name, "linux"), true);
        assert.equal(skipWalkDirectory("/", "work", name, "linux"), false);
    }

    const mac = (cwd: string, name: string) =>
        skipWalkDirectory(cwd, "", name, "darwin", "/Users/owner");
    const win = (cwd: string, name: string) =>
        skipWalkDirectory(cwd, "", name, "win32", "C:\\Users\\owner");

    assert.equal(mac("/System/Volumes/Data", "Library"), true);
    assert.equal(mac("/", "System"), true);
    assert.equal(mac("/Users/owner", "Library"), true);
    assert.equal(mac("/Users/owner/Pictures", "Family.PhotosLibrary"), true);
    assert.equal(mac("/Users/owner/work", "Library"), false);
    assert.equal(win("D:\\", "WINDOWS"), true);
    assert.equal(win("C:\\", "$Recycle.Bin"), true);
    assert.equal(win("c:\\USERS\\owner", "appdata"), true);
    assert.equal(win("C:\\work", "Windows"), false);
});
