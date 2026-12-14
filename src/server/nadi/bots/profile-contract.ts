// What a bot Om makes must say about itself: four sections it cannot skip, three it may add. The server writes the
// headings, so every bot file reads the same way, in Nadi and in other harnesses.
import { createHash } from "node:crypto";
import { HttpError } from "../../runtime/errors.ts";

export const REQUIRED_SECTIONS = [
    ["mission", "Mission and boundaries", "what it is for, what it never does, where its job ends"],
    ["method", "Method", "how it works: steps, sources and tools it relies on, the checks it runs"],
    ["delivery", "Delivery", "what it hands back, in what shape, and what done means"],
    ["authority", "Authority", "what it decides or does alone, and when it stops and asks"],
] as const;

export const OPTIONAL_SECTIONS = [
    ["sources", "Sources", "where it looks first and what it trusts"],
    ["failureModes", "Failure modes", "the mistakes to avoid in this kind of work"],
    ["extra", "More", "anything else it must know"],
] as const;

type Key = (typeof REQUIRED_SECTIONS)[number][0] | (typeof OPTIONAL_SECTIONS)[number][0];
export type BotProfileSections = Partial<Record<Key, string>>;

/** One sentence is the least a required section says. */
const MIN_CHARS = 40;

export const PROFILE_CONTRACT = [
    "profile (required to create): four sections the bot cannot work without, in its own words, each at least a full sentence:",
    ...REQUIRED_SECTIONS.map(([key, , what]) => `- ${key}: ${what}`),
    "Optional: " + OPTIONAL_SECTIONS.map(([key, , what]) => `${key} (${what})`).join("; ") + ".",
    "Make a reusable bot for a kind of work (Designer, not 'Website audit'): put this task's specifics in the brief you send it, not in its profile. Make a task-only bot only when the work is clearly one-off; ask only if unsure.",
    "Keep it generic: no personal facts about the owner (they live in memory). Equip it for the role: give it the skills and tools its method needs, and say how to use them.",
].join("\n");

/** The bot's instructions from its profile, under fixed headings; `instructions` given loose becomes More. */
export function renderProfile(
    profile: BotProfileSections | undefined,
    instructions?: string,
): { body: string; missingOptional: string[] } {
    const given = { ...profile };

    if (instructions?.trim()) {
        given.extra = [given.extra?.trim(), instructions.trim()].filter(Boolean).join("\n\n");
    }

    const thin = REQUIRED_SECTIONS.filter(
        ([key]) => (given[key]?.trim().length ?? 0) < MIN_CHARS,
    ).map(([key]) => key);

    if (thin.length > 0) {
        throw new HttpError(
            400,
            `The bot's profile is missing or too thin in: ${thin.join(", ")}. Nothing was made.\n${PROFILE_CONTRACT}`,
        );
    }

    const sections = [...REQUIRED_SECTIONS, ...OPTIONAL_SECTIONS].flatMap(([key, heading]) => {
        const text = given[key]?.trim();

        return text ? [`## ${heading}\n\n${text}`] : [];
    });

    return {
        body: sections.join("\n\n"),
        missingOptional: OPTIONAL_SECTIONS.filter(([key]) => !given[key]?.trim()).map(
            ([key]) => key,
        ),
    };
}

/** Short hash of the rendered profile, for an approval card to bind what the owner saw. */
export function profileDigest(body: string): string {
    return createHash("sha256").update(body).digest("hex").slice(0, 16);
}
