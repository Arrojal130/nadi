import { newSession, root, say, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";

const answer = [
    "¿Lo oyes bien en el teléfono? Esta es la primera frase que debería arrancar enseguida sin esperar al resto del texto largo.",
    "",
    "```js",
    "no leer",
    "```",
    "",
    "<div><p>Lee esto también sin ejemplo.org/ruta.</p><table><tr><td>Omitir celda</td></tr></table></div>",
    "Y añadimos una segunda parte larga para comprobar que Stop cancela la síntesis pendiente mientras ya suena la primera parte.",
].join("\n");

const wav = Buffer.alloc(44 + 4_800);

Buffer.from(
    "524946460000000057415645666d74201000000001000100c05d000080bb0000020010006461746100000000",
    "hex",
).copy(wav);
wav.writeUInt32LE(wav.length - 8, 4);
wav.writeUInt32LE(wav.length - 44, 40);

const calls: { auth?: string; input: string; model: string; voice: string }[] = [];
const part2Aborted = Promise.withResolvers<void>();
const part2Started = Promise.withResolvers<void>();

const service = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
                object: "list",
                data: [
                    { id: "chat-a" },
                    {
                        id: "pocket-tts",
                        endpoints: ["/v1/audio/speech"],
                        output_modalities: ["audio"],
                    },
                ],
            }),
        );

        return;
    }

    const buffers: Buffer[] = [];

    for await (const chunk of req) {
        buffers.push(chunk as Buffer);
    }

    const body = JSON.parse(Buffer.concat(buffers).toString()) as {
        input: string;
        model: string;
        voice: string;
    };

    calls.push({ auth: req.headers.authorization, ...body });

    // Call 1 = Settings Test; Call 2 = reply chunk 0; Call 3 = reply chunk 1 (held open for streaming + Stop cancel).
    if (calls.length <= 2) {
        res.writeHead(200, { "content-type": "audio/wav" }).end(wav);
    } else {
        part2Started.resolve();
        res.once("close", () => part2Aborted.resolve());
    }
}).listen(0, "127.0.0.1");

await once(service, "listening");

const serviceBase = `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`;

writeFileSync(
    join(root, "agent", "models.json"),
    JSON.stringify({
        providers: {
            "fixture-speech": {
                name: "Fixture Speech",
                baseUrl: serviceBase,
                api: "openai-completions",
                apiKey: "fixture-speech-token",
                models: [{ id: "chat-a" }, { id: "pocket-tts" }],
            },
        },
    }),
);

const ui = uiFixture({ model: scriptedModel(() => fauxAssistantMessage(answer)) });

test(
    "Voice picks a provider speech model, Test plays, and reply playback starts before part 2 and cancels on Stop",
    real,
    async (t) => {
        t.after(() => {
            service.closeAllConnections();
            service.close();
        });
        await ui.ready;

        const conversation = await newSession(ui.app);

        await say(ui.app, conversation, "Read me a reply");
        await ui.page.setViewport(VIEWPORTS.mobile);
        await ui.page.navigate(`${ui.base}/s/${conversation}`);
        assert.ok(await ui.page.waitFor({ selector: ".reply .answer-actions" }));

        const read = 'button[aria-label="Read aloud"]';
        const stop = 'button[aria-label="Stop reading aloud"]';
        const settings = '.settings-page[data-page="transcription"]';
        const picker = `${settings} select[aria-label="Read aloud model"]`;
        const testButton = `${settings} button[aria-label="Test"]`;
        const shown = (selector: string) =>
            ui.inPage<boolean>(
                `return JSON.stringify(!!document.querySelector(${JSON.stringify(selector)}))`,
            );

        assert.equal(await shown(read), false);

        await ui.page.evaluate(
            `(await import('/sessions/stream/store.js')).openSettings('transcription')`,
        );
        assert.ok(await ui.page.waitFor({ selector: picker }));
        // Wait past the 280 ms shell tap guard after opening Settings.
        await new Promise((r) => setTimeout(r, 350));
        assert.equal(await shown(testButton), false);

        await ui.page.evaluate(`
            const select = document.querySelector(${JSON.stringify(picker)});
            select.value = "fixture-speech/pocket-tts";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        `);
        assert.ok(await ui.page.waitFor({ selector: ".settings-savebar .button.primary" }));
        await ui.page.evaluate(
            `document.querySelector(".settings-savebar .button.primary").click()`,
        );
        assert.ok(await ui.page.waitFor({ selector: testButton }));
        await ui.page.click({ selector: testButton });
        assert.ok(await ui.page.waitFor({ text: "Sample played." }));
        assert.equal(calls[0]!.model, "pocket-tts");
        assert.equal(calls[0]!.auth, "Bearer fixture-speech-token");

        await ui.page.evaluate(`(await import('/sessions/stream/store.js')).closeSettings()`);
        assert.ok(await ui.page.waitFor({ selector: read }));
        // Wait past the 280 ms shell tap guard after closing Settings.
        await new Promise((r) => setTimeout(r, 350));

        await ui.page.click({ selector: read });
        await part2Started.promise;
        assert.match(calls[1]!.input, /^¿Lo oyes bien/);
        assert.doesNotMatch(calls[2]!.input, /no leer|Omitir|ejemplo\.org/);
        assert.match(calls[2]!.input, /Lee esto también/);

        await ui.page.click({ selector: stop });
        await part2Aborted.promise;
        await until(async () => await shown(read), "button returns to Read aloud");
    },
);
