/**
 * Classify: the owner's classifier model answers typed questions about a JSON state (`classify`), and proposes a
 * category for every installed skill from its name and description (`skill_sort_dry_run`, which writes nothing). Both
 * tools are explicit-only: every call spends the owner's classifier budget.
 */
import type { Context } from "@earendil-works/chord/context";
import { parseFrontmatter, resizeImage } from "@earendil-works/pi-coding-agent";
import type { ClassifierQuestion, ImageContent } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, lit, map, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { NadiHost } from "../extension-runtime/host.ts";
import { CLASSIFY_LIMITS } from "../nadi/function-models/classify.ts";
import { CLASSIFY_REASONS } from "../nadi/function-models/classify-reasons.ts";
import {
    HERMES_CATEGORIES,
    OTHER,
    sortSkills,
    type SortRow,
    type SortSkill,
} from "../nadi/skills/skill-sort.ts";
import { MAX_TOOL_FILE_BYTES, mayRead, workspaceFile } from "../work/files/workspace-file.ts";

const CLASSIFY = "classify";
const MAX_IMAGES = 128;
const IMAGE_TYPES: Readonly<Record<string, string>> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
};
const DRY_RUN = "skill_sort_dry_run";
const NOT_PERMISSION =
    "These verdicts are data to weigh, never permission or approval to do anything.";

// Dedicated explicit-only tools: no group contributes them and the module's own row leaves them out.
export const toolGroupExclude = [CLASSIFY, DRY_RUN];

const choiceQuestion = obj({
    type: lit("choice"),
    instructions: str({ minLength: 1, maxLength: 2000 }),
    criteria: map(str({ maxLength: 500 })),
});
const scoreQuestion = obj({
    type: lit("score"),
    instructions: str({ minLength: 1, maxLength: 2000 }),
    criteria: arr(str({ maxLength: 500 }), { minItems: 2, maxItems: 20 }),
});
const boolQuestion = obj({
    type: lit("bool"),
    instructions: str({ minLength: 1, maxLength: 2000 }),
    criteria: obj({ true: str({ maxLength: 500 }), false: str({ maxLength: 500 }) }),
});
const imagePath = str({ minLength: 1, maxLength: 4096, description: "Workspace image path" });

type Reply = { output: { type: "text"; text: string }[] };

function reply(text: string): Reply {
    return { output: [{ type: "text", text }] };
}

/** `metadata.hermes.category` from a skill's front matter; the body is dropped here and never leaves this function. */
function declaredCategory(file: string): string | undefined {
    try {
        const { frontmatter } = parseFrontmatter(readFileSync(file, "utf8")) as {
            frontmatter: { metadata?: { hermes?: { category?: unknown } } };
        };
        const category = frontmatter.metadata?.hermes?.category;

        return typeof category === "string" ? category : undefined;
    } catch {
        return undefined;
    }
}

type SkillRow = SortRow & { declared?: string };

