/**
 * Pi's prompt templates as slash commands: `/review src/auth.ts` sends the `review.md` template with its arguments
 * filled in. Templates load the way Pi loads them: `prompts/` in Pi's folder, then `.pi/prompts/` in the session's
 * folder, then the paths in Pi's settings; the first with a name wins. Each is a Markdown file whose name is the
 * command, with an optional `description` and `argument-hint` in its front matter.
 *
 * This follows `dist/core/prompt-templates.js` in @earendil-works/pi-coding-agent, which the package does not export:
 * check it against that file when updating Pi.
 *
 * Skills are commands too, as `/skill:name [what to do]`: the skill's instructions go to Pi with the request, as
 * `_expandSkillCommand` in `dist/core/agent-session.js` writes them.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { expandHome } from "../../runtime/paths.ts";

export type PromptTemplate = {
    name: string;
    description: string;
    argumentHint?: string;
    content: string;
    path: string;
};

/** How much of a template's first line serves as its description, when it has none. */
const DESCRIPTION_LENGTH = 60;

function readTemplate(path: string): PromptTemplate | undefined {
    let frontmatter: Record<string, unknown>;
    let body: string;

    try {
        ({ frontmatter, body } = parseFrontmatter(readFileSync(path, "utf8")) as {
            frontmatter: Record<string, unknown>;
            body: string;
        });
    } catch {
        return undefined;
    }

    let description = typeof frontmatter.description === "string" ? frontmatter.description : "";

    if (description === "") {
        const first = body.split("\n").find((line) => line.trim() !== "") ?? "";

        description =
            first.length > DESCRIPTION_LENGTH ? `${first.slice(0, DESCRIPTION_LENGTH)}...` : first;
    }

    const hint = frontmatter["argument-hint"];

    return {
        name: basename(path).replace(/\.md$/, ""),
        description,
        ...(typeof hint === "string" ? { argumentHint: hint } : {}),
        content: body,
        path,
    };
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** The `.md` files of a folder, not its subfolders; a missing or unreadable folder has none. */
function templatesIn(directory: string): PromptTemplate[] {
    let names: string[];

    try {
        names = readdirSync(directory)
            .filter((name) => name.endsWith(".md"))
            .sort();
    } catch {
        return [];
    }

    return names.flatMap((name) => {
        const path = join(directory, name);
        const template = isFile(path) ? readTemplate(path) : undefined;

        return template === undefined ? [] : [template];
    });
}

/** Only Pi's global templates, with no host lookup of a computer folder or extra paths. */
export function loadGlobalPromptTemplates(agentDir: string): PromptTemplate[] {
    return templatesIn(join(agentDir, "prompts"));
}

/**
 * The templates a session in `cwd` offers, first of each name only. `paths` are Pi's configured extra ones. `project`
 * false leaves out the project's own `.pi/prompts`, for a project Pi was told not to trust.
 */
export function loadPromptTemplates(
    cwd: string,
    agentDir: string,
    paths: readonly string[],
    { project = true }: { project?: boolean } = {},
): PromptTemplate[] {
    const found = [
        ...loadGlobalPromptTemplates(agentDir),
        ...(project ? templatesIn(resolve(cwd, CONFIG_DIR_NAME, "prompts")) : []),
    ];

    for (const raw of paths) {
        const path = resolve(cwd, expandHome(raw.trim()));

        if (!existsSync(path)) {
            continue;
        }

        if (isFile(path)) {
            const template = path.endsWith(".md") ? readTemplate(path) : undefined;

            if (template !== undefined) {
                found.push(template);
            }
        } else {
            found.push(...templatesIn(path));
        }
    }

    return found.filter(
        (template, index) => found.findIndex((other) => other.name === template.name) === index,
    );
}

/** Arguments as a shell would split them: at spaces, except inside single or double quotes. */
export function parseArguments(text: string): string[] {
    const args: string[] = [];
    let current = "";
    let quote: string | undefined;

    for (const char of text) {
        if (quote !== undefined) {
            if (char === quote) {
                quote = undefined;
            } else {
                current += char;
            }
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (/\s/.test(char)) {
            if (current !== "") {
                args.push(current);
            }

            current = "";
        } else {
            current += char;
        }
    }

    if (current !== "") {
        args.push(current);
    }

    return args;
}

/**
 * Fill a template's placeholders: `$1`, `$2`… for one argument, `$@` and `$ARGUMENTS` for all, `${N:-default}` and
 * `${@:-default}` with a default for a missing one, and `${@:N}` or `${@:N:L}` for the arguments from the Nth (L of
 * them). Values are not filled in again, so an argument that contains `$1` stays as written.
 */
export function fillTemplate(content: string, args: readonly string[]): string {
    const all = args.join(" ");

    return content.replace(
        /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
        (
            _match,
            withDefault: string | undefined,
            fallback: string | undefined,
            from: string | undefined,
            count: string | undefined,
            plain: string | undefined,
        ) => {
            if (withDefault !== undefined) {
                const value =
                    withDefault === "@" || withDefault === "ARGUMENTS"
                        ? all
                        : args[Number(withDefault) - 1];

                return value === undefined || value === "" ? (fallback ?? "") : value;
            }

            if (from !== undefined) {
                const start = Math.max(0, Number(from) - 1);

                return (
                    count === undefined
                        ? args.slice(start)
                        : args.slice(start, start + Number(count))
                ).join(" ");
            }

            if (plain === "@" || plain === "ARGUMENTS") {
                return all;
            }

            return args[Number(plain) - 1] ?? "";
        },
    );
}

/** `/name arguments` filled in from the template of that name; undefined when the text is not one. */
export function expandPromptTemplate(
    text: string,
    templates: readonly PromptTemplate[],
): string | undefined {
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);

    if (match === null) {
        return undefined;
    }

    const template = templates.find((each) => each.name === match[1]);

    return template === undefined
        ? undefined
        : fillTemplate(template.content, parseArguments(match[2] ?? ""));
}

/** A skill Pi has in a session's folder (`skills.ts` finds them), to run as `/skill:name`. */
export type SkillCommand = { name: string; description: string; path: string; baseDir: string };

export function parseSkillCommand(text: string): { name: string; request: string } | undefined {
    const match = /^\/skill:(\S+)(?:\s+([\s\S]*))?$/.exec(text);

    return match === null ? undefined : { name: match[1]!, request: (match[2] ?? "").trim() };
}

export function skillMessage(skill: SkillCommand, markdown: string, request: string): string {
    const body = parseFrontmatter(markdown).body.trim();
    // `recoverSkillCommand` reads this wrapper: change both together.
    const block = `<skill name="${skill.name}" location="${skill.path}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;

    return request === "" ? block : `${block}\n\n${request}`;
}

/** `/skill:name request` with the host skill's instructions; undefined when the text is not one. */
export function expandSkillCommand(
    text: string,
    skills: readonly SkillCommand[],
): string | undefined {
    const command = parseSkillCommand(text);
    const skill = skills.find((each) => each.name === command?.name);

    if (command === undefined || skill === undefined) {
        return undefined;
    }

    try {
        return skillMessage(skill, readFileSync(skill.path, "utf8"), command.request);
    } catch {
        return undefined;
    }
}

const SKILL_WRAPPER =
    /^<skill name="([^"]*)" location="[^"]*">\nReferences are relative to [^\n]*\n\n[\s\S]*?\n<\/skill>/;

/** Recover the invocation, not the previously loaded body, for a held or edited message. */
export function recoverSkillCommand(text: string): string | undefined {
    const match = SKILL_WRAPPER.exec(text);

    return match === null ? undefined : `/skill:${match[1]}${text.slice(match[0].length)}`;
}

// ─── Predefined prompt actions (`.agents/prompts/*.md` + built-in `prompts/nadi/*.md`) ───────

export type PredefinedPrompt = {
    id: string;
    label: string;
    description: string;
    surfaces: string[];
    bot?: string;
    argumentHint?: string;
    template: string;
    source: "builtin" | "user";
};

const MAX_PREDEFINED_BYTES = 64 * 1024;
const SURFACE_TOKEN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEFAULT_BUILTIN_PROMPTS_DIR = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../prompts/nadi",
);

function isInsideRoot(rootReal: string, targetReal: string): boolean {
    const rel = relative(rootReal, targetReal);

    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function defaultPromptLabel(id: string): string {
    const spaced = id.replace(/[-_]+/g, " ").trim();

    return spaced === "" ? id : `${spaced[0]!.toUpperCase()}${spaced.slice(1)}`;
}

function parseSurfaces(frontmatter: Record<string, unknown>): string[] {
    const raw = frontmatter.surfaces ?? frontmatter.surface;
    const items = Array.isArray(raw)
        ? raw.map((entry) => String(entry))
        : typeof raw === "string"
          ? raw.split(/[\s,]+/)
          : [];
    const unique: string[] = [];

    for (const item of items) {
        const clean = item.trim().toLowerCase();

        if (SURFACE_TOKEN.test(clean) && !unique.includes(clean)) {
            unique.push(clean);
        }
    }

    return unique;
}

function readContainedPromptFile(filePath: string, boundaryReal: string): string | undefined {
    try {
        const link = lstatSync(filePath);
        const resolved = link.isSymbolicLink() ? realpathSync(filePath) : filePath;

        if (!isInsideRoot(boundaryReal, resolved)) {
            return undefined;
        }

        const stat = statSync(resolved);

        if (!stat.isFile() || stat.size > MAX_PREDEFINED_BYTES) {
            return undefined;
        }

        return readFileSync(resolved, "utf8");
    } catch {
        return undefined;
    }
}

function parsePredefinedPrompt(
    id: string,
    raw: string,
    source: "builtin" | "user",
): PredefinedPrompt | undefined {
    let frontmatter: Record<string, unknown>;
    let body: string;

    try {
        ({ frontmatter, body } = parseFrontmatter(raw) as {
            frontmatter: Record<string, unknown>;
            body: string;
        });
    } catch {
        return undefined;
    }

    const template = body.trim();

    if (template === "") {
        return undefined;
    }

    const rawLabel = typeof frontmatter.label === "string" ? frontmatter.label.trim() : "";
    const rawDesc =
        typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
    const firstLine = template.split("\n").find((line) => line.trim() !== "") ?? "";
    const fallbackDesc =
        firstLine.length > DESCRIPTION_LENGTH
            ? `${firstLine.slice(0, DESCRIPTION_LENGTH)}...`
            : firstLine;
    const inputBot = typeof frontmatter.bot === "string" ? frontmatter.bot.trim() : "";
    const rawBot = inputBot.toLowerCase() === "noid" ? "main" : inputBot;
    const rawHint =
        typeof frontmatter["argument-hint"] === "string" ? frontmatter["argument-hint"].trim() : "";

    return {
        id,
        label: rawLabel !== "" ? rawLabel.slice(0, 80) : defaultPromptLabel(id),
        description: rawDesc !== "" ? rawDesc.slice(0, 200) : fallbackDesc,
        surfaces: parseSurfaces(frontmatter),
        ...(rawBot !== "" ? { bot: rawBot.slice(0, 64) } : {}),
        ...(rawHint !== "" ? { argumentHint: rawHint.slice(0, 80) } : {}),
        template,
        source,
    };
}

function loadPromptsFromDir(
    directory: string,
    boundary: string,
    source: "builtin" | "user",
): PredefinedPrompt[] {
    let boundaryReal: string;
    let dirReal: string;

    try {
        boundaryReal = realpathSync(boundary);
        dirReal = realpathSync(directory);
    } catch {
        return [];
    }

    if (dirReal !== boundaryReal && !isInsideRoot(boundaryReal, dirReal)) {
        return [];
    }

    let names: string[];

    try {
        names = readdirSync(dirReal)
            .filter((name) => name.endsWith(".md") && !name.startsWith("."))
            .sort();
    } catch {
        return [];
    }

    const out: PredefinedPrompt[] = [];

    for (const name of names) {
        const raw = readContainedPromptFile(join(dirReal, name), boundaryReal);

        if (raw === undefined) {
            continue;
        }

        const parsed = parsePredefinedPrompt(name.replace(/\.md$/, ""), raw, source);

        if (parsed !== undefined) {
            out.push(parsed);
        }
    }

    return out;
}

/**
 * Owner-only predefined prompts: Nadi-specific owner prompts, existing legacy prompts, shared owner prompts,
 * then built-ins. First match per id wins; never merge files.
 */
export function loadPredefinedPrompts(options?: {
    home?: string;
    repoPromptsDir?: string;
}): PredefinedPrompt[] {
    const userHome = options?.home ?? process.env.HOME ?? homedir();
    const userRoot = join(userHome, ".agents", "prompts");
    const builtinDir = options?.repoPromptsDir ?? DEFAULT_BUILTIN_PROMPTS_DIR;
    const candidates = [
        ...loadPromptsFromDir(join(userRoot, "nadi"), userRoot, "user"),
        ...loadPromptsFromDir(join(userRoot, "noid"), userRoot, "user"),
        ...loadPromptsFromDir(userRoot, userRoot, "user"),
        ...loadPromptsFromDir(builtinDir, builtinDir, "builtin"),
    ];
    const seen = new Set<string>();

    return candidates.filter((prompt) => {
        if (seen.has(prompt.id)) {
            return false;
        }

        seen.add(prompt.id);

        return true;
    });
}
