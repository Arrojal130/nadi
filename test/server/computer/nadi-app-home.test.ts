import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Computer app registry preserves admission, archive replay, and fixed discovery", () => {
    const fixture = fileURLToPath(new URL("../../nadi-app-home.py", import.meta.url));
    const result = spawnSync("python3", ["-B", fixture], { encoding: "utf8", timeout: 10_000 });

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
});
