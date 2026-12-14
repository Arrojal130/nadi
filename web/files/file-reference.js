/** A same-app file link names the session that resolves it. It conveys no access. */
export function parseFileReference(href) {
    const match = /^\/s\/(\d+)\?file=([^&#\s]+)(?:&line=(\d+))?$/.exec(href);

    if (!match || match[0] !== href) {
        return null;
    }

    const sourceSessionId = Number(match[1]);
    const line = match[3] === undefined ? undefined : Number(match[3]);

    if (
        !Number.isSafeInteger(sourceSessionId) ||
        sourceSessionId < 1 ||
        (line !== undefined && (!Number.isSafeInteger(line) || line < 1))
    ) {
        return null;
    }

    try {
        const path = decodeURIComponent(match[2]);

        if (path.trim() !== "" && !path.includes("\0")) {
            return { sourceSessionId, path, ...(line === undefined ? {} : { line }) };
        }
    } catch {
        // Bad percent encoding isn't a path. Never try it in the receiving chat.
    }

    return null;
}
