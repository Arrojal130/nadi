// `npm test`: where the full-suite wrapper can run (bash, flock, ionice), it runs, so one suite at a time uses the
// machine. Elsewhere (CI, Nix, Windows, macOS) plain Node runs the files, four at a time.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureTmpdir } from "../tmpdir-check.ts";

export function testCommand(
    env: Record<string, string | undefined>,
    extra: string[],
    has: (path: string) => boolean = existsSync,
): string[] {
    const onPath = (tool: string) =>
        (env.PATH ?? "").split(delimiter).some((folder) => folder && has(join(folder, tool)));

    if (!env.CI && has("/bin/bash") && onPath("flock") && onPath("ionice")) {
        return ["./scripts/full-suite", ...extra];
    }

    const concurrency = env.NADI_TEST_CONCURRENCY || "4";
    const options = [`--test-concurrency=${concurrency}`, "--test-timeout=120000", ...extra];

    return [process.execPath, "--test", ...options, "test/**/*.test.ts"];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [command, ...args] = testCommand(process.env, process.argv.slice(2));
    const cwd = fileURLToPath(new URL("../../", import.meta.url));

    process.env.TMPDIR = fixtureTmpdir();
    const result = spawnSync(command!, args, { cwd, stdio: "inherit" });

    if (result.error) {
        throw result.error;
    }

    process.exitCode = result.status ?? 1;
}
