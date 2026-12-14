import { get, type IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

function request(port: number, path: string, timeout = 3000): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
        get(
            `http://127.0.0.1:${port}${path}`,
            { agent: false, signal: AbortSignal.timeout(timeout) },
            resolve,
        ).once("error", reject);
    });
}

/** Recognize the local app without requesting credentials or following redirects to another server. */
export async function isNadiRunning(port: number): Promise<boolean> {
    try {
        const response = await request(port, "/manifest.webmanifest");

        if (
            response.statusCode !== 200 ||
            response.headers["content-type"] !== "application/manifest+json"
        ) {
            response.destroy();

            return false;
        }

        const chunks: Buffer[] = [];
        let bytes = 0;

        for await (const chunk of response as AsyncIterable<Buffer>) {
            bytes += chunk.length;

            if (bytes > 16 * 1024) {
                return false;
            }

            chunks.push(chunk);
        }

        const manifest = JSON.parse(Buffer.concat(chunks).toString("utf8"));

        return manifest?.name === "Nadi" && manifest?.start_url === "/";
    } catch {
        return false;
    }
}

/** The server holds this request, then answers 503, until the chat database is open. */
async function databaseOpen(port: number, timeout: number): Promise<boolean> {
    try {
        const response = await request(port, "/api/me", timeout);

        response.destroy();

        return response.statusCode !== 503;
    } catch {
        return false;
    }
}

/** Static files answer before the chat database opens, so the manifest alone does not mean ready. */
export async function waitForNadiReady(port: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        if (
            (await isNadiRunning(port)) &&
            (await databaseOpen(port, Math.max(1000, Math.min(5000, deadline - Date.now()))))
        ) {
            return true;
        }

        if (Date.now() >= deadline) {
            return false;
        }

        await sleep(250);
    }
}
