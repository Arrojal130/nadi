import { posix } from "node:path";

/** The most files one call saves, and the largest one: as for uploads. */
export const MAX_DOWNLOADS = 10;
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

/**
 * A site's name for a file as one short, plain path segment: it is untrusted text the bot reads and puts in its shell,
 * so shell characters such as `$`, backticks, quotes and `;` become `_` too.
 */
export function downloadName(name: string, windows = false): string {
    const portable = windows ? name.replace(/[:?*]/g, "_") : name;
    const text = [...portable.normalize("NFC")]
        .map((char) =>
            /[/\\$`;|&<>!"']/.test(char) ? "_" : /[\p{C}\p{Z}]/u.test(char) ? " " : char,
        )
        .join("");
    const plain = text
        .split(/\s+/)
        .filter(Boolean)
        .join(" ")
        .replace(/^[. ]+|[. ]+$/g, "");
    let ext = posix.extname(plain);
    let stem = plain.slice(0, plain.length - ext.length);

    if (ext.length > 12 || ext.includes(" ")) {
        stem += ext;
        ext = "";
    }

    while (stem !== "" && (stem.length + ext.length > 80 || Buffer.byteLength(stem + ext) > 200)) {
        stem = [...stem].slice(0, -1).join("");
    }

    stem = stem.replace(/[. ]+$/, "");

    const trimmed = stem === "" ? `download${ext}` : stem + ext;

    return windows && /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(trimmed)
        ? `_${trimmed}`
        : trimmed;
}
