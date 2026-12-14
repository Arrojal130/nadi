// Setup step 1: same-provider suggestions for the function models (pure; onboarding.js applies them).

/** Names that mark a provider's fast, light models (title and compaction picks). */
const LIGHT =
    /(?:^|[-_./])(?:mini|nano|lite|light|flash|haiku|small|fast|spark|instant|air)(?=$|[-_.\d])/i;
/** At most this many models offered to subagents: the primary, a light one, one more. */
const MAX_SUBAGENTS = 3;

export const PRESET_FIELDS = ["titleModel", "compactionModel", "visionModel", "imageModel"];

const specOf = (model) => `${model.provider}/${model.id}`;

/** Usable models of the primary's provider, current ones first. */
function ownModels(models, primary) {
    const own = models.filter((model) => !model.signIn && model.provider === primary.provider);

    return [...own.filter((model) => model.recent), ...own.filter((model) => !model.recent)];
}

function lightModel(own, primary) {
    return own.find((model) => specOf(model) !== specOf(primary) && LIGHT.test(model.id));
}

/** Empty when the primary reads images itself or its provider has no model that does: never another provider. */
function visionModel(own, primary) {
    if (primary.images === true) {
        return "";
    }

    const found = own.find((model) => model.images === true);

    return found ? specOf(found) : "";
}

/** Only a model the server lists as an image generator for this provider (`images` means it reads them). */
function imageModel(imageProviders, provider) {
    const entry = (imageProviders ?? []).find(({ id }) => id === provider);
    const first = entry?.models?.[0];

    return first ? `${provider}/${first}` : "";
}

function subagentModels(own, primary, light) {
    const picks = [primary, light, ...own.filter((model) => model.recent)].filter(Boolean);
    const specs = [...new Set(picks.map(specOf))].slice(0, MAX_SUBAGENTS);

    return specs.length >= 2 ? specs : [];
}

/** What step 1 suggests for `primary` (a usable model summary), all from its provider; "" leaves a field unset. */
export function suggestFunctionModels({ primary, models, imageProviders }) {
    if (!primary) {
        return undefined;
    }

    const own = ownModels(models ?? [], primary);
    const light = lightModel(own, primary);

    return {
        titleModel: light ? specOf(light) : "",
        compactionModel: light ? specOf(light) : "",
        visionModel: visionModel(own, primary),
        imageModel: imageModel(imageProviders, primary.provider),
        subagentModels: subagentModels(own, primary, light),
    };
}

/** True when `spec` (`provider/id`) is currently listed as an image generator in `imageProviders`. */
export function isListedImageModel(imageProviders, spec) {
    if (!spec) {
        return false;
    }

    const slash = spec.indexOf("/");

    if (slash <= 0) {
        return false;
    }

    const provider = spec.slice(0, slash);
    const id = spec.slice(slash + 1);

    return (imageProviders ?? []).some(
        (entry) =>
            entry?.id === provider && Array.isArray(entry.models) && entry.models.includes(id),
    );
}

/** Function models as saved on the server: the starting values of step 1. */
export function savedFunctionModels(server) {
    const titleOff = Boolean(server?.defaultModel) && server?.titleModel === null;

    return {
        titleModel: titleOff ? "__off__" : (server?.titleModel ?? ""),
        compactionModel: server?.compactionModel ?? "",
        visionModel: server?.visionModel ?? "",
        imageModel: server?.imageModel ?? "",
        subagentModels: Array.isArray(server?.subagentModels) ? [...server.subagentModels] : [],
    };
}

/** Fields the owner already chose (a saved value): suggestions never replace them. */
export function savedChoices(server) {
    const saved = savedFunctionModels(server);
    const chosen = new Set(PRESET_FIELDS.filter((field) => saved[field] !== ""));

    if (saved.subagentModels.length > 0) {
        chosen.add("subagentModels");
    }

    return chosen;
}

/** `current` with each field the owner has not touched set to its suggestion; `current` itself when nothing changes. */
export function applySuggestions(current, suggestions, touched) {
    if (!suggestions) {
        return current;
    }

    const fields = [...PRESET_FIELDS, "subagentModels"].filter(
        (field) =>
            !touched.has(field) &&
            JSON.stringify(current[field]) !== JSON.stringify(suggestions[field]),
    );

    return fields.length === 0
        ? current
        : { ...current, ...Object.fromEntries(fields.map((field) => [field, suggestions[field]])) };
}

/** Reconcile untouched fields with a fresh server snapshot so another tab's changes are never clobbered. */
export function reconcileServerValues(current, server, dirty) {
    const fresh = savedFunctionModels(server);
    const fields = [...PRESET_FIELDS, "subagentModels"].filter(
        (field) =>
            !dirty.has(field) && JSON.stringify(current[field]) !== JSON.stringify(fresh[field]),
    );

    return fields.length === 0
        ? current
        : { ...current, ...Object.fromEntries(fields.map((field) => [field, fresh[field]])) };
}

/** Whether step 1 must save the subagent list (on its own request: the batch refuses it). */
export function subagentModelsChanged(next, saved, dirty = true) {
    return dirty === true && JSON.stringify(next ?? []) !== JSON.stringify(saved ?? []);
}
