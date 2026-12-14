/**
 * The two text edits Organize skills makes, both decided before anything is written:
 *
 * - `rewriteLinks`: relative Markdown links whose file or target moves. Only inline links and reference definitions
 *   that `marked` parses count; code spans, code blocks and HTML are never changed; only the path part of a
 *   destination changes, so fragments, titles and angle brackets stay. Any other affected form is a warning. The
 *   result is parsed again and dropped (with a warning) unless only the expected destinations changed.
 * - `markRouter`: adds `metadata.role: router` to a skill's front matter, and checks by parsing that nothing else in it
 *   changed; otherwise it is a skip.
 */
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { marked, type Token, type Tokens } from "marked";

export type LinkPlace = {
    /** The Markdown file, before and after the moves, relative to the root. */
    file: string;
    newFile: string;
    /** Where a path (relative to the root; `../…` is outside it) is after the moves. */
    project: (path: string) => string;
    /** Whether a path (relative to the root) exists now. */
    exists: (path: string) => boolean;
    /** Whether a path (relative to the root) is a folder the moves leave empty, which Apply removes. */
    gone: (path: string) => boolean;
};

type Found = { token: Tokens.Link | Tokens.Def; start: number };

const CODE = new Set(["code", "codespan", "html"]);
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i;

/** The front matter's length (with its closing line), or 0 when the file has none. */
function frontmatterLength(text: string): number {
    if (!text.startsWith("---\n")) {
        return 0;
    }

    const close = /\n---[ \t]*(?:\n|$)/.exec(text.slice(3));

    return close === null ? 0 : 3 + close.index + close[0].length;
}

function childrenOf(token: Token): Token[] {
    if (token.type === "table") {
        const table = token as Tokens.Table;

        return [...table.header, ...table.rows.flat()].flatMap((cell) => cell.tokens);
    }

    const { tokens, items } = token as { tokens?: Token[]; items?: Token[] };

    return tokens ?? items ?? [];
}

/**
 * Links and definitions with where their text starts in `source` (-1 when it is not there verbatim, as in a list
 * item's continuation lines). A cursor moves past every token found, code included, so a link is never looked for
 * inside code before it.
 */
function findLinks(tokens: Token[], source: string, cursor: number, found: Found[]): number {
    let at = cursor;

    for (const token of tokens) {
        const start = token.raw === "" ? -1 : source.indexOf(token.raw, at);

        if (token.type === "link" || token.type === "def") {
            found.push({ token: token as Tokens.Link | Tokens.Def, start });
        } else if (!CODE.has(token.type)) {
            const inner = findLinks(childrenOf(token), source, start < 0 ? at : start, found);

            at = Math.max(at, inner);
        }

        if (start >= 0) {
            at = Math.max(at, start + token.raw.length);
        }
    }

    return at;
}

/** The destination inside `raw` after `from`: its span, without angle brackets, when the rest is a title or nothing. */
function destination(raw: string, from: number, end: number): [number, number] | undefined {
    let start = from;

    while (start < end && /\s/.test(raw[start]!)) {
        start += 1;
    }

    let stop = start;

    if (raw[start] === "<") {
        stop = raw.indexOf(">", start);

        if (stop < 0 || stop > end) {
            return undefined;
        }

        start += 1;
    } else {
        let depth = 0;

        while (stop < end && !/\s/.test(raw[stop]!)) {
            depth += raw[stop] === "(" ? 1 : raw[stop] === ")" ? -1 : 0;

            if (depth < 0) {
                break;
            }

            stop += 1;
        }
    }

    const rest = raw.slice(raw[stop] === ">" ? stop + 1 : stop, end).trim();
    const title = rest === "" || /^(?:"[^]*"|'[^]*'|\([^]*\))$/.test(rest);

    return title && stop > start ? [start, stop] : undefined;
}

function destinationSpan(found: Found): [number, number] | undefined {
    const { raw } = found.token;

    if (found.token.type === "def") {
        const colon = raw.indexOf("]:");

        return colon < 0 ? undefined : destination(raw, colon + 2, raw.trimEnd().length);
    }

    if (!raw.startsWith("[") || !raw.endsWith(")")) {
        return undefined;
    }

    for (let open = raw.indexOf("]("); open >= 0; open = raw.indexOf("](", open + 1)) {
        const span = destination(raw, open + 2, raw.length - 1);

        if (span !== undefined) {
            return span;
        }
    }

    return undefined;
}

