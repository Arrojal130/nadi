/**
 * Sort skills into categories with the owner's classifier (`host.classify`), from each skill's name, description and
 * current folder only: never its body. Skills go in chunks of 20, one `choice` question each, plus an optional `bool`
 * "router" question; a chunk the classifier cannot answer comes back as pending rows. Used by CL2's dry run
 * (`extensions/nadi-classify.ts`) and by Organize skills (`extensions/nadi-skill-organize.ts`).
 */
import type { ClassifierChoiceAnswer, ClassifierQuestion } from "@earendil-works/pi-ai";
import type {
    ClassifyPending,
    ClassifyRequest,
    ClassifyResult,
} from "../function-models/classify.ts";

export const OTHER = "other";
/** Below this probability, or for `other`, a row is flagged for the owner. */
export const SURE = 0.6;
/** At or above this p(router), a skill is suggested as a router. */
export const ROUTER_SURE = 0.7;
const SORT_CHUNK = 20;
/** These end the whole run: the rest of the chunks are not asked. */
const STOPS: readonly ClassifyPending[] = ["unconfigured", "paused", "over-cap"];

/** Hermes' bundled skill categories, with a line each that the classifier judges by. */
export const HERMES_CATEGORIES: Record<string, string> = {
    apple: "Apple apps and services: Notes, Reminders, iMessage, macOS.",
    "autonomous-ai-agents": "Running or coordinating other AI agents and their harnesses.",
    creative: "Making images, video, music, design or other creative work.",
    devops: "Servers, deployment, containers, infrastructure and operations.",
    email: "Reading, writing and managing email.",
    media: "Handling audio, video, podcasts and other media files.",
    "note-taking": "Notes, knowledge bases and personal wikis.",
    productivity: "Planning, tasks, calendars and getting work organised.",
    research: "Finding, reading and summarising sources and papers.",
    "social-media": "Posting to and reading social networks.",
    "software-development": "Writing, testing, reviewing and debugging code.",
    web: "Browsing, scraping and using websites and web APIs.",
    [OTHER]: "None of the other categories fits well.",
};

const ROUTER_QUESTION = {
    true: "It mainly sends the reader to other skills: an index or router of skills.",
    false: "It does the work itself.",
};

export type SortSkill = { skill: string; folder: string; description: string };

export type SortRow = {
    skill: string;
    folder: string;
    category?: string;
    p?: number;
    runnerUp?: string;
    flag?: string;
    /** p(router), when the router question was asked and answered. */
    router?: number;
    pending?: ClassifyPending;
};

type Classify = (request: ClassifyRequest, signal?: AbortSignal) => Promise<ClassifyResult>;

function rowFor(answer: ClassifierChoiceAnswer, row: SortRow): SortRow {
    const ranked = Object.entries(answer.probabilities).sort(([, left], [, right]) => right - left);
    const runnerUp = ranked.find(([name]) => name !== answer.choice)?.[0];
    const p = answer.probabilities[answer.choice] ?? answer.confidence;
    const unsure = p < SURE || answer.choice === OTHER;

    return {
        ...row,
        category: answer.choice,
        p,
        runnerUp,
        flag: unsure ? (answer.choice === OTHER ? "other" : `p < ${SURE}`) : undefined,
    };
}

function categoryQuestion(skill: string, criteria: Record<string, string>): ClassifierQuestion {
    return {
        type: "choice",
        instructions: `Which category does the skill "${skill}" belong in? Judge by its name and description in the state.`,
        criteria,
    };
}

function routerQuestion(skill: string): ClassifierQuestion {
    return {
        type: "bool",
        instructions: `Does the skill "${skill}" mainly send the reader to other skills rather than do the work itself? Judge by its name and description in the state.`,
        criteria: ROUTER_QUESTION,
    };
}

/**
 * One row per skill, in the order given. `criteria` maps each category id (with `other`) to the line the classifier
 * judges by. With `router`, each skill also gets the router question (2 questions per skill, 40 per chunk).
 */
export async function sortSkills(
    classify: Classify,
    skills: readonly SortSkill[],
    criteria: Record<string, string>,
    options: { router?: boolean; signal?: AbortSignal } = {},
): Promise<{ rows: SortRow[]; model?: string }> {
    const rows: SortRow[] = [];
    let model: string | undefined;
    let stopped: ClassifyPending | undefined;

    for (let start = 0; start < skills.length; start += SORT_CHUNK) {
        const chunk = skills.slice(start, start + SORT_CHUNK);
        const base = chunk.map(({ skill, folder }): SortRow => ({ skill, folder }));

        if (stopped !== undefined) {
            rows.push(...base.map((row) => ({ ...row, pending: stopped })));
            continue;
        }

        options.signal?.throwIfAborted();
        const state = {
            skills: Object.fromEntries(
                chunk.map(({ skill, folder, description }) => [skill, { description, folder }]),
            ),
        };
        const questions: Record<string, ClassifierQuestion> = {};

        chunk.forEach(({ skill }, index) => {
            questions[`s${index}`] = categoryQuestion(skill, criteria);

            if (options.router === true) {
                questions[`r${index}`] = routerQuestion(skill);
            }
        });

        const result = await classify({ purpose: "skill-sort", state, questions }, options.signal);

        if (result.status === "pending") {
            rows.push(...base.map((row) => ({ ...row, pending: result.reason })));

            if (STOPS.includes(result.reason)) {
                stopped = result.reason;
            }

            continue;
        }

        model = result.model;
        base.forEach((row, index) => {
            const answer = result.answers[`s${index}`];

            if (answer?.type !== "choice" || result.refused.includes(`s${index}`)) {
                rows.push({ ...row, pending: "refused" });

                return;
            }

            const router = result.answers[`r${index}`];

            rows.push({
                ...rowFor(answer, row),
                ...(router?.type === "bool" ? { router: router.probability } : {}),
            });
        });
    }

    return { rows, model };
}
