/** The web app's own files and the modules it imports, its content security policy, and image files it shows. */
import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    createReadStream,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    statSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { extname, join, normalize, posix, sep } from "node:path";
import { APP_ROOT } from "../runtime/paths.ts";
import { HttpError } from "../runtime/errors.ts";
import {
    accepted,
    compressFile,
    compressible,
    type Encoding,
    MIN_COMPRESS_BYTES,
} from "./compress.ts";
import { send } from "./io.ts";

export const WEB = join(APP_ROOT, "web");
const WEB_BUILD_EXTENSIONS = new Set([".js", ".css", ".html"]);

/** Fast, deterministic digest of `web/` asset metadata at server startup (for update-available detection). */
export function computeWebBuild(root = WEB): string {
    const hash = createHash("sha256");

    const visit = (dir: string, prefix: string) => {
        let entries;

        try {
            entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
                a.name.localeCompare(b.name),
            );
        } catch {
            return;
        }

        for (const entry of entries) {
            const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
            const full = join(dir, entry.name);

            if (entry.isDirectory()) {
                visit(full, rel);
            } else if (
                entry.isFile() &&
                WEB_BUILD_EXTENSIONS.has(extname(entry.name).toLowerCase())
            ) {
                try {
                    const stats = statSync(full);

                    hash.update(`${rel}:${stats.size}:${Math.trunc(stats.mtimeMs)}\n`);
                } catch {
                    // Ignore a file that disappeared mid-walk.
                }
            }
        }
    };

    visit(root, "");

    return hash.digest("hex").slice(0, 16);
}

const MODULES = join(APP_ROOT, "node_modules");

export const VENDOR: Record<string, string> = {
    "preact.mjs": join(MODULES, "preact", "dist", "preact.mjs"),
    "preact-hooks.mjs": join(MODULES, "preact", "hooks", "dist", "hooks.mjs"),
    "htm.mjs": join(MODULES, "htm", "dist", "htm.module.js"),
    "marked.mjs": join(MODULES, "marked", "lib", "marked.esm.js"),
    "purify.mjs": join(MODULES, "dompurify", "dist", "purify.es.mjs"),
    // the terminal on the shared computer.
    "xterm.mjs": join(MODULES, "@xterm", "xterm", "lib", "xterm.mjs"),
    "xterm.css": join(MODULES, "@xterm", "xterm", "css", "xterm.css"),
    "addon-fit.mjs": join(MODULES, "@xterm", "addon-fit", "lib", "addon-fit.mjs"),
    // Loaded on demand by the diagrams extension (`extensions/diagrams/`), not by the app.
    "pele.mjs": join(MODULES, "pele", "dist", "pele.js"),
    "katex.mjs": join(MODULES, "katex", "dist", "katex.mjs"),
    "katex.css": join(MODULES, "katex", "dist", "katex.min.css"),
};

/** KaTeX's fonts: its stylesheet names them as `fonts/KaTeX_*.woff2`, which resolves to `/vendor/fonts/`. */
const KATEX_FONT = /^KaTeX_[A-Za-z0-9-]+\.woff2$/;

export const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
};

/** File types the image route shows; the bytes must match too (see `sniffImage`). */
const IMAGE_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".avif",
    ".bmp",
    ".ico",
    ".svg",
]);
const MAX_IMAGE_FILE = 25 * 1024 * 1024;
/** Opened on its own, an SVG could run script: give it an opaque origin and nothing to load. */
const IMAGE_CSP =
    "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

/** The image type of a file's first bytes, or undefined when it is not an image this app shows. */
export function sniffImage(head: Buffer): string | undefined {
    const ascii = (start: number, text: string) =>
        head.subarray(start, start + text.length).toString("latin1") === text;

    if (head[0] === 0x89 && ascii(1, "PNG\r\n\x1a\n")) {
        return "image/png";
    }

    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        return "image/jpeg";
    }

    if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) {
        return "image/gif";
    }

    if (ascii(0, "RIFF") && ascii(8, "WEBP")) {
        return "image/webp";
    }

    if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) {
        return "image/avif";
    }

    if (ascii(0, "BM")) {
        return "image/bmp";
    }

    if (head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0) {
        return "image/x-icon";
    }

    const text = head
        .toString("utf8")
        .replace(/^\uFEFF/, "")
        .trimStart();

    if (text.startsWith("<") && /<svg[\s>]/i.test(text)) {
        return "image/svg+xml";
    }

    return undefined;
}

