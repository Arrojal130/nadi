/** Offline operations use the existing launcher and harness locks. Restore also spans the rename gap. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { refuseDuringRestore } from "../restore-marker.ts";
import { isLockHeldByPid, takeLock } from "../server/runtime/lock.ts";

export const STORE_LOCKS = ["launcher.lock", "harness.lock"];

/** Retry the lock itself: only `takeLock` can tell a stale lock file from a live one. */
async function waitForLock(file: string, deadline: number): Promise<() => void> {
    for (;;) {
        try {
            return takeLock(file);
        } catch (error) {
            if (Date.now() >= deadline) {
                throw error;
            }

            await sleep(250);
        }
    }
}

/**
 * `waitMs` is for a Nadi that was just told to stop. Without it, a running one is refused at once.
 * `underLauncher` is for a command the launcher itself runs while its server is down: that launcher keeps
 * its own lock, so only the server's is taken.
 */
export async function stopped<T>(
    data: string,
    work: () => T | Promise<T>,
    restoring = false,
    waitMs = 0,
    { underLauncher = false }: { underLauncher?: boolean } = {},
): Promise<T> {
    const release: (() => void)[] = [];
    const deadline = Date.now() + waitMs;

    try {
        if (!restoring) {
            refuseDuringRestore(data);
        }

        if (underLauncher && !isLockHeldByPid(join(data, "launcher.lock"), process.ppid)) {
            throw new Error(
                "--under-launcher is only for the Nadi launcher that runs on this data folder.",
            );
        }

        if (lstatSync(data, { throwIfNoEntry: false })) {
            for (const name of underLauncher ? ["harness.lock"] : STORE_LOCKS) {
                release.push(await waitForLock(join(data, name), deadline));
            }
        }

        if (!restoring) {
            refuseDuringRestore(data);
        }

        return await work();
    } finally {
        for (const unlock of release.reverse()) {
            unlock();
        }
    }
}