type Rewrite = { start: number; end: number; text: string; href: string };

type Moved = { path: string; target: string; newTarget: string };

/** For a relative link whose file or target moves: its path part, and the target before and after. */
function linkTarget(href: string, place: LinkPlace): Moved | undefined {
    const path = href.split(/[#?]/, 1)[0]!;

    if (path === "" || EXTERNAL.test(href) || href.startsWith("//")) {
        return undefined;
    }

    const target = posix.normalize(posix.join(posix.dirname(place.file), path)).replace(/\/$/, "");

    return { path, target, newTarget: place.project(target) };
}

/** For a relative link whose file or target moves: its path part, and the target before and after. */
function movedLink(href: string, place: LinkPlace): Moved | undefined {
    const link = linkTarget(href, place);

    return link === undefined || (place.newFile === place.file && link.newTarget === link.target)
        ? undefined
        : link;
}

/** The new relative path from the file's new folder, keeping a leading `./` and a trailing `/`. */
function newPath(path: string, place: LinkPlace, newTarget: string): string {
    let next = posix.relative(posix.dirname(place.newFile), newTarget) || ".";

    if (path.startsWith("./") && !next.startsWith("../")) {
        next = `./${next}`;
    }

    if (path.endsWith("/") && !next.endsWith("/")) {
        next = `${next}/`;
    }

    return next;
}

/** Where the link's path part starts in its text, when the destination starts with it verbatim. */
function pathStart(found: Found, path: string): { at: number; angled: boolean } | undefined {
    const span = found.start < 0 ? undefined : destinationSpan(found);

    if (span === undefined || !found.token.raw.slice(span[0], span[1]).startsWith(path)) {
        return undefined;
    }

    return { at: span[0], angled: found.token.raw[span[0] - 1] === "<" };
}

/** The new destination for one link, undefined when it stays, or a warning. */
function relink(found: Found, place: LinkPlace): Rewrite | string | undefined {
    const { href, raw } = found.token;
    const link = linkTarget(href, place);

    // `[text][label]`: its definition is the link that changes.
    if (link === undefined || (found.token.type === "link" && !raw.endsWith(")"))) {
        return undefined;
    }

    if (place.gone(link.newTarget)) {
        return `${place.file}: link to ${href} leads to a folder Apply removes; not changed.`;
    }

    const { path, target, newTarget } = link;

    if (place.newFile === place.file && newTarget === target) {
        return undefined;
    }

    const where = `${place.file}: link to ${href}`;
    const start = pathStart(found, path);
    const next = newPath(path, place, newTarget);

    if (!place.exists(target)) {
        return `${where} does not resolve; not changed.`;
    }

    if (start === undefined) {
        return `${where} is a form Organize does not rewrite; check it by hand.`;
    }

    // A folder name with a URL delimiter would end the path early: listed, never written.
    if (/[#?%]/.test(next)) {
        return `${where} would need URL escapes; not changed.`;
    }

    if (!start.angled && /[\s<>()]/.test(next)) {
        return `${where} would need angle brackets; not changed.`;
    }

    if (next === path) {
        return undefined;
    }

    const at = found.start + start.at;

    return { start: at, end: at + path.length, text: next, href: next + href.slice(path.length) };
}

/** Relative `href`s in HTML whose file or target moves: never changed, only listed. */
function htmlWarnings(tokens: Token[], place: LinkPlace): string[] {
    const warnings: string[] = [];

    marked.walkTokens(tokens, (token) => {
        if (token.type !== "html") {
            return;
        }

        for (const [, href] of token.raw.matchAll(/href\s*=\s*["']([^"']+)["']/g)) {
            if (movedLink(href!, place) !== undefined) {
                warnings.push(
                    `${place.file}: HTML link to ${href} is not rewritten; check it by hand.`,
                );
            }
        }
    });

    return warnings;
}

function parsed(tokens: Token[]): { hrefs: string[]; code: string[] } {
    const hrefs: string[] = [];
    const code: string[] = [];

    marked.walkTokens(tokens, (token) => {
        if (token.type === "link" || token.type === "def") {
            hrefs.push((token as Tokens.Link).href);
        } else if (CODE.has(token.type)) {
            code.push(token.raw);
        }
    });

    return { hrefs, code };
}

/** `text` with its affected links rewritten for the moves, and what could not be. */
export function rewriteLinks(
    text: string,
    place: LinkPlace,
): { text: string; warnings: string[]; spans: [number, number][] } {
    const offset = frontmatterLength(text);
    const body = text.slice(offset);
    const found: Found[] = [];
    const tokens = marked.lexer(body);

    findLinks(tokens, body, 0, found);

    const warnings = htmlWarnings(tokens, place);
    const rewrites: Rewrite[] = [];
    const changed = new Map<string, string>();
    const spans: [number, number][] = [];

    for (const each of found) {
        const span = each.start < 0 ? undefined : destinationSpan(each);

        if (span !== undefined) {
            spans.push([offset + each.start + span[0], offset + each.start + span[1]]);
        }

        const result = relink(each, place);

        if (typeof result === "string") {
            warnings.push(result);
        } else if (result !== undefined) {
            rewrites.push(result);
            changed.set(each.token.href, result.href);
        }
    }

    if (rewrites.length === 0) {
        return { text, warnings, spans };
    }

    let next = body;

    for (const rewrite of rewrites.sort((left, right) => right.start - left.start)) {
        next = next.slice(0, rewrite.start) + rewrite.text + next.slice(rewrite.end);
    }

    const before = parsed(tokens);
    const after = parsed(marked.lexer(next));
    const expected = before.hrefs.map((href) => changed.get(href) ?? href);

    if (!isDeepStrictEqual(after.code, before.code) || !isDeepStrictEqual(after.hrefs, expected)) {
        warnings.push(
            `${place.file}: its links could not be rewritten safely; check them by hand.`,
        );

        return { text, warnings, spans };
    }

    return { text: text.slice(0, offset) + next, warnings, spans };
}

type Front = Record<string, unknown> & { metadata?: unknown };

function frontOf(text: string): { front: Front; body: string } | undefined {
    try {
        const { frontmatter, body } = parseFrontmatter(text) as {
            frontmatter: Front;
            body: string;
        };

        return { front: frontmatter ?? {}, body };
    } catch {
        return undefined;
    }
}

/** Why the marker cannot go in, "marked" when it is there already, or undefined when it can. */
function roleProblem(front: Front | undefined): string | undefined {
    const metadata = front?.metadata;

    if (front === undefined) {
        return "its front matter does not parse";
    }

    if (metadata !== undefined && (typeof metadata !== "object" || metadata === null)) {
        return "its metadata is not a map";
    }

    const role = (metadata as Record<string, unknown> | undefined)?.role;

    if (role === "router") {
        return "marked";
    }

    return role === undefined ? undefined : `it already has metadata.role ${JSON.stringify(role)}`;
}

/** The front matter (`length` characters) with `role: router` under `metadata:`, which is added when missing. */
function withRole(text: string, length: number): string {
    const lines = text.slice(0, length).split("\n");
    const at = lines.findIndex((line) => /^metadata:\s*$/.test(line));
    const close = lines.findLastIndex((line) => /^---[ \t]*$/.test(line));

    if (at < 0) {
        lines.splice(close, 0, "metadata:", "  role: router");
    } else {
        const indent = /^(\s+)\S/.exec(lines[at + 1] ?? "")?.[1] ?? "  ";

        lines.splice(at + 1, 0, `${indent}role: router`);
    }

    return lines.join("\n") + text.slice(length);
}

/** `text` with `metadata.role: router` in its front matter, or why it is skipped. */
export function markRouter(text: string): { text: string } | { skip: string } {
    const length = frontmatterLength(text);

    if (length === 0) {
        return { skip: "it has no front matter (or uses CRLF line ends)" };
    }

    const before = frontOf(text);
    const problem = roleProblem(before?.front);

    if (problem === "marked") {
        return { text };
    }

    if (problem !== undefined || before === undefined) {
        return { skip: problem ?? "its front matter does not parse" };
    }

    const next = withRole(text, length);
    const after = frontOf(next);
    const expected = {
        ...before.front,
        metadata: { ...(before.front.metadata as object | undefined), role: "router" },
    };

    if (after?.body !== before.body || !isDeepStrictEqual(after.front, expected)) {
        return { skip: "the marker could not be added without changing other front matter" };
    }

    return { text: next };
}
