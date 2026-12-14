/** Read only the choice lists from an explicitly selected, stopped pre-NH-1 config.json. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import {
    preUpgradeExtensionConflicts,
    readExtensionChoices,
} from "../../src/server/extension-runtime/extension-names.ts";

const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

function readConfig(path: string): unknown {
    const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);

    try {
        const stat = fstatSync(file);

        if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
            throw new Error("Not a supported config file.");
        }

        const buffer = Buffer.alloc(stat.size + 1);
        const bytes = readSync(file, buffer);

        if (bytes !== stat.size) {
            throw new Error("Config size changed during the read.");
        }

        return JSON.parse(buffer.toString("utf8", 0, bytes));
    } finally {
        closeSync(file);
    }
}

const [path, ...extra] = process.argv.slice(2);

if (path === undefined || path === "" || extra.length > 0) {
    console.error(
        "Usage: node scripts/agent-files/preflight-extension-rename.ts /path/to/config.json",
    );
    process.exitCode = 2;
} else {
    try {
        const conflicts = preUpgradeExtensionConflicts(readExtensionChoices(readConfig(path)));

        if (conflicts.length > 0) {
            console.log(conflicts.join("\n"));
            process.exitCode = 1;
        }
    } catch {
        // Node's I/O and JSON errors can contain private paths or fragments of the config.
        console.error(
            "Cannot read a supported config JSON file with valid extension choice lists (16 MiB limit).",
        );
        process.exitCode = 2;
    }
}
