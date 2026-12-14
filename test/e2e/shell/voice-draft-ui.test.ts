import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { cleanUp, newSession, owner, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

const ui = uiFixture({
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
    open: { mainBot: true },
});

after(cleanUp);

async function draft(id: number) {
    await ui.page.navigate(`${ui.base}/s/draft/${id}`);
    await until(
        () => ui.inPage(`return JSON.stringify(!!document.querySelector('#first-bot-message'))`),
        "draft",
    );
}

async function start() {
    await ui.page.evaluate(`document.querySelector('.mic-button').click()`);
    await until(
        () => ui.inPage(`return JSON.stringify(!!document.querySelector('.mic-button.listening'))`),
        "recording",
    );
    // Wait for a full second of recorded audio, not time since the click.
    await until(
        () =>
            ui.inPage(
                `return JSON.stringify(/[1-9]/.test(document.querySelector('.voice-recording .voice-timer')?.textContent ?? ''))`,
            ),
        "recorded audio",
    );
}

async function open(id: number) {
    await ui.page.evaluate(`(await import('/sessions/stream/store.js')).openProfileDraft(${id})`);
    await until(
        () =>
            ui.inPage(
                `return JSON.stringify(location.pathname === '/s/draft/${id}' && !!document.querySelector('#first-bot-message'))`,
            ),
        "open draft",
    );
}

async function leave(session: number) {
    await ui.page.evaluate(`(await import('/sessions/stream/store.js')).navigate(${session})`);
    await until(
        () => ui.inPage(`return JSON.stringify(location.pathname === '/s/${session}')`),
        "session route",
    );
}

type StopRecording = (whileTranscribing: () => Promise<void>) => Promise<void>;

async function remount(bot: number, other: number, session: number, stop: StopRecording) {
    await draft(bot);
    await start();
    await stop(async () => {
        await leave(session);
        await open(other);
        assert.equal(
            await ui.inPage(
                `return JSON.stringify(document.querySelector('#first-bot-message').value)`,
            ),
            "",
        );
        await open(bot);
    });
    await until(
        () =>
            ui.inPage(
                `return JSON.stringify(document.querySelector('#first-bot-message')?.value === 'Hola mundo')`,
            ),
        "remounted transcript",
    );
}

async function storedDraft(other: number, session: number, stop: StopRecording) {
    await draft(other);
    await ui.page.evaluate(
        `const el = document.querySelector('#first-bot-message'); el.value = 'typed'; el.dispatchEvent(new Event('input', { bubbles: true }));`,
    );
    await start();
    await stop(async () => {
        await leave(session);
    });
    await until(
        () =>
            ui.inPage(
                `return JSON.stringify(Object.entries(localStorage).some(([key, value]) => key.startsWith('pocket.draft.profile.') && key.endsWith('.${other}') && JSON.parse(value).text === 'typed hola mundo'))`,
            ),
        "stored transcript",
    );
    await open(other);
    assert.equal(
        await ui.inPage(
            `return JSON.stringify(document.querySelector('#first-bot-message').value)`,
        ),
        "typed hola mundo",
    );
}

async function preservePending(session: number, stop: StopRecording) {
    const bot = await ui.app.bots.create(owner(ui.app), {
        name: "Pending Voice",
        kind: "host",
        folder: work,
    });

    await draft(bot.id);
    await ui.page.evaluate(
        `const el = document.querySelector('#first-bot-message'); el.value = 'original'; el.dispatchEvent(new Event('input', { bubbles: true }));`,
    );
    await start();
    await stop(async () => {
        await leave(session);
        await ui.page.evaluate(
            `const key = Object.keys(localStorage).find(k => k.startsWith('pocket.draft.profile.') && k.endsWith('.${bot.id}')); localStorage.setItem(key, JSON.stringify({status:'pending', attempt:'kept', text:'original'}));`,
        );
    });
    await until(
        () =>
            ui.inPage(
                `return JSON.stringify(!document.querySelector('.voice-strip.transcribing'))`,
            ),
        "transcription finished",
    );
    const stored = await ui.inPage<{ status: string; attempt: string; text: string }>(
        `return JSON.stringify(JSON.parse(Object.entries(localStorage).find(([key]) => key.startsWith('pocket.draft.profile.') && key.endsWith('.${bot.id}'))[1]))`,
    );

    assert.deepEqual(stored, { status: "pending", attempt: "kept", text: "original" });
}

async function sendRecording(initial: string, expected: string) {
    const sender = await ui.app.bots.create(owner(ui.app), {
        name: `Voice Send ${initial}`,
        kind: "host",
        folder: work,
    });

    await draft(sender.id);

    if (initial) {
        await ui.page.evaluate(
            `const el = document.querySelector('#first-bot-message'); el.value = 'typed'; el.dispatchEvent(new Event('input', { bubbles: true }));`,
        );
    }

    await start();
    await ui.page.evaluate(`document.querySelector('.profile-draft button[type=submit]').click()`);
    await until(
        () => ui.inPage(`return JSON.stringify(/^\\/s\\/\\d+$/.test(location.pathname))`),
        "first message sent",
        20000,
    );
    const path = await ui.inPage<string>(`return JSON.stringify(location.pathname)`);
    const entries = JSON.stringify(
        await ui.app.transcripts.allEntries(Number(path.split("/").pop()) as never, false),
    );

    assert.match(entries, new RegExp(expected));
}

test(
    "profile dictation survives remount and sends the whole first message",
    real,
    async function voiceDraft(t) {
        await ui.ready;
        let calls = 0;
        let response: Promise<void> | undefined;

        const stop: StopRecording = async (whileTranscribing) => {
            const before = calls;
            const gate = Promise.withResolvers<void>();

            response = gate.promise;

            try {
                await ui.page.evaluate(`document.querySelector('.mic-button').click()`);
                await until(() => calls > before, "transcription request");
                await whileTranscribing();
            } finally {
                response = undefined;
                gate.resolve();
            }
        };

        const service = createServer(async (req, res) => {
            for await (const _ of req) {
                // Consume the recording before acknowledging it.
            }

            calls++;
            await response;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ text: "hola mundo" }));
        });

        await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
        t.after(() => {
            service.closeAllConnections();
            service.close();
        });
        const port = (service.address() as { port: number }).port;

        await ui.app.setFunctionModel(
            owner(ui.app),
            "transcriptionBaseUrl",
            `http://127.0.0.1:${port}/v1`,
        );
        const bot = await ui.app.bots.create(owner(ui.app), {
            name: "Voice Remount",
            kind: "host",
            folder: work,
        });
        const other = await ui.app.bots.create(owner(ui.app), {
            name: "Voice Other",
            kind: "host",
            folder: work,
        });
        const session = await newSession(ui.app);

        await ui.page.setViewport(VIEWPORTS.mobile);
        await t.test("remount receives transcript only for its own bot", () =>
            remount(bot.id, other.id, session, stop),
        );
        await t.test("unmounted draft merges transcript into stored text", () =>
            storedDraft(other.id, session, stop),
        );
        await t.test("a pending attempt is not overwritten by a late transcript", () =>
            preservePending(session, stop),
        );
        await t.test("Send during recording sends existing text and transcript", () =>
            sendRecording("typed", "typed hola mundo"),
        );
        await t.test("Send is enabled while recording an empty draft", () =>
            sendRecording("", "Hola mundo"),
        );
    },
);