/**
 * The app page's policy. Replies show markdown that Pi wrote, and what Pi writes can be steered by any file or page it
 * reads: nothing on the page may load from, send to, or post to another site. The inline import map is allowed by hash.
 */
function appPolicy(html: string): string {
    // Browsers hash script text after turning CRLF and CR into LF, as their HTML parser does.
    const hashes = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
        (match) =>
            `'sha256-${createHash("sha256").update(match[1]!.replace(/\r\n?/g, "\n")).digest("base64")}'`,
    );

    return [
        "default-src 'self'",
        ["script-src 'self'", ...hashes].join(" "),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "connect-src 'self'",
        "frame-src 'self'",
        "worker-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'self'",
    ].join("; ");
}

/** A file as last read: its bytes, a hash of them, and the same compressed once each way a browser asked for. */
interface ReadFile {
    /** The file's identity, size, and time of change when read: any edit changes it. */
    stamp: string;
    body: Buffer;
    hash: string;
    encoded: Map<Encoding, Promise<Buffer>>;
    /** Module specifiers parsed on demand by the boot graph walker. */
    imports?: string[];
    lazyImports?: string[];
}

/** The web app's files and the vendored modules served so far, each as last read. */
const readFiles = new Map<string, ReadFile>();

/** A file as it is now: as last read when its size and times are the same, else read again. Throws when it is not there. */
function readNow(file: string): ReadFile {
    const stats = statSync(file, { bigint: true });
    const stamp = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
    const known = readFiles.get(file);

    if (known?.stamp === stamp) {
        return known;
    }

    const body = readFileSync(file);
    // A file changed this moment may change again within the file system's clock tick, with the same size and times: it
    // is read again for each request until it has been still for a while.
    const settled = Date.now() - Number(stats.mtimeNs / 1_000_000n) > 2000;
    const read: ReadFile = {
        stamp,
        body,
        hash: createHash("sha256").update(body).digest("hex").slice(0, 24),
        encoded: new Map(),
    };

    if (settled) {
        readFiles.set(file, read);
    } else {
        readFiles.delete(file);
    }

    return read;
}

const ENTRY = "/app.js";
const STYLE = "/style.css";

/** Where a canonical public module address is on disk. Only these safe paths go into preload attributes. */
function moduleFile(address: string, webRoot: string): string | undefined {
    if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:js|mjs)$/.test(address)) {
        return undefined;
    }

    const [, root = "", name] = address.split("/");

    if (root === "vendor") {
        return name && address === "/vendor/" + name ? VENDOR[name] : undefined;
    }

    if (DYNAMIC_ROOTS.has(root) || root === "s" || !versionedWeb(address)) {
        return undefined;
    }

    return join(webRoot, address);
}

/** What a module imports: declarations (including re-exports) and the literal dynamic imports used by the app. */
const STATIC_IMPORT =
    /(?:^|\n)\s*(?:import|export)\b[^"'\x60;()]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

function moduleAddress(address: string, specifier: string, bare: Record<string, string>) {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
        return posix.join(posix.dirname(address), specifier);
    }

    if (specifier.startsWith("/") && !specifier.startsWith("//")) {
        return posix.normalize(specifier);
    }

    return Object.hasOwn(bare, specifier) ? bare[specifier] : undefined;
}

function versionedUrl(address: string, file: ReadFile): string {
    return address + "?v=" + file.hash;
}

