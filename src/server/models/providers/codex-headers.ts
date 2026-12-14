/**
 * Suppress Pi's default `originator: pi` header on `openai-codex-responses` requests unless the model or caller
 * explicitly sets one. OpenAI's ChatGPT Codex backend rejects newer models (such as `gpt-6.2-*`) when `originator` is
 * sent without a Codex CLI `version` header; omitting `originator` (via pi-ai's `null` header-suppression contract)
 * avoids inventing a client version while matching bare Codex backend requests.
 */
import type {
    Api,
    AssistantMessageEventStream,
    Model,
    ProviderHeaders,
    SimpleStreamOptions,
    TranscriptContext,
} from "@earendil-works/pi-ai";

type StreamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

function hasOriginator(headers: ProviderHeaders | Record<string, string> | undefined): boolean {
    if (headers === undefined) {
        return false;
    }

    return Object.keys(headers).some((key) => key.toLowerCase() === "originator");
}

/** Wrap `models.streamSimple` in place so `openai-codex-responses` omits Pi's default `originator` header. */
export function stripCodexOriginator(models: { streamSimple: StreamSimple }): void {
    const underlying = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        if (
            model.api !== "openai-codex-responses" ||
            hasOriginator(model.headers) ||
            hasOriginator(options?.headers)
        ) {
            return underlying(model, context, options);
        }

        return underlying(model, context, {
            ...options,
            headers: {
                ...options?.headers,
                originator: null,
            },
        });
    };
}
