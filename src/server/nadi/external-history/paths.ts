import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, posix, relative, sep, win32 } from "node:path";
import { HttpError } from "../../runtime/errors.ts";
import { hostRealpath } from "../../runtime/paths.ts";

export function within(root: string, path: string) {
    const part = relative(root, path);

    return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

/** Reject forbidden names before normalization and before any filesystem access. */
export function exactPath(path: unknown) {
    const windows = process.platform === "win32";
    const paths = windows ? win32 : posix;

    // Windows accepts drive-qualified local paths only: no drive-relative, device or network paths.
    if (typeof path !== "string" || path.length > 1024 || !absoluteHistoryPath(path, windows)) {
        throw new HttpError(400, "External history requires an absolute file or root path.");
    }

    const tail = windows ? path.slice(3) : path;
    const parts = tail.toLowerCase().split(windows ? /[/\\]/ : sep);

    if (parts.some((part) => excludedPart(part, windows))) {
        throw new HttpError(400, "That path is excluded from external history.");
    }

    return paths.resolve(path);
}

function absoluteHistoryPath(path: string, windows: boolean) {
    return windows
        ? /^[a-z]:[/\\]/i.test(path) && !path.includes("\0")
        : isAbsolute(path) && !/[\0\\]/.test(path);
}

function excludedPart(part: string, windows: boolean) {
    return (
        part === ".." ||
        part === "auth.json" ||
        /^\.env(?:\.|$)/.test(part) ||
        (windows && part !== "." && /[:<>"|?*\p{Cc}]|[ .]$/u.test(part))
    );
}

export function outsideData(path: string, data: string, directory: boolean) {
    if (within(data, path) || (directory && within(path, data))) {
        throw new HttpError(400, "Nadi data is excluded from external history.");
    }
}

export function canonical(path: string, data: string, directory: boolean) {
    exactPath(path);
    outsideData(path, data, directory);

    if (realpathSync(path) !== path) {
        throw new HttpError(400, "External history paths must not traverse symlinks.");
    }

    const nativePath = process.platform === "win32" ? hostRealpath(path) : path;

    // The JS resolver detects links; the native resolver supplies on-disk casing for stored paths and async reads.
    // Reject other aliases, such as short names, and recheck all exclusions on the actual spelling.
    if (process.platform === "win32") {
        if (win32.relative(path, nativePath) !== "") {
            throw new HttpError(
                400,
                "External history requires the full local path, not a path alias.",
            );
        }

        exactPath(nativePath);
        outsideData(nativePath, data, directory);
    }

    const stat = lstatSync(path);

    if (directory ? !stat.isDirectory() : !stat.isFile()) {
        throw new HttpError(400, "External history expects a regular file or directory.");
    }

    return { path: nativePath, stat };
}
