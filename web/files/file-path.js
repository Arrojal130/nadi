// Work with paths as the source returned them, not with the browser's platform or the receiver's cwd.
const separator = (path) => (/^(?:[a-z]:\\|\\\\)/i.test(path) ? "\\" : "/");
const withoutTrailingSeparator = (path) =>
    path.endsWith(separator(path)) ? path.slice(0, -1) : path;

/** Directory without a trailing separator, except for roots such as `/` and `C:\\`. */
export function fileParent(path) {
    const at = withoutTrailingSeparator(path).lastIndexOf(separator(path));

    if (at < 0) {
        return "";
    }

    const parent = path.slice(0, at);

    return at === 0 || /^[a-z]:$/i.test(parent) ? path.slice(0, at + 1) : parent;
}

export function fileName(path) {
    const stripped = withoutTrailingSeparator(path);

    return stripped.slice(stripped.lastIndexOf(separator(path)) + 1) || path;
}

export function joinFilePath(folder, ...names) {
    return [withoutTrailingSeparator(folder), ...names].join(separator(folder));
}

export function fileInside(path, root) {
    const prefix = joinFilePath(root, "");

    return path !== prefix && path.startsWith(prefix);
}

export function fileAncestors(path, root, self) {
    if (!fileInside(path, root)) {
        return [];
    }

    const parts = path.slice(joinFilePath(root, "").length).split(separator(root));

    if (!self) {
        parts.pop();
    }

    const ancestors = [];
    let folder = root;

    for (const part of parts) {
        folder = joinFilePath(folder, part);
        ancestors.push(folder);
    }

    return ancestors;
}
