import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendPath, prependPath, resolveNpm } from "../../../src/npm-cli.ts";

function layout(t: TestContext) {
    const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "npm layout "));

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    return (relative: string) => {
        const file = join(dir, relative);

        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, "");

        return file;
    };
}

const win32 = "win32" as const;
const cli = "node_modules/npm/bin/npm-cli.js";

test("Windows checks the Node bundle before the inherited npm CLI", (t) => {
    const put = layout(t);
    const execPath = put("node/node.exe");
    const env = { npm_execpath: put("npm/npm-cli.js") };
    const options = { env, execPath, platform: win32 };

    assert.deepEqual(resolveNpm(options).prefixArgs, [env.npm_execpath]);
    const bundled = put(`node/${cli}`);

    assert.deepEqual(resolveNpm(options), {
        command: execPath,
        prefixArgs: [bundled],
        resolvedFrom: "bundled",
    });
});

test("Windows skips opaque shims and looks beside and above the PATH wrapper", (t) => {
    const put = layout(t);
    const execPath = put("node/node.exe");
    const opaque = dirname(put("opaque/npm.cmd"));
    const bin = dirname(put("package/bin/npm"));
    const env = {
        Path: `${opaque};relative;;${opaque};"${bin}"`,
        npm_execpath: put("npm/other.js"),
    };
    const options = { env, execPath, platform: win32 };

    assert.throws(() => resolveNpm(options), /npm.cmd shim on PATH/);
    const parentCli = put(`package/${cli}`);

    assert.deepEqual(resolveNpm(options).prefixArgs, [parentCli]);
    const siblingCli = put(`package/bin/${cli}`);

    assert.deepEqual(resolveNpm(options).prefixArgs, [siblingCli]);
});

test("Windows uses an npm.exe directly and preserves the existing Path key", (t) => {
    const put = layout(t);
    const execPath = put("node/node.exe");
    const command = put("npm/npm.exe");
    const env = { Path: dirname(command) };

    prependPath(env, dirname(execPath), win32);
    appendPath(env, "C:\\Last", win32);
    assert.deepEqual(env, { Path: `${dirname(execPath)};${dirname(command)};C:\\Last` });
    assert.deepEqual(resolveNpm({ env, execPath, platform: win32 }), {
        command,
        prefixArgs: [],
        resolvedFrom: "path-exe",
    });
});

test("POSIX npm order and symlinked Node bundles", { skip: process.platform === win32 }, (t) => {
    const put = layout(t);
    const bundle = put(`node/lib/${cli}`);
    const execPath = join(dirname(put("bin/marker")), "node");

    fs.symlinkSync(put("node/bin/node"), execPath);
    const command = put("bin/npm");
    const env = { PATH: dirname(command) };
    const options = { env, execPath, platform: "linux" as const };

    assert.deepEqual(resolveNpm(options).prefixArgs, [bundle]);
    fs.chmodSync(command, 0o700);
    assert.equal(resolveNpm(options).command, command);
    assert.deepEqual(resolveNpm({ ...options, posixOrder: "bundled-first" }).prefixArgs, [bundle]);
    const windowsBundle = put(`node/bin/${cli}`);

    const found = resolveNpm({ execPath, platform: win32, env: {} });

    assert.deepEqual(found.prefixArgs, [windowsBundle]);
});