/** Walk unversioned paths on every navigation. Only the entry's static closure goes in the preload list. */
function bootModules(bare: Record<string, string>, webRoot: string) {
    const versions = new Map<string, string>();
    const seen = new Set<string>();
    // Extension clients may import these public modules too, without walking private /x/ routes.
    const lazy = new Set(
        Object.keys(VENDOR)
            .filter((name) => name.endsWith(".mjs"))
            .map((name) => "/vendor/" + name),
    );

    const visit = (address: string) => {
        if (seen.has(address)) {
            return;
        }

        seen.add(address);
        const file = moduleFile(address, webRoot);

        if (file === undefined) {
            return;
        }

        let read: ReadFile;

        try {
            read = readNow(file);
        } catch {
            // A missing file fails only the browser imports that need it.
            return;
        }

        versions.set(address, versionedUrl(address, read));

        if (read.imports === undefined) {
            const source = read.body.toString("utf8");

            read.imports = [...source.matchAll(STATIC_IMPORT)].map(
                (match) => match[1] ?? match[2]!,
            );
            read.lazyImports = [...source.matchAll(DYNAMIC_IMPORT)].map((match) => match[1]!);
        }

        for (const specifier of read.imports) {
            const target = moduleAddress(address, specifier, bare);

            if (target !== undefined) {
                visit(target);
            }
        }

        for (const specifier of read.lazyImports ?? []) {
            const target = moduleAddress(address, specifier, bare);

            if (target !== undefined) {
                lazy.add(target);
            }
        }
    };

    visit(ENTRY);
    // Preload the default robot face renderer closure as a hint (dynamic import fallback to SVG stays intact).
    visit("/faces/robot/renderer.js");
    const preloads = [...versions.values()];

    for (const address of lazy) {
        visit(address);
    }

    return { versions, preloads };
}

function versionApp(html: string, webRoot: string): string {
    const tag = /<script type="importmap">([\s\S]*?)<\/script>/;
    const map = tag.exec(html);

    if (map === null) {
        return html;
    }

    const bare = JSON.parse(map[1]!).imports as Record<string, string>;
    const { versions, preloads } = bootModules(bare, webRoot);
    const entry = versions.get(ENTRY);

    if (entry === undefined) {
        return html;
    }

    const stylesheet = versionedUrl(STYLE, readNow(join(webRoot, STYLE)));
    // Bare specifiers point straight to the versioned URL: import-map matches do not chain.
    const aliases = Object.entries(bare).map(([name, address]) => [
        name,
        versions.get(address) ?? address,
    ]);
    const imports = Object.fromEntries([...versions, ...aliases]);
    const json = JSON.stringify({ imports }).replaceAll("<", "\\u003c");
    const links = preloads.map((url) => '<link rel="modulepreload" href="' + url + '" />').join("");

    return html
        .replace(tag, () => '<script type="importmap">' + json + "</script>")
        .replace('src="/app.js"', 'src="' + entry + '"')
        .replaceAll('"/style.css"', '"' + stylesheet + '"')
        .replace("</head>", () => links + "</head>");
}

/** The app page, with its content security policy, and the modules it loads listed for the browser to fetch at once. */
export function serveApp(response: ServerResponse, webRoot = WEB): void {
    let body: string;

    try {
        body = readFileSync(join(webRoot, "index.html"), "utf8");
    } catch {
        send(response, 404, "Not found");

        return;
    }

    try {
        body = versionApp(body, webRoot);
    } catch {
        // Keep the original HTML and hash its original inline scripts together.
    }

    send(response, 200, body, "text/html; charset=utf-8", {
        "cache-control": "no-cache",
        "content-security-policy": appPolicy(body),
    });
}

function versionedWeb(path: string): boolean {
    return path === STYLE || (path !== "/sw.js" && path.endsWith(".js"));
}

function fileCacheControl(request: IncomingMessage, hash: string, versioned: boolean): string {
    if (versioned) {
        const versions = new URL(request.url ?? "/", "http://nadi.local").searchParams.getAll("v");

        if (versions.length === 1 && versions[0] === hash) {
            return "public, max-age=31536000, immutable";
        }
    }

    return "no-cache";
}

