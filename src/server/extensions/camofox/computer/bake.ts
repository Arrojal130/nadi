import { mkdtemp, rename, rm } from "node:fs/promises";
import { buildRuntime, installTarget } from "../installer/assets.ts";

// Run in a target-architecture image stage, with the same Node as the final image.
const target = installTarget();

if (process.platform !== "linux" || typeof target === "string") {
    throw new Error(typeof target === "string" ? target : "Expected a Linux Computer target.");
}

const stage = await mkdtemp("/opt/nadi/cfx-build-");

try {
    const installed = await buildRuntime({
        stage,
        target,
        signal: AbortSignal.timeout(20 * 60_000),
        phase: (phase) => console.log(`Camofox: ${phase}`),
        count: () => {},
    });

    await rename(installed, "/opt/nadi/camofox");
} finally {
    await rm(stage, { recursive: true, force: true });
}
