import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_DOWNLOAD_BYTES, MAX_DOWNLOADS } from "../../browser/transfer-limits.ts";
import { FILE_INPUT_SCRIPT } from "../../browser/page-scripts.ts";

export const downloadFolder = (root) => join(process.cwd(), "downloads", root);

function contained(folder, file) {
    const rel = relative(folder, file);

    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export class UploadRejected extends Error {}

async function uploadPaths(folder, paths, checkPath) {
    if (!isAbsolute(folder) || !Array.isArray(paths) || paths.length === 0 || paths.length > 10) {
        throw new UploadRejected("Invalid upload");
    }

    const workspace = await realpath(folder);
    let total = 0;
    const verified = [];

    for (const path of paths) {
        const actual = await realpath(path);
        const info = await stat(actual);

        total += info.size;

        if (!contained(workspace, actual) || !info.isFile() || total > MAX_DOWNLOAD_BYTES) {
            throw new UploadRejected(
                "Uploads must be regular files in this chat's workspace, up to 100 MB total.",
            );
        }

        await checkPath?.(workspace, actual, folder).catch(() => {
            throw new UploadRejected(
                "The workspace and upload must be on the Computer home volume or in the same managed /nadi/bots/<bot> workspace.",
            );
        });
        verified.push(actual);
    }

    return verified;
}

export async function upload(page, { target, paths, workspace }, checkPath) {
    const files = await uploadPaths(workspace, paths, checkPath);
    const handle = await page.evaluateHandle(`${FILE_INPUT_SCRIPT}(${JSON.stringify(target)})`);

    try {
        await handle.asElement().setInputFiles(files, { timeout: 5000 });

        return await handle.evaluate((field) =>
            Array.from(field.files, (file) => file.name).join(", "),
        );
    } finally {
        await handle.dispose();
    }
}

async function stage(download, item, folder, cancel) {
    const path = join(folder, item.guid);

    try {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const stream = await download.createReadStream();
        const meter = new Transform({
            transform(chunk, _encoding, done) {
                item.received += chunk.length;
                done(
                    item.received > MAX_DOWNLOAD_BYTES
                        ? new Error("Download exceeds 100 MB")
                        : null,
                    chunk,
                );
            },
        });

        await pipeline(stream, meter, createWriteStream(path, { mode: 0o600, flags: "wx" }), {
            signal: cancel.signal,
        });
        item.state = "completed";
        item.total = item.received;
    } catch {
        item.state = "canceled";
        await rm(path, { force: true }).catch(() => {});
    } finally {
        // The browser's original is a separate temp file (the 100 MB cap is on Nadi staging).
        await download.delete().catch(() => {});
    }
}

export function captureDownloads(page, chat) {
    page.on("download", (download) => {
        const sequence = ++chat.downloadSeq;
        const item = {
            seq: sequence,
            guid: randomUUID(),
            name: download.suggestedFilename(),
            state: "inProgress",
            received: 0,
            total: 0,
        };
        const cancel = new AbortController();

        const abort = () => {
            cancel.abort();
            void download.cancel().catch(() => {});
        };

        chat.downloads.set(item.guid, { item, abort });

        if (chat.downloads.size > MAX_DOWNLOADS * 2) {
            const [guid, old] = chat.downloads.entries().next().value;

            old.abort();
            chat.downloads.delete(guid);
            void rm(join(chat.folder, guid), { force: true }).catch(() => {});
        }

        void stage(download, item, chat.folder, cancel);
    });
}

export function manualDownloads(folder) {
    return { folder, pending: new Set(), failed: 0, canceled: 0, closing: false };
}

async function placeManual(download, manual, save) {
    const item = { guid: randomUUID(), name: download.suggestedFilename(), received: 0 };

    await stage(download, item, manual.folder, new AbortController());

    if (item.state !== "completed") {
        manual.canceled++;

        return;
    }

    // If placement fails, keep the complete file under its staging ID on the home volume.
    await save(manual, item).catch(() => {
        manual.failed++;
    });
}

export function captureManualDownloads(page, manual, save) {
    page.on("download", (download) => {
        if (manual.closing || manual.pending.size + manual.failed >= MAX_DOWNLOADS * 2) {
            manual.canceled++;
            void download.cancel().catch(() => {});

            return;
        }

        const work = placeManual(download, manual, save)
            .catch(() => {
                manual.canceled++;
            })
            .finally(() => manual.pending.delete(work));

        manual.pending.add(work);
    });
}

export async function prepareManualClose(manual) {
    const deadline = AbortSignal.timeout(4000);

    while (manual.pending.size > 0) {
        const done = await Promise.race([
            Promise.all(manual.pending).then(() => true),
            sleep(4500, false, { signal: deadline, ref: false }).catch(() => false),
        ]);

        if (!done) {
            return false;
        }
    }

    // Refuse later downloads while the relay closes the browser tab group.
    manual.closing = true;

    return true;
}

export async function discardDownloads(chat) {
    for (const { abort } of chat.downloads.values()) {
        abort();
    }

    await rm(chat.folder, { recursive: true, force: true });
}
