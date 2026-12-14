// NH-1 changes the built-in filenames, not saved bot selectors or registered extension names.
const renamed = new Map([
    ["noid-classify.ts", "nadi-classify.ts"],
    ["noid-evals.ts", "nadi-evals.ts"],
    ["noid-external-history.ts", "nadi-external-history.ts"],
    ["noid-feedback.ts", "nadi-feedback.ts"],
    ["noid-mcp.ts", "nadi-mcp.ts"],
    ["noid-skill-organize.ts", "nadi-skill-organize.ts"],
    ["noid-tools-ui.ts", "nadi-tools-ui.ts"],
    ["noid-transcription.ts", "nadi-transcription.ts"],
    ["noid-vision.ts", "nadi-vision.ts"],
]);
const legacyFile = new Map(Array.from(renamed, ([old, target]) => [target, old]));

// Neither an old grant nor a renamed built-in's grant can ever apply to a same-name drop-in.
export const RESERVED_RENAMED_FILES: ReadonlySet<string> = new Set([
    ...renamed.keys(),
    ...renamed.values(),
]);

/** Stable policy identity for generated tool groups, independently of the physical entry file. */
export function pluginPolicyFile(file: string): string {
    return legacyFile.get(file) ?? file;
}

const choiceFields = ["enabledExtensions", "disabledExtensions"] as const;

type Choices = Partial<Record<(typeof choiceFields)[number], string[]>>;

export function readExtensionChoices(raw: unknown): Choices {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new Error("Expected a config JSON object.");
    }

    const choices: Choices = {};

    for (const field of choiceFields) {
        const list: unknown = (raw as Record<string, unknown>)[field];

        if (list === undefined) {
            continue;
        }

        if (!Array.isArray(list) || !list.every((entry) => typeof entry === "string")) {
            throw new Error(`${field} must be a list of module names.`);
        }

        choices[field] = list;
    }

    return choices;
}

function memberships(choices: Choices) {
    const enabled = new Set(choices.enabledExtensions);
    const disabled = new Set(choices.disabledExtensions);

    return {
        has: (file: string) => enabled.has(file) || disabled.has(file),
        contradictory: (file: string) => enabled.has(file) && disabled.has(file),
    };
}

/** Use only on the stopped, not-yet-upgraded config: any target entry may belong to a drop-in. */
export function preUpgradeExtensionConflicts(choices: Choices): string[] {
    const stored = memberships(choices);

    return Array.from(renamed)
        .filter(([old, target]) => stored.has(target) || stored.contradictory(old))
        .map(([, target]) => target);
}

/** Startup cannot infer provenance from target-only entries. The stopped preflight is required before upgrade. */
export function migrateExtensionChoices(choices: Choices): Choices {
    const stored = memberships(choices);

    for (const [old, target] of renamed) {
        if (
            stored.contradictory(old) ||
            stored.contradictory(target) ||
            (stored.has(old) && stored.has(target))
        ) {
            throw new Error(
                `Conflicting choices for ${target}. Resolve them in the stopped upgrade preflight.`,
            );
        }
    }

    const updates: Choices = {};

    for (const field of choiceFields) {
        const list = choices[field];

        if (list?.some((file) => renamed.has(file))) {
            updates[field] = list.map((file) => renamed.get(file) ?? file);
        }
    }

    return updates;
}