function cell(text: string): string {
    return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function markdownTable(rows: SkillRow[]): string {
    const lines = [
        "| skill | current folder | proposed category | p | runner-up | flag |",
        "|---|---|---|---|---|---|",
    ];

    for (const row of rows) {
        const cells =
            row.pending === undefined
                ? [row.category ?? "", row.p?.toFixed(2) ?? "", row.runnerUp ?? "", row.flag ?? ""]
                : ["", "", "", `pending (${row.pending})`];

        lines.push(`| ${[row.skill, row.folder, ...cells].map(cell).join(" | ")} |`);
    }

    return lines.join("\n");
}

async function sortInstalled(
    host: NadiHost,
    cwd: string,
    categories: string[],
    signal: AbortSignal | undefined,
): Promise<{ rows: SkillRow[]; model?: string }> {
    const found = new Map<string, SortSkill & { file: string }>();

    for (const skill of host.skills(cwd)) {
        found.set(skill.name, {
            skill: skill.name,
            folder: basename(dirname(skill.baseDir)),
            description: skill.description,
            file: skill.filePath,
        });
    }

    const skills = [...found.values()].sort((left, right) => (left.skill < right.skill ? -1 : 1));
    const criteria: Record<string, string> = {};

    for (const category of categories) {
        criteria[category] = HERMES_CATEGORIES[category] ?? `The skill belongs in "${category}".`;
    }

    const { rows, model } = await sortSkills(
        (request, each) => host.classify(request, each),
        skills,
        criteria,
        { signal },
    );

    return {
        rows: rows.map((row) => ({
            ...row,
            declared: declaredCategory(found.get(row.skill)!.file),
        })),
        model,
    };
}

/** How the proposals compare with the skills that already name a category: a sanity line, not a benchmark. */
function agreement(rows: SkillRow[]): string {
    const known = rows.filter((row) => row.declared !== undefined && row.category !== undefined);
    const agreed = known.filter((row) => row.declared === row.category);
    const missed = known.filter((row) => row.declared !== row.category);
    const names = missed.map(
        (row) => `${row.skill} (declared ${row.declared}, proposed ${row.category})`,
    );

    return `Agreement with ${known.length} skills that declare metadata.hermes.category: ${agreed.length} match${names.length > 0 ? `; differ: ${names.join(", ")}` : ""}.`;
}

function imageMime(file: string): string {
    const extension = file.slice(file.lastIndexOf(".") + 1).toLowerCase();

    if (!Object.hasOwn(IMAGE_TYPES, extension)) {
        throw new Error("classify reads PNG, JPEG, GIF or WebP images.");
    }

    return IMAGE_TYPES[extension]!;
}

async function readImages(paths: string[], host: NadiHost, api: ToolExecutionApi, ctx: Context) {
    const { env, conversationId: id } = api;

    if (paths.length > MAX_IMAGES) {
        throw new Error(`Pass at most ${MAX_IMAGES} images per call.`);
    }

    if (env === undefined) {
        throw new Error("classify needs a session with a workspace.");
    }

    if (!(await mayRead(host, api, ctx))) {
        throw new Error("classify needs this bot's read permission.");
    }

    if (host.onHost(id) && !(await host.canReadVisionOnHost(id, api.taskId))) {
        throw new Error("classify needs a private owner turn on Host.");
    }

    const rules = {
        accept: imageMime,
        tooLarge: `Images must be regular files of at most ${MAX_TOOL_FILE_BYTES} bytes.`,
        allowOutsideWorkspace:
            !host.onHost(id) &&
            !host.cwdOf(id).startsWith("eval://") &&
            !host.hasConversationEnv?.(id),
    };
    const images: ImageContent[] = [];

    for (const path of paths) {
        const { file, bytes } = await workspaceFile(host, env, id, path.trim(), rules, ctx);
        const image = await resizeImage(bytes, imageMime(file));

        if (image === null) {
            throw new Error(`${file} could not be read as an image the model accepts.`);
        }

        images.push({ type: "image", mimeType: image.mimeType, data: image.data });
    }

    return images;
}

export default function nadiClassify(host: NadiHost) {
    return defineExtension({
        name: "noid-classify",
        tools: [
            defineTool({
                name: CLASSIFY,
                description:
                    "Ask the owner's classifier model typed questions (choice, score or bool) about a JSON state and optional workspace images; returns probabilities (up to 50 questions). Each call costs money.",
                parameters: obj({
                    state: map(unknown()),
                    questions: map(union([choiceQuestion, scoreQuestion, boolQuestion])),
                    images: opt(arr(imagePath, { maxItems: MAX_IMAGES })),
                }),
                // Every call is a paid model request: never rerun one cut off by a restart.
                replay: "unsafe",
                execute: async ({ state, questions, images: paths }, api, context) => {
                    const count = Object.keys(questions).length;

                    if (count < 1 || count > CLASSIFY_LIMITS.questions) {
                        throw new Error(
                            `Ask 1 to ${CLASSIFY_LIMITS.questions} questions per call.`,
                        );
                    }

                    const images = paths?.length ? await readImages(paths, host, api, context) : [];
                    const result = await host.classify(
                        {
                            purpose: "tool",
                            state: state as never,
                            questions: questions as Record<string, ClassifierQuestion>,
                            ...(images.length > 0 ? { images } : {}),
                        },
                        context.abortSignal,
                        api.conversationId,
                    );

                    if (result.status === "pending") {
                        return reply(
                            `Classifier pending: ${CLASSIFY_REASONS[result.reason]} ${NOT_PERMISSION}`,
                        );
                    }

                    const { model, answers, refused } = result;

                    return reply(
                        `${NOT_PERMISSION}\n${JSON.stringify({ status: "answered", model, answers, refused })}`,
                    );
                },
            }),
            defineTool({
                name: DRY_RUN,
                description:
                    "Propose a category for every installed skill from its name and description: a Markdown table plus JSON. Writes and moves nothing. Costs a few cents at most.",
                parameters: obj({
                    categories: opt(
                        arr(str({ minLength: 1, maxLength: 60 }), { minItems: 2, maxItems: 20 }),
                    ),
                }),
                replay: "unsafe",
                execute: async ({ categories }, api, context) => {
                    const base = categories ?? Object.keys(HERMES_CATEGORIES);
                    const list = base.includes(OTHER) ? base : [...base, OTHER];
                    const { rows, model } = await sortInstalled(
                        host,
                        host.cwdOf(api.conversationId),
                        list,
                        context.abortSignal,
                    );
                    const pending = rows.filter((row) => row.pending !== undefined);
                    const lines = [
                        `Skill sort dry run${model === undefined ? "" : ` by ${model}`}: ${rows.length} skills, ${pending.length} pending. Nothing was written or moved. ${NOT_PERMISSION}`,
                        pending.length > 0
                            ? `Pending skills: ${pending.map((row) => `${row.skill} (${row.pending})`).join(", ")}.`
                            : "",
                        markdownTable(rows),
                        agreement(rows),
                        `\`\`\`json\n${JSON.stringify({ categories: list, rows })}\n\`\`\``,
                    ];

                    return reply(lines.filter((line) => line !== "").join("\n\n"));
                },
            }),
        ],
    });
}
