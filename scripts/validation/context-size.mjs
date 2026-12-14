// Size report for the text agents load. A report, never a failure: fold or trim what it marks.
import { existsSync, readFileSync } from "node:fs";

const LIMITS = {
    "AGENTS.md": 8000,
    "STATE.md": 10000,
    ".agents/validation.md": 6000,
    "tasks/BOARD.md": 40000,
    "tasks/ROADMAP.md": 40000,
    "tasks/brainstorm.md": 40000,
};
const root = new URL("../../", import.meta.url);

for (const [path, limit] of Object.entries(LIMITS)) {
    const file = new URL(path, root);

    if (existsSync(file)) {
        const size = readFileSync(file, "utf8").length;

        if (size > limit) {
            console.warn(`context-size: ${path} has ${size} characters (limit ${limit})`);
        }
    }
}
