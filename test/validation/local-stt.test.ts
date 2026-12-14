import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../contrib/local-stt/test_server.py", import.meta.url));

test("local STT server passes its Python HTTP tests", () => {
    const run = spawnSync("python3", ["-B", script], { encoding: "utf8", timeout: 60_000 });

    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr || run.stdout);
});
