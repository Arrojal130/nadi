import assert from "node:assert/strict";
import { createProvider, type ProviderClassifier } from "@earendil-works/pi-ai";

export const source = `return {
    kind: "classify", state: {sample: "synthetic"}, questions: {priority: "Is this urgent?"},
    yes: {kind:"report", reason:"urgent", text:"synthetic report"},
    no: {kind:"skip", reason:"not urgent"}
};`;

export const modelId = "classifier-fixture";
export const paid = { dispatches: 1, tokens: 11, cost: 0.01 };
export const free = { dispatches: 0, tokens: 0, cost: 0 };
const cost = { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0 };

export const usage = {
    input: 10,
    output: 1,
    totalTokens: 11,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { ...cost, total: 0.01 },
};

export function fakeClassifier() {
    const calls: string[][] = [];
    const fake = {
        calls,
        refuse: "",
        fail: false,
        before: undefined as ((signal: AbortSignal) => Promise<unknown>) | undefined,
    };

    const classify: ProviderClassifier["classify"] = async (model, input, options) => {
        const names = Object.keys(input.questions);

        calls.push(names);
        assert.deepEqual(input.state, { sample: "synthetic" });
        await fake.before?.(options!.signal!);
        const refused = names.includes(fake.refuse);
        const base = {
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
        };

        if (refused || fake.fail) {
            return {
                ...base,
                stopReason: "error",
                answers: {},
                ...(fake.fail ? {} : { usage }),
                errorMessage: refused
                    ? "refused to answer; PRIVATE_PROVIDER_TEXT"
                    : "PRIVATE_PROVIDER_TEXT",
            };
        }

        const answers = Object.fromEntries(
            names.map((name) => [name, { type: "bool" as const, probability: 0.9 }]),
        );

        return { ...base, stopReason: "stop", answers, usage };
    };

    const provider = createProvider({
        id: modelId,
        auth: { apiKey: { name: modelId, resolve: async () => ({ auth: {} }) } },
        classifiers: { "openai-decisions": { classify } },
        models: [
            {
                id: "local-fake",
                name: "Fixture",
                provider: modelId,
                baseUrl: "http://127.0.0.1:1",
                api: "openai-decisions",
                type: "classifier",
                contextWindow: 8192,
                cost,
                input: ["text"],
            },
        ],
    });

    return { fake, provider };
}
