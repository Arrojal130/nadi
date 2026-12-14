/** Pure Markdown-to-spoken-prose extractor and chunker for Read aloud. */
import { Marked, type Token, type Tokens } from "marked";

const markdown = new Marked({ gfm: true });
const SILENT = new Set(["code", "table", "def", "image", "checkbox"]);
const BLOCKS = new Set([
    "heading",
    "paragraph",
    "blockquote",
    "list",
    "list_item",
    "space",
    "br",
    "hr",
]);
const PUNCTUATE_BLOCKS = new Set(["heading", "list_item"]);
const SILENT_HTML = new Set(["pre", "table", "script", "style"]);
const BLOCK_HTML = new Set([
    "address",
    "article",
    "aside",
    "blockquote",
    "br",
    "dd",
    "div",
    "dl",
    "dt",
    "figcaption",
    "figure",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "section",
    "ul",
]);

const SCHEME_URL =
    /(?:\b[a-z][a-z\d+.-]*:\/\/|\bwww\.|\b(?:mailto|tel|data):|(?<!\S)\/\/)[^\s<>"“”)\]]+/gi;
const BARE_DOMAIN_WITH_PATH =
    /(?:^|(?<=[\s(["'¿¡]))(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,12}\/[^\s<>"“”)\]]*/gi;
const BARE_COMMON_DOMAIN =
    /(?:^|(?<=[\s(["'¿¡]))(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|io|dev|app|ai|es|eu|co|edu|gov|me|gg|tv|info|xyz|uk|de|fr|it|nl|br|mx|ar|cl|pe|ch|ca|au|jp|kr|in|us|site|online|cloud|page|link|news|tech|pro|shop|store|blog|wiki)(?=$|[\s.,!?;:)\]"'”’»])/gi;
const EMOJI_AND_SYMBOLS =
    /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0E\uFE0F\u200D\u20E3→←↔⇒⇐⇔➜➔➤▶▸►▪▫■□●○◆◇★☆✓✔✕✖✗✘•·─━│┃┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬~]/gu;
const NEEDS_TERMINAL_DOT = /[\p{L}\p{N})\]"'”’»]$/u;

const ENTITIES = new Map<string, string>(
    Object.entries({
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
        nbsp: " ",
        colon: ":",
        sol: "/",
        period: ".",
    }),
);

function decodeEntities(text: string): string {
    return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
        if (!entity.startsWith("#")) {
            return ENTITIES.get(entity.toLowerCase()) ?? whole;
        }

        const hex = entity[1]?.toLowerCase() === "x";
        const point = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);

        return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    });
}

/** Extract visible prose from raw HTML while omitting silent subtrees (`pre`, `table`, `script`, `style`). */
function stripHtml(raw: string): string {
    const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
    const tagPattern = /<(\/?)([a-z][a-z0-9-]*)(?:\s[^<>]*?)?(\/?)>/gi;
    const silentStack: string[] = [];
    let out = "";
    let last = 0;

    for (const match of withoutComments.matchAll(tagPattern)) {
        const index = match.index ?? 0;

        if (silentStack.length === 0) {
            out += withoutComments.slice(last, index);
        }

        last = index + match[0].length;
        const closing = match[1] === "/";
        const name = match[2]!.toLowerCase();
        const selfClosing = match[3] === "/" || name === "br" || name === "hr";

        if (SILENT_HTML.has(name)) {
            if (closing) {
                const openAt = silentStack.lastIndexOf(name);

                if (openAt !== -1) {
                    silentStack.splice(openAt);
                }
            } else if (!selfClosing) {
                silentStack.push(name);
            }
        } else if (silentStack.length === 0 && BLOCK_HTML.has(name)) {
            out += "\n";
        }
    }

    if (silentStack.length === 0) {
        out += withoutComments.slice(last);
    }

    return out;
}

type WalkContext = { omit: string[] };

function htmlToken(token: Tokens.HTML | Tokens.Tag, context: WalkContext): string {
    if (token.block) {
        return `\n${stripHtml(token.text)}\n`;
    }

    const tag = /^<(\/?)([a-z][a-z0-9-]*)(?=[\s/>])/i.exec(token.text);
    const name = tag?.[2]?.toLowerCase();

    if (name !== undefined && SILENT_HTML.has(name)) {
        if (tag?.[1] === "/") {
            const openAt = context.omit.lastIndexOf(name);

            if (openAt !== -1) {
                context.omit.splice(openAt);
            }
        } else if (!token.text.endsWith("/>")) {
            context.omit.push(name);
        }
    }

    return name !== undefined && BLOCK_HTML.has(name) ? "\n" : "";
}

function addBlockPause(words: string): string {
    return words
        .split("\n")
        .map((line) => {
            const visible = line.replace(EMOJI_AND_SYMBOLS, " ").trim();

            if (visible === "") {
                return "";
            }

            return NEEDS_TERMINAL_DOT.test(visible) ? `${visible}.` : visible;
        })
        .join("\n");
}

function fromToken(token: Token, context: WalkContext): string {
    if (token.type === "html") {
        return htmlToken(token as Tokens.HTML | Tokens.Tag, context);
    }

    if (SILENT.has(token.type)) {
        return " ";
    }

    if (token.type === "link") {
        const link = token as Tokens.Link;

        if (link.text === link.href || link.raw.startsWith("<")) {
            return " ";
        }
    }

    const container = token as { tokens?: Token[]; items?: Token[]; text?: string };
    const children = container.tokens ?? container.items;
    let words = "";

    if (children) {
        words = children.map((child) => fromToken(child, context)).join("");
    } else if (context.omit.length === 0) {
        words = container.text ?? "";
    }

    if (PUNCTUATE_BLOCKS.has(token.type)) {
        words = addBlockPause(words);
    }

    return BLOCKS.has(token.type) ? `\n${words}\n` : words;
}

function stripUrls(text: string): string {
    const keepTrailingPunctuation = (match: string) => /[.!?,;:]+$/.exec(match)?.[0] ?? " ";

    return text
        .replace(SCHEME_URL, keepTrailingPunctuation)
        .replace(BARE_DOMAIN_WITH_PATH, keepTrailingPunctuation)
        .replace(BARE_COMMON_DOMAIN, " ");
}

function extractBlock(source: string): string {
    const context: WalkContext = { omit: [] };
    const words = markdown
        .lexer(source)
        .map((token) => fromToken(token, context))
        .join("");

    return stripUrls(decodeEntities(words))
        .replace(EMOJI_AND_SYMBOLS, " ")
        .replace(/\s+[—–]\s+/g, ", ")
        .replace(/[—–]/g, " ")
        .replace(/[^\S\n]+/g, " ")
        .replace(/ +([,.!?;:])/g, "$1")
        .replace(/,(?:\s*,)+/g, ",")
        .replace(/ *\n\s*/g, "\n")
        .trim();
}

/** Extract readable prose from one or more Markdown blocks, parsing each block independently. */
export function speechText(blocks: string | readonly string[]): string {
    const list = typeof blocks === "string" ? [blocks] : blocks;
    const parts = list.map(extractBlock).filter((part) => part !== "");
    const prose = parts.join("\n").trim();

    return /[\p{L}\p{N}]/u.test(prose) ? prose : "";
}

/** Cut `text` to at most `limit` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(text: string, limit: number): string {
    if (text.length <= limit) {
        return text;
    }

    let end = limit;

    if (end > 0) {
        const code = text.charCodeAt(end - 1);

        if (code >= 0xd800 && code <= 0xdbff) {
            end -= 1;
        }
    }

    return text.slice(0, Math.max(1, end));
}

const FIRST_CHUNK_MIN = 80;
const FIRST_CHUNK_MAX = 200;
const NEXT_CHUNK_MAX = 480;
const SENTENCE_BREAK = /\n+|[.!?]+["'”’»)]*(?=\s|$)|[。！？]+/g;

function splitFirst(text: string, maxChars: number): number {
    const limit = Math.min(FIRST_CHUNK_MAX, maxChars);

    if (text.length <= limit) {
        return text.length;
    }

    const window = text.slice(0, limit);
    const minBreak = Math.min(FIRST_CHUNK_MIN, Math.floor(limit / 2));
    const breaks = [...window.matchAll(SENTENCE_BREAK)].map((m) => (m.index ?? 0) + m[0].length);
    const firstEnough = breaks.find((end) => end >= minBreak);

    if (firstEnough !== undefined) {
        return firstEnough;
    }

    const lastBreak = breaks.at(-1);

    if (lastBreak !== undefined && lastBreak >= 30) {
        return lastBreak;
    }

    const word = window.search(/\s\S*$/u);

    return word >= Math.floor(limit / 2) ? word : safeSlice(text, limit).length;
}

function splitNext(text: string, limit: number): number {
    if (text.length <= limit) {
        return text.length;
    }

    const window = text.slice(0, limit);
    const firstGoodBreak = Math.floor(limit / 2);
    const breaks = [...window.matchAll(SENTENCE_BREAK)].map((m) => (m.index ?? 0) + m[0].length);
    const phrase = breaks.at(-1);

    if (phrase !== undefined && phrase >= firstGoodBreak) {
        return phrase;
    }

    const word = window.search(/\s\S*$/u);

    return word >= firstGoodBreak ? word : safeSlice(text, limit).length;
}

/** Split spoken prose into chunks: a short first sentence (100–200 chars), then larger sentence-aligned chunks. */
export function speechChunks(blocks: string | readonly string[], maxChars = 4_096): string[] {
    const cap = Math.max(50, Math.floor(maxChars));
    let remaining = speechText(blocks);
    const chunks: string[] = [];

    while (remaining !== "") {
        const end =
            chunks.length === 0
                ? splitFirst(remaining, cap)
                : splitNext(remaining, Math.min(NEXT_CHUNK_MAX, cap));
        const chunk = remaining.slice(0, end).trim();

        if (chunk !== "") {
            chunks.push(chunk);
        }

        remaining = remaining.slice(end).trimStart();
    }

    return chunks;
}