/** A public file. Only a URL naming the current bytes is immutable; other requests revalidate by ETag. */
export async function serveFile(
    request: IncomingMessage,
    response: ServerResponse,
    file: string,
    { type: fallbackType, versioned = false }: { type?: string; versioned?: boolean } = {},
): Promise<void> {
    let read: ReadFile;

    try {
        read = readNow(file);
    } catch {
        send(response, 404, "Not found");

        return;
    }

    const type = fallbackType ?? TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const encoding =
        compressible(type) && read.body.length >= MIN_COMPRESS_BYTES
            ? accepted(request)
            : undefined;
    const headers: Record<string, string> = {
        "content-type": type,
        "cache-control": fileCacheControl(request, read.hash, versioned),
        etag: `"${read.hash}${encoding === undefined ? "" : `-${encoding}`}"`,
        ...(compressible(type) ? { vary: "accept-encoding" } : {}),
    };

    // Any encoding of the same bytes will do: the browser keeps them decoded.
    const tags = String(request.headers["if-none-match"] ?? "")
        .split(",")
        .map((tag) =>
            tag
                .trim()
                .replace(/^W\//, "")
                .replace(/-(br|gzip)"$/, '"'),
        );

    if (tags.includes(`"${read.hash}"`)) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    let body = read.body;

    if (encoding !== undefined) {
        let encoded = read.encoded.get(encoding);

        if (encoded === undefined) {
            encoded = compressFile(read.body, encoding);
            read.encoded.set(encoding, encoded);
        }

        try {
            body = await encoded;
            headers["content-encoding"] = encoding;
        } catch {
            // Sent as it is, then; the next request tries again.
            read.encoded.delete(encoding);
            headers.etag = `"${read.hash}"`;
        }
    }

    response.writeHead(200, { ...headers, "content-length": String(body.length) });
    response.end(body);
}

/**
 * an image from a session's folder elsewhere (the shared computer): answered from its etag when the browser has
 * it, else read, checked, and sent as `serveImage` sends a file of this machine.
 */
export async function serveRemoteImage(
    request: IncomingMessage,
    response: ServerResponse,
    image: { file: string; etag: string; read: () => Promise<Uint8Array> },
): Promise<void> {
    if (!IMAGE_EXTENSIONS.has(extname(image.file).toLowerCase())) {
        throw new HttpError(415, "Only image files can be shown");
    }

    const headers = {
        etag: image.etag,
        "cache-control": "private, no-cache",
        "content-security-policy": IMAGE_CSP,
    };

    if (request.headers["if-none-match"] === image.etag) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    const bytes = await image.read().catch(() => {
        throw new HttpError(404, "Image not found");
    });
    const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = sniffImage(body.subarray(0, 1024));

    if (type === undefined) {
        throw new HttpError(415, "That file is not an image");
    }

    if (body.length > MAX_IMAGE_FILE) {
        throw new HttpError(413, "Image too large to show");
    }

    response.writeHead(200, {
        ...headers,
        "content-type": type,
        "content-length": String(body.length),
    });
    response.end(body);
}

/** An image file from this machine, for `![alt](path)` in replies and for uploaded attachments. */
export function serveImage(request: IncomingMessage, response: ServerResponse, file: string): void {
    if (!IMAGE_EXTENSIONS.has(extname(file).toLowerCase())) {
        throw new HttpError(415, "Only image files can be shown");
    }

    let size: number;
    let mtime: number;
    let type: string | undefined;

    try {
        const stats = statSync(file);

        if (!stats.isFile()) {
            throw new Error("not a file");
        }

        size = stats.size;
        mtime = stats.mtimeMs;
        const head = Buffer.alloc(1024);
        const fd = openSync(file, "r");

        try {
            type = sniffImage(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
        } finally {
            closeSync(fd);
        }
    } catch {
        throw new HttpError(404, "Image not found");
    }

    if (type === undefined) {
        throw new HttpError(415, "That file is not an image");
    }

    if (size > MAX_IMAGE_FILE) {
        throw new HttpError(413, "Image too large to show");
    }

    const etag = `"${size.toString(36)}-${Math.floor(mtime).toString(36)}"`;
    const headers = {
        etag,
        "cache-control": "private, no-cache",
        "content-security-policy": IMAGE_CSP,
    };

    if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    response.writeHead(200, {
        ...headers,
        "content-type": type,
        "content-length": String(size),
    });
    createReadStream(file)
        .on("error", () => response.destroy())
        .pipe(response);
}

/** The video type of a file the file route plays (`serveVideo`), by its name. */
export const videoType = (file: string): string | undefined => {
    const type = TYPES[extname(file).toLowerCase()];

    return type?.startsWith("video/") ? type : undefined;
};

/** Check the container header on the same descriptor that will stream its bytes. */
async function videoInfo(handle: FileHandle, type: string) {
    const stats = await handle.stat();

    if (!stats.isFile()) {
        throw new HttpError(404, "Video not found");
    }

    const head = Buffer.alloc(8);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const valid =
        type === "video/webm"
            ? bytesRead >= 4 && head.readUInt32BE(0) === 0x1a45dfa3
            : bytesRead === head.length && head.toString("latin1", 4) === "ftyp";

    if (!valid) {
        throw new HttpError(415, "That file is not a video");
    }

    return stats;
}

/**
 * The bytes a `Range` header asks for, `[start, end]` inclusive; `undefined` for the whole file (no header, or one this
 * server does not split, such as several ranges); `null` when it asks only for bytes past the end.
 */
export function byteRange(
    header: string | undefined,
    size: number,
): [number, number] | null | undefined {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");

    if (match === null || (match[1] === "" && match[2] === "")) {
        return undefined;
    }

    if (match[1] === "") {
        const suffix = Number(match[2]);

        return suffix === 0 || size === 0 ? null : [Math.max(0, size - suffix), size - 1];
    }

    const start = Number(match[1]);
    const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);

    if (start > end) {
        return start >= size ? null : undefined;
    }

    return [start, end];
}

/**
 * A video file from this machine, for attachments and `![clip](path)` in replies. Sent in the parts the player asks
 * for: it loads the start to show a still, then only what is played or sought to.
 */
export async function serveVideo(
    request: IncomingMessage,
    response: ServerResponse,
    file: string,
): Promise<void> {
    const type = videoType(file);

    if (type === undefined) {
        throw new HttpError(415, "Only video files can be played");
    }

    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
        throw new HttpError(404, "Video not found");
    });

    try {
        const { size, mtimeMs } = await videoInfo(handle, type);
        const etag = `"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;
        const headers = {
            etag,
            "accept-ranges": "bytes",
            "cache-control": "private, no-cache",
            "content-security-policy": "sandbox; default-src 'none'",
            "x-content-type-options": "nosniff",
        };
        // If-Range prevents splicing bytes from an older copy into a new one.
        const ifRange = request.headers["if-range"];
        const range =
            ifRange === undefined || ifRange === etag
                ? byteRange(request.headers.range, size)
                : undefined;

        if (range === undefined && request.headers["if-none-match"] === etag) {
            response.writeHead(304, headers);
            response.end();

            return;
        }

        if (range === null) {
            response.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
            response.end();

            return;
        }

        const [start, end] = range ?? [0, size - 1];

        response.writeHead(range === undefined ? 200 : 206, {
            ...headers,
            "content-type": type,
            "content-length": String(end - start + 1),
            ...(range === undefined ? {} : { "content-range": `bytes ${start}-${end}/${size}` }),
        });

        // The player drops its request on seek; pipeline then destroys the stream.
        await pipeline(handle.createReadStream({ start, end, autoClose: false }), response).catch(
            () => response.destroy(),
        );
    } finally {
        await handle.close();
    }
}

/** The first part of every path that is not the app's own files: those the app answers once it is open. */
export const DYNAMIC_ROOTS: ReadonlySet<string> = new Set([
    "api",
    "hook",
    "a",
    "x",
    "themes",
    "login",
    "join",
    "share",
]);

/**
 * The app's own files at a path (its parts): index.html for app routes, a module of `vendor/`, or a file of web/.
 * False when the path is none of them (one that climbs out of web/). They need no sign-in and nothing of the app, so
 * the server also answers them while the app is still opening (`main.ts`).
 */
export function serveStatic(
    request: IncomingMessage,
    response: ServerResponse,
    parts: readonly string[],
    webRoot = WEB,
): boolean {
    if (parts[0] === "vendor" && parts[1] !== undefined && VENDOR[parts[1]] !== undefined) {
        void serveFile(request, response, VENDOR[parts[1]]!, {
            type: TYPES[extname(parts[1])] ?? "text/javascript; charset=utf-8",
            versioned: true,
        }).catch(() => response.destroy());

        return true;
    }

    // Only the names the stylesheet asks for: nothing else under the package is reachable.
    if (
        parts[0] === "vendor" &&
        parts[1] === "fonts" &&
        parts.length === 3 &&
        KATEX_FONT.test(parts[2]!)
    ) {
        void serveFile(request, response, join(MODULES, "katex", "dist", "fonts", parts[2]!), {
            type: "font/woff2",
        }).catch(() => response.destroy());

        return true;
    }

    if (parts.length === 0 || parts[0] === "s") {
        serveApp(response, webRoot);

        return true;
    }

    const file = normalize(join(webRoot, ...parts));

    if (!file.startsWith(webRoot + sep)) {
        return false;
    }

    if (file === join(webRoot, "index.html")) {
        serveApp(response, webRoot);
    } else {
        const address = file.slice(webRoot.length).replaceAll(sep, "/");

        void serveFile(request, response, file, { versioned: versionedWeb(address) }).catch(() =>
            response.destroy(),
        );
    }

    return true;
}
