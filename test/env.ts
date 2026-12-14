// The isolated Pi install and folders the server tests use. helpers.ts imports this first, so it runs before any module
// from src/ reads Pi's config folder.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTmpdir } from "../scripts/tmpdir-check.ts";

// Fixtures go in TMPDIR: never inside the project (a direct `node --test` with such a TMPDIR would write them there).
checkTmpdir();

export const root = mkdtempSync(join(tmpdir(), "nadi-test-"));
// Best effort, on a normal exit, also for a file that never calls `cleanUp` or whose `after` failed: /tmp is memory
// here. A process killed by a signal runs neither `after` nor this, and its root stays.
process.on("exit", () => {
    try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
        // A browser still writing its profile: what is left stays.
    }
});
// Isolate from the real Pi install: its auth, settings, skills, and Lancet Guard.
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PI_POCKET_GUARD = "off";
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
/** The folder test sessions work in. */
export const work = join(root, "work");
mkdirSync(work);
/** The home folder the app finds `~/.agents/skills` in, for the same isolation. */
export const home = join(root, "home");
mkdirSync(home);
