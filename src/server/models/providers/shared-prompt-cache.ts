/**
 * Stateless `models.streamSimple` wrapper for experimental prompt-cache reuse across chats and forks.
 * Shapes only request-local copies and wire payloads without touching `ProviderDoc` or stored history.
 */
import { createHash } from "node:crypto";
import {
    contentText,
    getCurrentSystemMessage,
    toToolDeclaration,
    type Api,
    type AssistantMessageEventStream,
    type Message,
    type Model,
    type SimpleStreamOptions,
    type SystemMessage,
    type Tool,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { CLAUDE_CLI_PROVIDER } from "../../nadi/function-models/claude-cli.ts";

export { CLAUDE_CLI_PROVIDER };
export const SUBAGENT_NAME_PREFIX = 'You are the subagent "';
export const SUBAGENT_NAME_SUFFIX = '".';

const FIXED_GUIDE_KEYS = [
    "artifacts",
    "subagents",
    "agent-teams",
    "schedules",
    "session_tools",
    "session_tools_github",
    "session_tools_environment",
    "feedback_reporting",
    "external_history",
    "engram_memory",
    "samskara_memory",
    "ask",
    "secrets",
    "tracked_handoffs",
    "antigravity",
    "background_tasks",
    "desktop",
    "nadi-evals-guide",
] as const;

const GROUP_1_KEYS = [
    "preamble",
    "guidelines",
    "nadi_docs",
    "session_tools_rules",
    ...FIXED_GUIDE_KEYS,
    "warm_trunk",
    "codemode",
    "browser",
    "deferred_tools",
] as const;

const GROUP_2_KEYS = ["skills"] as const;
const GROUP_3_KEYS = ["project_context", "instructions"] as const;
const GROUP_4_KEYS = ["workplace", "environment", "memory", "goal"] as const;

const RESPONSES_SPLIT_APIS = new Set([
    "openai-responses",
    "azure-openai-responses",
    "openai-codex-responses",
]);
const OPENAI_KEY_APIS = new Set([...RESPONSES_SPLIT_APIS, "openai-completions"]);
const ANTHROPIC_API = "anthropic-messages";
const MAX_ANTHROPIC_CACHE_MARKS = 4;
const CLAUDE_CODE_IDENTITY_PREFIX = "You are Claude Code";

/** A Docker eval trial's whole system prompt (`nadi-evals.ts`). Trials have no Nadi guidelines or preamble. */
const EVAL_KEY = "eval-context";

type StreamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export function formatSubagentNameSentence(name: string): string {
    return `${SUBAGENT_NAME_PREFIX}${name}${SUBAGENT_NAME_SUFFIX}`;
}

export function extractSubagentNameSentence(instructions: string): {
    instructions: string;
    sentence?: string;
} {
    const tagPrefix = "<instructions>\n";
    const tagged = instructions.startsWith(tagPrefix);
    const body = tagged ? instructions.slice(tagPrefix.length) : instructions;

    if (!body.startsWith(SUBAGENT_NAME_PREFIX)) {
        return { instructions };
    }

    const afterPrefix = body.slice(SUBAGENT_NAME_PREFIX.length);
    const endIdx = afterPrefix.indexOf(SUBAGENT_NAME_SUFFIX);

    if (endIdx <= 0) {
        return { instructions };
    }

    const name = afterPrefix.slice(0, endIdx);

    if (name.includes('"') || name.includes("\n")) {
        return { instructions };
    }

    const sentence = `${SUBAGENT_NAME_PREFIX}${name}${SUBAGENT_NAME_SUFFIX}`;
    const rest = afterPrefix.slice(endIdx + SUBAGENT_NAME_SUFFIX.length).replace(/^ +/, "");

    return {
        instructions: tagged ? `${tagPrefix}${rest}` : rest,
        sentence,
    };
}

export function hasNadiGuidelines(messages: readonly Message[]): boolean {
    return messages.some(
        (message) =>
            message.role === "system" &&
            message.sections !== undefined &&
            (typeof message.sections.guidelines === "string" ||
                typeof message.sections[EVAL_KEY] === "string"),
    );
}

/** Shared eligibility rule used by both `prompt.ts` and the wire wrapper. */
export function isSharedPromptCacheEligible(input: {
    enabled: boolean;
    provider: string | undefined;
    hasGuidelines: boolean;
    cacheRetention?: SimpleStreamOptions["cacheRetention"];
}): boolean {
    return (
        input.enabled &&
        input.cacheRetention !== "none" &&
        input.provider !== CLAUDE_CLI_PROVIDER &&
        input.hasGuidelines
    );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniqueSectionKey(used: ReadonlySet<string>, base: string): string {
    let candidate = base;

    while (used.has(candidate)) {
        candidate = `${candidate}_`;
    }

    return candidate;
}

type ReorderedSystem = {
    message: SystemMessage;
    /** Non-empty group texts (Profile, Skills, Project, Tail) whose `\n\n` join equals `getSystemMessageText(message)`. */
    blocks: string[];
    /** Full 4 group slots (may include empty strings) for APIs that target specific group boundaries. */
    groups: [string, string, string, string];
    preamble?: string;
    tools: readonly Tool[];
};

/** Reorder one system message's sections into the 4 cache-stability groups; returns undefined if it has no sections. */
export function reorderSystemMessage(message: SystemMessage): ReorderedSystem | undefined {
    const rawSections = message.sections;

    if (rawSections === undefined) {
        return undefined;
    }

    const active = new Map<string, string>();

    for (const [key, value] of Object.entries(rawSections)) {
        if (typeof value === "string" && value.length > 0) {
            active.set(key, value);
        }
    }

    if (active.size === 0) {
        return undefined;
    }

    const used = new Set<string>();
    const groupEntries: [
        [string, string][],
        [string, string][],
        [string, string][],
        [string, string][],
    ] = [[], [], [], []];

    const takeInto = (groupIdx: 0 | 1 | 2 | 3, keys: readonly string[]) => {
        for (const key of keys) {
            const value = active.get(key);

            if (value !== undefined) {
                used.add(key);
                groupEntries[groupIdx].push([key, value]);
            }
        }
    };

    takeInto(0, GROUP_1_KEYS);
    takeInto(1, GROUP_2_KEYS);

    let subagentSentence: string | undefined;

    for (const key of GROUP_3_KEYS) {
        const value = active.get(key);

        if (value === undefined) {
            continue;
        }

        used.add(key);

        if (key === "instructions") {
            const extracted = extractSubagentNameSentence(value);

            subagentSentence = extracted.sentence;

            if (extracted.instructions.length > 0) {
                groupEntries[2].push([key, extracted.instructions]);
            }
        } else {
            groupEntries[2].push([key, value]);
        }
    }

    takeInto(3, GROUP_4_KEYS);

    // Unlisted sections go in Tail, preserving their original relative order.
    for (const [key, value] of active) {
        if (!used.has(key)) {
            used.add(key);
            groupEntries[3].push([key, value]);
        }
    }

    if (subagentSentence !== undefined) {
        const key = uniqueSectionKey(used, "__nadi_spc_subagent__");

        used.add(key);
        groupEntries[3].push([key, subagentSentence]);
    }

    const plainContent = contentText(message.content);

    if (plainContent.length > 0) {
        // pi-ai renders `content` before `sections`; carry folded plain content as a trailing section.
        const key = uniqueSectionKey(used, "__nadi_spc_content__");

        used.add(key);
        groupEntries[3].push([key, plainContent]);
    }

    const nextSections: Record<string, string | null> = {};

    for (const group of groupEntries) {
        for (const [key, value] of group) {
            nextSections[key] = value;
        }
    }

    const groups: [string, string, string, string] = [
        groupEntries[0].map(([, v]) => v).join("\n\n"),
        groupEntries[1].map(([, v]) => v).join("\n\n"),
        groupEntries[2].map(([, v]) => v).join("\n\n"),
        groupEntries[3].map(([, v]) => v).join("\n\n"),
    ];
    const blocks = groups.filter((text) => text.length > 0);
    const nextMessage: SystemMessage = {
        ...message,
        content: "",
        sections: nextSections,
    };

    return {
        message: nextMessage,
        blocks,
        groups,
        preamble: active.get("preamble") ?? active.get(EVAL_KEY),
        tools: message.toolsAdded ?? [],
    };
}

function supportsMidConvoSystemMessages(model: Model<Api>): boolean {
    const compat = model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined;

    return compat?.supportsMidConvoSystemMessages === true;
}

function shapeTranscriptContext(
    model: Model<Api>,
    context: TranscriptContext,
): {
    context: TranscriptContext;
    reordered?: ReorderedSystem;
} {
    if (supportsMidConvoSystemMessages(model)) {
        const first = context.messages[0];

        if (first?.role !== "system") {
            return { context };
        }

        const reordered = reorderSystemMessage(first);

        if (reordered === undefined) {
            return { context };
        }

        return {
            context: {
                ...context,
                messages: [reordered.message, ...context.messages.slice(1)],
            } as TranscriptContext,
            reordered,
        };
    }

    const collapsed = getCurrentSystemMessage(context.messages);

    if (collapsed === undefined) {
        return { context };
    }

    const reordered = reorderSystemMessage(collapsed);

    if (reordered === undefined) {
        return { context };
    }

    const rest = context.messages.filter((message) => message.role !== "system");

    return {
        context: {
            ...context,
            messages: [reordered.message, ...rest],
        } as TranscriptContext,
        reordered,
    };
}

/** Deterministic shared cache key (`nw3:` + 60 hex) over model id, leading tools, and `preamble`. */
export function computeSharedPromptCacheKey(
    modelId: string,
    tools: readonly Tool[],
    preamble: string,
): string {
    const toolDecls = tools.map(toToolDeclaration);
    const digest = createHash("sha256")
        .update(JSON.stringify([modelId, toolDecls, preamble]))
        .digest("hex")
        .slice(0, 60);

    return `nw3:${digest}`;
}

function splitDeveloperInputItem(input: unknown, blocks: readonly string[]): unknown[] | undefined {
    if (!Array.isArray(input) || blocks.length <= 1) {
        return undefined;
    }

    const targetIndex = input.findIndex(
        (item) =>
            isPlainRecord(item) &&
            (item.role === "developer" || item.role === "system") &&
            typeof item.content === "string" &&
            (item.type === undefined || item.type === "message"),
    );

    if (targetIndex < 0) {
        return undefined;
    }

    const target = input[targetIndex] as Record<string, unknown>;

    // Only `developer` items split (local servers often accept a single `system` item).
    if (target.role !== "developer") {
        return undefined;
    }

    // Exact-join wire guard: leave untouched on any mismatch (surrogate sanitization, tool notices, etc.).
    if (target.content !== blocks.join("\n\n")) {
        return undefined;
    }

    return [
        ...input.slice(0, targetIndex),
        ...blocks.map((content) => ({ ...target, content })),
        ...input.slice(targetIndex + 1),
    ];
}

function countAnthropicCacheMarks(payload: Record<string, unknown>): number {
    let count = 0;

    const scanArray = (value: unknown) => {
        if (!Array.isArray(value)) {
            return;
        }

        for (const item of value) {
            if (!isPlainRecord(item)) {
                continue;
            }

            if (item.cache_control !== undefined) {
                count += 1;
            }

            if (Array.isArray(item.content)) {
                scanArray(item.content);
            }
        }
    };

    scanArray(payload.tools);
    scanArray(payload.system);
    scanArray(payload.messages);

    return count;
}

function shapeAnthropicSystem(
    payload: Record<string, unknown>,
    groups: readonly [string, string, string, string],
): unknown[] | undefined {
    const system = payload.system;

    if (!Array.isArray(system) || system.length === 0) {
        return undefined;
    }

    const prefix = [groups[0], groups[1]].filter((text) => text.length > 0).join("\n\n");
    const suffix = [groups[2], groups[3]].filter((text) => text.length > 0).join("\n\n");

    if (prefix.length === 0 || suffix.length === 0) {
        return undefined;
    }

    const fullText = `${prefix}\n\n${suffix}`;
    const targetIndex = system.findIndex(
        (block) => isPlainRecord(block) && block.type === "text" && block.text === fullText,
    );

    if (targetIndex < 0) {
        return undefined;
    }

    const target = system[targetIndex] as Record<string, unknown>;
    const mark = isPlainRecord(target.cache_control) ? target.cache_control : { type: "ephemeral" };
    let moveIdentityIndex = -1;

    if (countAnthropicCacheMarks(payload) >= MAX_ANTHROPIC_CACHE_MARKS) {
        moveIdentityIndex = system.findIndex(
            (block, index) =>
                index !== targetIndex &&
                isPlainRecord(block) &&
                block.type === "text" &&
                typeof block.text === "string" &&
                block.text.startsWith(CLAUDE_CODE_IDENTITY_PREFIX) &&
                block.cache_control !== undefined,
        );

        // Never add a 5th cache mark if no short Claude Code identity mark can be moved.
        if (moveIdentityIndex < 0) {
            return undefined;
        }
    }

    const nextSystem: unknown[] = [];

    for (let index = 0; index < system.length; index++) {
        const block = system[index];

        if (index === moveIdentityIndex && isPlainRecord(block)) {
            const { cache_control: _dropped, ...withoutMark } = block;

            nextSystem.push(withoutMark);
            continue;
        }

        if (index === targetIndex) {
            nextSystem.push({ type: "text", text: prefix, cache_control: mark });
            nextSystem.push({ ...target, text: suffix });
            continue;
        }

        nextSystem.push(block);
    }

    return nextSystem;
}

/** Wrap `models.streamSimple` in place for shared prompt-cache ordering, splitting, and key reuse. */
export function installSharedPromptCache(
    models: { streamSimple: StreamSimple },
    isEnabled: (session?: string) => boolean,
): void {
    const underlying = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        const eligible = isSharedPromptCacheEligible({
            enabled: isEnabled(options?.sessionId),
            provider: model.provider,
            cacheRetention: options?.cacheRetention,
            hasGuidelines: hasNadiGuidelines(context.messages),
        });

        if (!eligible) {
            return underlying(model, context, options);
        }

        const { context: shapedContext, reordered } = shapeTranscriptContext(model, context);
        const canSplit = RESPONSES_SPLIT_APIS.has(model.api);
        const isAnthropic = model.api === ANTHROPIC_API;
        const sharedKey =
            OPENAI_KEY_APIS.has(model.api) &&
            reordered?.preamble !== undefined &&
            reordered.preamble !== ""
                ? computeSharedPromptCacheKey(model.id, reordered.tools, reordered.preamble)
                : undefined;

        if (!canSplit && !isAnthropic && sharedKey === undefined) {
            return underlying(model, shapedContext, options);
        }

        const callerOnPayload = options?.onPayload;

        return underlying(model, shapedContext, {
            ...options,
            onPayload: async (payload, payloadModel) => {
                const base =
                    callerOnPayload !== undefined
                        ? ((await callerOnPayload(payload, payloadModel)) ?? payload)
                        : payload;

                if (!isPlainRecord(base)) {
                    return base;
                }

                let next = base;

                if (canSplit && reordered !== undefined) {
                    const splitInput = splitDeveloperInputItem(next.input, reordered.blocks);

                    if (splitInput !== undefined) {
                        next = { ...next, input: splitInput };
                    }
                }

                if (isAnthropic && reordered !== undefined) {
                    const nextSystem = shapeAnthropicSystem(next, reordered.groups);

                    if (nextSystem !== undefined) {
                        next = { ...next, system: nextSystem };
                    }
                }

                if (
                    sharedKey !== undefined &&
                    typeof next.prompt_cache_key === "string" &&
                    next.prompt_cache_key !== "" &&
                    sharedKey !== next.prompt_cache_key
                ) {
                    next = { ...next, prompt_cache_key: sharedKey };
                }

                return next;
            },
        });
    };
}
