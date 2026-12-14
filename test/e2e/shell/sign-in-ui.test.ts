import { until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";

type Interaction = {
    prompt(prompt: Record<string, unknown>): Promise<string>;
};

/** A subscription whose sign-in asks two questions, one after the other. */
const stepped = {
    ...fauxProvider({ provider: "stepped", models: [{ id: "stepped-1" }] }).provider,
    name: "Stepped",
    auth: {
        oauth: {
            name: "Stepped",
            loginLabel: "Sign in with Stepped",
            login: async (interaction: Interaction) => {
                await interaction.prompt({
                    type: "select",
                    message: "How do you sign in?",
                    options: [{ id: "code", label: "With a code" }],
                });
                const code = await interaction.prompt({ type: "text", message: "Paste the code" });

                return {
                    type: "oauth",
                    access: code,
                    refresh: "r",
                    expires: Date.now() + 3_600_000,
                };
            },
            refresh: async (credential: OAuthCredential) => credential,
            toAuth: async (credential: OAuthCredential) => ({ apiKey: credential.access }),
        },
    },
};

const ui = uiFixture({
    open: {
        mainBot: true,
        configureModels: (models) => {
            models.registerNativeProvider(stepped as never);
        },
    },
});
const { inPage } = ui;

/** Wait until a script in the page returns true. */
const see = (script: string, what: string) =>
    until(async () => (await inPage<boolean>(script)) === true, what);

/** The sign-in dialog of a provider, by its name (the Providers sheet's, not its id). */
const dialog = (name: string) => `section[aria-label="Sign in: ${name}"]`;

/** What went wrong in the page: errors thrown, and error notices. */
const problems = () =>
    inPage<string[]>(`
        const { store } = await import("/sessions/stream/store.js");

        return JSON.stringify([
            ...window.pageErrors,
            ...store.state.notices.filter((notice) => notice.level === "error").map((notice) => notice.message),
        ]);
    `);

/**
 * Open the app as the owner, at phone size, with the Providers sheet searched down to `provider`. Replies to answers
 * come back late, as on a slow network: only once the server's next word about that sign-in arrived.
 */
async function providers(provider: string): Promise<void> {
    const { base, page } = ui;

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/`);
    await see(
        `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.me?.role === "owner")`,
        "signed in",
    );
    // The store first, on its own: awaited in the same script as what follows, its import was sometimes collected
    // ("Promise was collected") on a page still settling in, and the test failed before it began.
    await page.evaluate(
        `window.signInStore = await import("/sessions/stream/store.js"); return "true";`,
    );
    await page.evaluate(`
        const { openSheet, store } = window.signInStore;

        window.pageErrors = [];
        addEventListener("error", (event) => window.pageErrors.push(String(event.message)));

        const fetched = window.fetch;

        window.fetch = async (input, init) => {
            const response = await fetched(input, init);
            const answer = /^\\/api\\/auth\\/([^/]+)\\/([^/]+)$/.exec(String(input));

            if (answer !== null && answer[2] !== "cancel") {
                const [, flowId, promptId] = answer;
                const movedOn = () => {
                    const auth = store.state.auth;

                    return auth?.flowId !== flowId || auth.done || auth.prompt?.id !== promptId;
                };
                const started = Date.now();

                while (!movedOn() && Date.now() - started < 5000) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
            }

            return response;
        };

        openSheet({ type: "providers" });

        return "true";
    `);
    await see(
        `return JSON.stringify(document.querySelector('input[placeholder="Search providers"]') !== null && document.querySelectorAll(".provider").length > 1)`,
        "the providers",
    );
    await page.type({ selector: 'input[placeholder="Search providers"]' }, provider);
    await see(
        `return JSON.stringify(document.querySelectorAll(".provider").length === 1)`,
        `${provider} alone`,
    );
}

/** Answer the dialog's question with `value`, by its field and Continue. */
async function answer(name: string, value: string): Promise<void> {
    const { page } = ui;

    await see(
        `return JSON.stringify(document.querySelector('${dialog(name)} .field input') !== null)`,
        "the question",
    );
    await page.type({ selector: `${dialog(name)} .field input` }, value);
    await page.click({ label: "Continue" });
}

/** Wait until the page has had every event the server sent so far: a notice sent now comes after them. */
async function caughtUp(): Promise<void> {
    const word = `caught up ${String(Date.now())}`;

    // Past what was sent within the same turn of the server's loop.
    await new Promise((resolve) => setTimeout(resolve, 0));
    ui.app.notice("info", word);
    await see(
        `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.notices.some((notice) => notice.message === ${JSON.stringify(word)}))`,
        "the page caught up",
    );
}

test(
    "a sign-in that asks twice shows the second question, though it came before the first answer's reply",
    real,
    async () => {
        await providers("stepped");
        const { page } = ui;

        await page.click({ label: "Sign in with Stepped" });
        await see(
            `return JSON.stringify(document.querySelector('${dialog("Stepped")}')?.textContent.includes("With a code") === true)`,
            "the first question",
        );
        await page.click({ label: "With a code" });
        await answer("Stepped", "the-code");
        await see(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.models.some((model) => model.provider === "stepped"))`,
            "signed in to Stepped",
        );
        await see(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.auth === null && document.querySelector('${dialog("Stepped")}') === null)`,
            "the dialog closed",
        );
        await caughtUp();
        assert.deepEqual(await problems(), []);
    },
);
