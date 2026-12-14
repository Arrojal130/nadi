// Setup step 1 suggestions: same provider only, never over the owner's choices.
import assert from "node:assert/strict";
import { test } from "node:test";

type Model = {
    provider: string;
    id: string;
    images?: boolean;
    recent?: true;
    signIn?: true;
};
type Values = Record<string, unknown>;
const presets = (await import(
    new URL("../../../web/onboarding/model-presets.js", import.meta.url).href
)) as {
    suggestFunctionModels: (args: {
        primary?: Model;
        models: Model[];
        imageProviders?: { id: string; name: string; models: string[] }[];
    }) => Values | undefined;
    savedFunctionModels: (server: Values | undefined) => Values;
    savedChoices: (server: Values | undefined) => Set<string>;
    applySuggestions: (
        current: Values,
        suggestions: Values | undefined,
        touched: Set<string>,
    ) => Values;
    subagentModelsChanged: (next: string[], saved?: string[], dirty?: boolean) => boolean;
    isListedImageModel: (
        imageProviders: { id: string; models: string[] }[] | undefined,
        spec: string,
    ) => boolean;
    reconcileServerValues: (
        current: Values,
        server: Values | undefined,
        dirty: Set<string>,
    ) => Values;
};

const models: Model[] = [
    { provider: "acme", id: "acme-pro-3", recent: true },
    { provider: "acme", id: "acme-mini-3", recent: true },
    { provider: "acme", id: "acme-pro-2" },
    { provider: "acme", id: "acme-mini-2" },
    { provider: "other", id: "other-flash-9", images: true, recent: true },
    { provider: "other", id: "other-vision-9", images: true, recent: true },
    { provider: "seer", id: "seer-max", recent: true },
    { provider: "seer", id: "seer-eye-lite", images: true, recent: true },
    { provider: "seer", id: "seer-gemini", recent: true },
];
const imageProviders = [
    { id: "other", name: "Other", models: ["other-image-1"] },
    { id: "seer", name: "Seer", models: ["seer-paint"] },
];

test("suggestions stay with the primary's provider and leave unmatched fields unset", () => {
    const acme = presets.suggestFunctionModels({ primary: models[0], models, imageProviders });

    assert.deepEqual(acme, {
        titleModel: "acme/acme-mini-3",
        compactionModel: "acme/acme-mini-3",
        // No acme model reads images, and acme generates none: never borrowed from "other".
        visionModel: "",
        imageModel: "",
        subagentModels: ["acme/acme-pro-3", "acme/acme-mini-3"],
    });

    const seer = presets.suggestFunctionModels({ primary: models[6], models, imageProviders });

    assert.equal(seer?.titleModel, "seer/seer-eye-lite");
    assert.equal(seer?.visionModel, "seer/seer-eye-lite");
    // An image-reading model is not an image generator: only the server's list counts.
    assert.equal(seer?.imageModel, "seer/seer-paint");
    assert.deepEqual(seer?.subagentModels, [
        "seer/seer-max",
        "seer/seer-eye-lite",
        "seer/seer-gemini",
    ]);

    // A primary that reads images needs no separate vision model; "gemini" is not a light "mini".
    const other = presets.suggestFunctionModels({ primary: models[5], models, imageProviders });

    assert.equal(other?.visionModel, "");
    assert.equal(other?.titleModel, "other/other-flash-9");
    assert.equal(presets.suggestFunctionModels({ primary: undefined, models }), undefined);

    // A lone model: title falls back to the default, no subagent list of one.
    const lone = presets.suggestFunctionModels({ primary: models[6], models: [models[6]!] });

    assert.equal(lone?.titleModel, "");
    assert.deepEqual(lone?.subagentModels, []);
});

test("saved and touched fields are never replaced, and only changed subagent lists are saved", () => {
    const server = {
        titleModel: "acme/acme-pro-2",
        compactionModel: null,
        imageModel: "other/other-image-1",
        subagentModels: ["acme/acme-pro-2"],
    };
    const current = presets.savedFunctionModels(server);
    const touched = presets.savedChoices(server);
    const suggestions = presets.suggestFunctionModels({
        primary: models[0],
        models,
        imageProviders,
    })!;

    assert.deepEqual([...touched].sort(), ["imageModel", "subagentModels", "titleModel"]);
    touched.add("visionModel");
    const next = presets.applySuggestions(
        { ...current, visionModel: "__off__" },
        suggestions,
        touched,
    );

    assert.equal(next.titleModel, "acme/acme-pro-2");
    assert.equal(next.imageModel, "other/other-image-1");
    assert.deepEqual(next.subagentModels, ["acme/acme-pro-2"]);
    assert.equal(next.visionModel, "__off__");
    assert.equal(next.compactionModel, "acme/acme-mini-3");
    assert.equal(presets.applySuggestions(next, suggestions, touched), next);

    assert.equal(presets.subagentModelsChanged(["acme/acme-pro-2"], ["acme/acme-pro-2"]), false);
    assert.equal(presets.subagentModelsChanged([], undefined), false);
    assert.equal(presets.subagentModelsChanged(["acme/acme-pro-3"], []), true);
    assert.equal(presets.subagentModelsChanged(["acme/acme-pro-3"], [], false), false);
});

test("re-run title off, disconnected image models, and cross-tab subagent updates stay safe", () => {
    // Re-opening setup with a saved default and titleModel: null keeps titles Off.
    const rerun = presets.savedFunctionModels({
        defaultModel: { provider: "acme", modelId: "acme-pro-3" },
        titleModel: null,
        subagentModels: ["acme/acme-pro-3"],
    });

    assert.equal(rerun.titleModel, "__off__");
    assert.equal(
        presets
            .savedChoices({
                defaultModel: { provider: "acme", modelId: "acme-pro-3" },
                titleModel: null,
            })
            .has("titleModel"),
        true,
    );

    // Image model validation catches disconnected providers before sending.
    assert.equal(presets.isListedImageModel(imageProviders, "seer/seer-paint"), true);
    assert.equal(presets.isListedImageModel(imageProviders, "acme/acme-paint"), false);
    assert.equal(presets.isListedImageModel([], "seer/seer-paint"), false);

    // Another tab removing a subagent model reconciles into untouched fields instead of clobbering.
    const dirty = new Set(["compactionModel"]);
    const mounted = { ...rerun, compactionModel: "acme/acme-mini-3" };
    const updatedServer = {
        defaultModel: { provider: "acme", modelId: "acme-pro-3" },
        titleModel: null,
        compactionModel: null,
        subagentModels: [],
    };
    const reconciled = presets.reconcileServerValues(mounted, updatedServer, dirty);

    assert.deepEqual(reconciled.subagentModels, []);
    assert.equal(reconciled.compactionModel, "acme/acme-mini-3");
});
