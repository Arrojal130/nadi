import { accessSync, constants } from "node:fs";
import { BUNDLED_SAMSKARA_BIN } from "../src/server/nadi/context/samskara-launch.ts";

/** Resolve the bundled executable before a test adds its own wrapper to PATH. */
export function findSamskaraCli(): string | undefined {
    try {
        accessSync(BUNDLED_SAMSKARA_BIN, constants.X_OK);

        return BUNDLED_SAMSKARA_BIN;
    } catch {
        return undefined;
    }
}
