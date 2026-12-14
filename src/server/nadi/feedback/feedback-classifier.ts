import { sanitizeFeedbackText } from "./feedback-redact.ts";

export type FeedbackRoute = "direct" | "codemode" | "unknown";

type FeedbackEvidence = Readonly<{
    tool: string;
    error: string;
    context: string;
    sessionId: string;
    fieldNames: readonly string[];
}>;

/** Only redacted prose, schema-approved names and verified/host-derived metadata cross this interface. */
export type SanitizedFeedbackInput = FeedbackEvidence &
    (
        | { readonly manual: true; readonly verifiedCall: false; readonly route: FeedbackRoute }
        | {
              readonly manual: false;
              readonly verifiedCall: true;
              readonly route: Exclude<FeedbackRoute, "unknown">;
              readonly callId: string;
          }
    );

export type FeedbackVerdict = { verdict: "corregir" | "no_corregir"; reason: string };
export type FeedbackClassifier = (
    input: SanitizedFeedbackInput,
    signal: AbortSignal,
) => Promise<FeedbackVerdict | undefined>;

export type FeedbackClassification =
    | { status: "pending"; reason?: "classifier unavailable" }
    | ({ status: "classified" } & FeedbackVerdict);

export async function classifyFeedback(
    classifier: FeedbackClassifier,
    input: SanitizedFeedbackInput,
): Promise<FeedbackClassification> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        const deadline = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => {
                resolve(undefined);
                controller.abort();
            }, 1_000);
        });
        const result = await Promise.race([classifier(input, controller.signal), deadline]);
        const verdict = result?.verdict;

        if (
            (verdict === "corregir" || verdict === "no_corregir") &&
            typeof result?.reason === "string"
        ) {
            const reason = sanitizeFeedbackText(result.reason, 300).trim();

            if (reason && reason !== "[REDACTED]") {
                return { status: "classified", verdict, reason };
            }
        }
    } catch {
        // A classifier's error may quote evidence or credentials. Never return or store it.
    } finally {
        clearTimeout(timer);
    }

    return { status: "pending", reason: "classifier unavailable" };
}
