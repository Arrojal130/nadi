import {
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../../../src/server/http.ts";
import {
    setFfmpegBinaryForTests,
    transcodeChunk,
} from "../../../../src/server/nadi/function-models/tts.ts";
import { speechChunks, speechText } from "../../../../src/server/nadi/function-models/tts-text.ts";

after(() => {
    setFfmpegBinaryForTests(undefined);
    cleanUp();
});

function makeWav(seconds = 0.25): Buffer {
    const samples = Math.max(1, Math.round(24_000 * seconds));
    const dataLen = samples * 2;
    const wav = Buffer.alloc(44 + dataLen);

    Buffer.from(
        "524946460000000057415645666d74201000000001000100c05d000080bb0000020010006461746100000000",
        "hex",
    ).copy(wav);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt32LE(dataLen, 40);

    return wav;
}

const WAV = makeWav(0.3);
const LONG_WAV = makeWav(14);

async function listen(t: TestContext, server: Server): Promise<string> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function createAppHttp(t: TestContext, replyText: string, extraBot = false) {
    const model = scriptedModel(() => fauxAssistantMessage(replyText));
    const app = await openApp(model, join(root, crypto.randomUUID()));

    t.after(() => app.close());

    if (extraBot) {
        await app.setDefaultModel(owner(app), {
            provider: model.provider.name,
            modelId: "faux-native",
        });
        await app.bots.create(owner(app), { name: "Scout" });
        await app.bots.create(owner(app), { name: "Guide" });
    }

    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const base = await listen(
        t,
        createServer((req, res) => {
            void handle(req, res);
        }),
    );
    const ownerHeaders = {
        authorization: `Bearer ${app.config.ownerToken}`,
        "x-pocket": "1",
    };

    return { app, base, ownerHeaders };
}

test("speechText skips code, tables, URLs, bare domains and tel:, keeps HTML prose and isolates blocks", () => {
    const blocks = [
        "Primer bloque con [enlace útil](https://example.com/a), https://oculto.test/x, mailto:a@b.es, tel:+34600111222 y ejemplo.org/ruta.\n\n```js\nconst sinCerrar = 1;",
        "Segundo bloque con versión 3.14.\n\n| Col |\n|---|\n| Celda |\n\n<div><p>Lee esto también.</p><table><tr><td>Omitir</td></tr></table><pre>no leer</pre></div>",
    ];

    assert.equal(
        speechText(blocks),
        "Primer bloque con enlace útil, y.\nSegundo bloque con versión 3.14.\nLee esto también.",
    );
    assert.equal(speechText("```ts\nonlyCode();\n```\nhttps://example.com"), "");
    assert.equal(speechText("🚀✅⚠️"), "");
    assert.equal(
        speechText(
            '## 🚀 Resumen\n- Usa `Nadi` con `src/app.ts` y `31f87ca`:\n  - `local_tts_service` sigue activo ✅\n- Tarda ~10 s — con `endpoints: ["/v1"]`',
        ),
        'Resumen.\nUsa Nadi con src/app.ts y 31f87ca:\nlocal_tts_service sigue activo.\nTarda 10 s, con endpoints: ["/v1"].',
    );
});

test("speechChunks makes a short first sentence, respects Groq 200 cap, and reads >5000 chars whole", () => {
    const sentence =
        "Esta es una frase de prueba bastante clara para comprobar el troceado automático. ";
    const longText = sentence.repeat(80);
    const standard = speechChunks([longText], 4_096);

    assert.ok(standard.length >= 5);
    assert.ok(standard[0]!.length <= 200, `first chunk too long: ${standard[0]!.length}`);
    assert.ok(standard[0]!.length >= 70, `first chunk too short: ${standard[0]!.length}`);
    assert.equal(standard.join(" ").replace(/\s+/g, " "), longText.trim().replace(/\s+/g, " "));

    const groq = speechChunks([longText], 200);

    assert.ok(groq.every((c) => c.length <= 200));
    assert.equal(groq.join(" ").replace(/\s+/g, " "), longText.trim().replace(/\s+/g, " "));
});

test("OpenAI-compatible HLS playback: long reply, 1-ahead, Range 206, repeated GET dedupe, auth key, and guest refusal", async (t) => {
    const calls: { path: string; auth?: string; body: Record<string, unknown> }[] = [];
    const releasePart3 = Promise.withResolvers<void>();
    let part3Started = false;

    const fakeTts = await listen(
        t,
        createServer(async (req: IncomingMessage, res: ServerResponse) => {
            const bufs: Buffer[] = [];

            for await (const chunk of req) {
                bufs.push(chunk as Buffer);
            }

            const body = JSON.parse(Buffer.concat(bufs).toString()) as Record<string, unknown>;

            calls.push({ path: req.url ?? "", auth: req.headers.authorization, body });

            if (calls.length === 3) {
                part3Started = true;
                await releasePart3.promise;
            }

            // Chunk 1 (call 2) is 14 s to verify HLS sub-segmentation keeps TARGETDURATION constant at 10.
            const audio = calls.length === 2 ? LONG_WAV : WAV;

            res.writeHead(200, { "content-type": "audio/wav" }).end(audio);
        }),
    );

    const longReply = Array.from(
        { length: 28 },
        (_, i) => `Frase número ${i + 1} con contenido suficiente para dividir en varios trozos.`,
    ).join(" ");
    const { app, base, ownerHeaders } = await createAppHttp(t, longReply, true);
    const session = await newSession(app);

    await say(app, session, "Lee algo largo");
    const history = await app.transcripts.history(session, Number.MAX_SAFE_INTEGER, 50, true);
    const replyEntry = history.find((e) => e.kind === "assistant")!;

    process.env.TEST_READ_ALOUD_KEY = "sk-test-secret-xyz";
    t.after(() => delete process.env.TEST_READ_ALOUD_KEY);

    // Settings reject non-loopback HTTP and credentials, accept loopback OpenAI-compatible URL.
    const badRes = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsBaseUrl: "http://192.168.1.10:8000/v1" }),
    });

    assert.equal(badRes.status, 400);

    for (const patch of [
        { ttsBaseUrl: `${fakeTts}/v1` },
        { ttsModel: "gpt-4o-mini-tts" },
        { ttsVoice: "coral" },
        { ttsKeyEnv: "TEST_READ_ALOUD_KEY" },
        { ttsMaxChars: 450 },
    ]) {
        const res = await fetch(`${base}/api/settings`, {
            method: "POST",
            headers: { ...ownerHeaders, "content-type": "application/json" },
            body: JSON.stringify(patch),
        });

        assert.equal(res.status, 200);
    }

    // Guest sign-ins are refused on both settings and playback routes.
    const guest = app.config.addUser("Guest", "guest");
    const guestHeaders = { authorization: `Bearer ${guest.token}`, "x-pocket": "1" };
    const guestTts = await fetch(
        `${base}/api/tts/jobs/g1/playlist.m3u8?session=${session}&entry=${replyEntry.id}`,
        { headers: guestHeaders },
    );

    assert.equal(guestTts.status, 403);

    const guestSave = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...guestHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsBaseUrl: `${fakeTts}/v1` }),
    });

    assert.equal(guestSave.status, 403);

    // Parallel repeated GETs for the same jobId share one job and return segment 0 before part 3 finishes.
    const playlistUrl = `${base}/api/tts/jobs/job-hls-1/playlist.m3u8?session=${session}&entry=${replyEntry.id}`;
    const [p1, p2] = await Promise.all([
        fetch(playlistUrl, { headers: ownerHeaders }),
        fetch(playlistUrl, { headers: ownerHeaders }),
    ]);

    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    const m3u8First = await p1.text();

    assert.match(m3u8First, /#EXT-X-TARGETDURATION:10/);
    assert.match(m3u8First, /#EXT-X-PLAYLIST-TYPE:EVENT/);
    assert.match(m3u8First, /seg\/0\.ts/);
    assert.doesNotMatch(m3u8First, /#EXT-X-ENDLIST/);
    assert.equal(part3Started, false);
    assert.equal(calls[0]!.path, "/v1/audio/speech");
    assert.equal(calls[0]!.auth, "Bearer sk-test-secret-xyz");
    assert.equal(calls[0]!.body.model, "gpt-4o-mini-tts");
    assert.equal(calls[0]!.body.voice, "coral");
    assert.equal(calls[0]!.body.response_format, "wav");

    // Segment 0 supports byte Range (206 Partial Content), suffix range (bytes=-16), and rejects `bytes=-`.
    const seg0Full = Buffer.from(
        await (
            await fetch(`${base}/api/tts/jobs/job-hls-1/seg/0.ts`, { headers: ownerHeaders })
        ).arrayBuffer(),
    );
    const seg0Range = await fetch(`${base}/api/tts/jobs/job-hls-1/seg/0.ts`, {
        headers: { ...ownerHeaders, range: "bytes=0-15" },
    });

    assert.equal(seg0Range.status, 206);
    const seg0Head = Buffer.from(await seg0Range.arrayBuffer());

    assert.equal(seg0Head.length, 16);
    assert.equal(seg0Head[0], 0x47);

    const seg0Suffix = await fetch(`${base}/api/tts/jobs/job-hls-1/seg/0.ts`, {
        headers: { ...ownerHeaders, range: "bytes=-16" },
    });

    assert.equal(seg0Suffix.status, 206);
    assert.deepEqual(Buffer.from(await seg0Suffix.arrayBuffer()), seg0Full.subarray(-16));

    const seg0BadRange = await fetch(`${base}/api/tts/jobs/job-hls-1/seg/0.ts`, {
        headers: { ...ownerHeaders, range: "bytes=-" },
    });

    assert.equal(seg0BadRange.status, 416);

    // Wait for chunk 1 (14 s -> multiple sub-segments) to be listed, then fetch seg/1.ts to trigger part 3.
    await until(async () => {
        const text = await (await fetch(playlistUrl, { headers: ownerHeaders })).text();

        return /seg\/1\.ts/.test(text);
    }, "chunk 1 sub-segments appear in playlist");

    const seg1 = await fetch(`${base}/api/tts/jobs/job-hls-1/seg/1.ts`, { headers: ownerHeaders });

    assert.equal(seg1.status, 200);
    await until(() => part3Started, "part 3 starts 1-ahead after seg 1");
    releasePart3.resolve();

    const expectedChunks = speechChunks([longReply], 450);

    // Drive playback through every segment listed as the EVENT playlist grows until ENDLIST.
    let finalPlaylist = "";
    const fetched = new Set<number>([0, 1]);

    await until(async () => {
        finalPlaylist = await (await fetch(playlistUrl, { headers: ownerHeaders })).text();

        for (const match of finalPlaylist.matchAll(/^seg\/(\d+)\.ts$/gm)) {
            const idx = Number(match[1]);

            if (!fetched.has(idx)) {
                fetched.add(idx);
                const seg = await fetch(`${base}/api/tts/jobs/job-hls-1/seg/${idx}.ts`, {
                    headers: ownerHeaders,
                });

                assert.equal(seg.status, 200);
            }
        }

        return /#EXT-X-ENDLIST/.test(finalPlaylist);
    }, "HLS EVENT playlist completes with ENDLIST");

    assert.match(finalPlaylist, /#EXT-X-TARGETDURATION:10/);
    const extinfs = [...finalPlaylist.matchAll(/^#EXTINF:([\d.]+),$/gm)].map((m) => Number(m[1]));

    assert.ok(extinfs.length > expectedChunks.length, "14 s chunk 1 was sub-segmented");
    assert.ok(extinfs.every((dur) => Math.round(dur) <= 10));
    const discontinuities = finalPlaylist.match(/^#EXT-X-DISCONTINUITY$/gm) ?? [];

    assert.equal(discontinuities.length, expectedChunks.length - 1);
    assert.equal(calls.length, expectedChunks.length);

    // MP3 MSE path serves raw MP3 frames with X-TTS-Total.
    const mp3Res = await fetch(`${base}/api/tts/jobs/job-mp3-1/part/0.mp3?test=1`, {
        headers: ownerHeaders,
    });

    assert.equal(mp3Res.status, 200);
    assert.equal(mp3Res.headers.get("x-tts-total"), "1");
    const mp3Buf = Buffer.from(await mp3Res.arrayBuffer());

    assert.equal(mp3Buf[0], 0xff);
});

test("429 retry with Retry-After, Stop cancels slow cold start, and missing keyEnv/ffmpeg report clean errors", async (t) => {
    let attempt = 0;
    const coldAborted = Promise.withResolvers<void>();
    const coldStarted = Promise.withResolvers<void>();

    const fakeTts = await listen(
        t,
        createServer(async (req, res) => {
            for await (const _chunk of req) {
                // drain
            }

            attempt += 1;

            if (attempt === 1) {
                res.writeHead(429, { "retry-after": "0" }).end("busy");

                return;
            }

            if (attempt === 2) {
                res.writeHead(200, { "content-type": "audio/wav" }).end(WAV);

                return;
            }

            coldStarted.resolve();
            res.once("close", () => coldAborted.resolve());
        }),
    );

    const { base, ownerHeaders } = await createAppHttp(t, "Hola mundo.");

    await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsBaseUrl: fakeTts }),
    });

    // 429 on first attempt -> automatic retry succeeds on second attempt.
    const retryRes = await fetch(`${base}/api/tts/jobs/retry-1/part/0.mp3?test=1`, {
        headers: ownerHeaders,
    });

    assert.equal(retryRes.status, 200);
    assert.equal(attempt, 2);

    // Slow cold start cancelled immediately by POST /stop.
    const pending = fetch(`${base}/api/tts/jobs/cold-1/playlist.m3u8?test=1`, {
        headers: ownerHeaders,
    });

    await coldStarted.promise;
    const stopRes = await fetch(`${base}/api/tts/jobs/cold-1/stop`, {
        method: "POST",
        headers: ownerHeaders,
    });

    assert.equal(stopRes.status, 200);
    await coldAborted.promise;
    const coldResp = await pending;

    assert.equal(coldResp.status, 499);

    // Missing keyEnv returns redacted 502 error.
    delete process.env.MISSING_TTS_KEY;
    await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsKeyEnv: "MISSING_TTS_KEY" }),
    });
    const missingKeyRes = await fetch(`${base}/api/tts/jobs/nokey-1/part/0.mp3?test=1`, {
        headers: ownerHeaders,
    });

    assert.equal(missingKeyRes.status, 502);
    assert.match(await missingKeyRes.text(), /MISSING_TTS_KEY/);

    // Missing ffmpeg fails cleanly with 503 and records exact status error for HLS clients.
    await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsKeyEnv: "" }),
    });
    setFfmpegBinaryForTests("/nonexistent/ffmpeg-missing");
    const noFfmpeg = await fetch(`${base}/api/tts/jobs/noff-1/playlist.m3u8?test=1`, {
        headers: ownerHeaders,
    });

    assert.equal(noFfmpeg.status, 503);
    const statusJson = (await (
        await fetch(`${base}/api/tts/jobs/noff-1/status`, { headers: ownerHeaders })
    ).json()) as { error: string };

    assert.match(statusJson.error, /ffmpeg/i);
    setFfmpegBinaryForTests(undefined);
});

test("Group bot replies can be read aloud by groupId + messageId, while owner messages are refused", async (t) => {
    const spoken: string[] = [];
    const fakeTts = await listen(
        t,
        createServer(async (req, res) => {
            const bufs: Buffer[] = [];

            for await (const chunk of req) {
                bufs.push(chunk as Buffer);
            }

            spoken.push((JSON.parse(Buffer.concat(bufs).toString()) as { input: string }).input);
            res.writeHead(200, { "content-type": "audio/wav" }).end(WAV);
        }),
    );

    const { app, base, ownerHeaders } = await createAppHttp(t, "Respuesta en grupo.", true);

    await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsBaseUrl: fakeTts }),
    });

    const bots = app.bots.list();
    const created = await app.groups.create(owner(app), {
        name: "TTS Group",
        members: bots.slice(0, 2).map((b) => b.bot.id),
    });

    await app.groups.send(owner(app), created.id, { text: "Hola grupo" });
    await until(async () => {
        const g = await app.groups.get(owner(app), created.id);

        return g.messages.some((m) => m.from !== "owner" && m.kind !== "roster");
    }, "bot answers in group");

    const group = await app.groups.get(owner(app), created.id);
    const botMsg = group.messages.find((m) => m.from !== "owner" && m.kind !== "roster")!;
    const ownerMsg = group.messages.find((m) => m.from === "owner")!;

    const ownerRefused = await fetch(
        `${base}/api/tts/jobs/grp-own/part/0.mp3?group=${created.id}&message=${ownerMsg.id}`,
        { headers: ownerHeaders },
    );

    assert.equal(ownerRefused.status, 404);

    const botRes = await fetch(
        `${base}/api/tts/jobs/grp-bot/part/0.mp3?group=${created.id}&message=${botMsg.id}`,
        { headers: ownerHeaders },
    );

    assert.equal(botRes.status, 200);
    assert.equal(spoken[0], "Respuesta en grupo.");
});

test("Mid-stream HLS chunk failure surfaces HTTP 502 on playlist reload and records status error", async (t) => {
    let call = 0;
    const fakeTts = await listen(
        t,
        createServer(async (req, res) => {
            for await (const _chunk of req) {
                // drain
            }

            call += 1;

            if (call === 1) {
                res.writeHead(200, { "content-type": "audio/wav" }).end(WAV);
            } else {
                res.writeHead(500, { "content-type": "text/plain" }).end("upstream boom");
            }
        }),
    );

    const twoChunkReply =
        "Primera frase suficientemente larga para ir sola en el primer trozo del audio. ".repeat(
            3,
        ) + "Segunda frase que provocará un fallo en el servicio remoto durante el prefetch.";
    const { app, base, ownerHeaders } = await createAppHttp(t, twoChunkReply);
    const session = await newSession(app);

    await say(app, session, "Lee dos trozos");
    const history = await app.transcripts.history(session, Number.MAX_SAFE_INTEGER, 50, true);
    const replyEntry = history.find((e) => e.kind === "assistant")!;

    await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsBaseUrl: fakeTts }),
    });

    const url = `${base}/api/tts/jobs/midfail-1/playlist.m3u8?session=${session}&entry=${replyEntry.id}`;
    const first = await fetch(url, { headers: ownerHeaders });

    assert.equal(first.status, 200);

    // Wait for 1-ahead chunk 1 to fail with 500 -> reload must return 502 instead of a stuck 200 playlist.
    let reloadStatus = 200;

    await until(async () => {
        const res = await fetch(url, { headers: ownerHeaders });

        reloadStatus = res.status;

        return reloadStatus === 502;
    }, "playlist reload surfaces mid-stream 502 error");

    assert.equal(reloadStatus, 502);
    const statusJson = (await (
        await fetch(`${base}/api/tts/jobs/midfail-1/status`, { headers: ownerHeaders })
    ).json()) as { error: string };

    assert.match(statusJson.error, /answered 500/);
});

test("Provider-backed ttsModel discovers speech models from /v1/models, keeps them out of chat, and uses provider auth", async (t) => {
    const speechCalls: { auth?: string; model: string; input: string }[] = [];
    const fakeProvider = await listen(
        t,
        createServer(async (req, res) => {
            if (req.method === "GET" && req.url === "/v1/models") {
                res.writeHead(200, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        object: "list",
                        data: [
                            { id: "chat-only" },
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

            const bufs: Buffer[] = [];

            for await (const chunk of req) {
                bufs.push(chunk as Buffer);
            }

            const body = JSON.parse(Buffer.concat(bufs).toString()) as {
                model: string;
                input: string;
            };

            speechCalls.push({ auth: req.headers.authorization, ...body });
            res.writeHead(200, { "content-type": "audio/wav" }).end(WAV);
        }),
    );

    const { writeFileSync } = await import("node:fs");
    const modelsFile = join(root, "agent", "models.json");
    const prevModels = await import("node:fs").then((fs) =>
        fs.existsSync(modelsFile) ? fs.readFileSync(modelsFile, "utf8") : undefined,
    );

    writeFileSync(
        modelsFile,
        JSON.stringify({
            providers: {
                "route-tts": {
                    name: "Route TTS",
                    baseUrl: `${fakeProvider}/v1`,
                    api: "openai-completions",
                    apiKey: "route-secret-token",
                    models: [{ id: "chat-only" }],
                },
            },
        }),
    );
    t.after(async () => {
        const fs = await import("node:fs");

        if (prevModels === undefined) {
            fs.rmSync(modelsFile, { force: true });
        } else {
            fs.writeFileSync(modelsFile, prevModels);
        }
    });

    const { app, base, ownerHeaders } = await createAppHttp(t, "Hola desde Route.");

    await app.providers.modelRefresh.refresh();

    const hello = await app.hello(owner(app));
    const ttsInfo = hello.server.tts as {
        configured: boolean;
        providers: { id: string; models: string[] }[];
    };
    const routeEntry = ttsInfo.providers.find((p) => p.id === "route-tts");

    assert.deepEqual(routeEntry?.models, ["pocket-tts"]);
    assert.equal(ttsInfo.configured, false);
    // Speech-only model is not offered as a chat model.
    assert.equal(
        app.models.getModels("route-tts").some((m) => m.id === "pocket-tts"),
        false,
    );

    // Unknown model refused.
    const badModel = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsModel: "route-tts/does-not-exist" }),
    });

    assert.equal(badModel.status, 400);

    // Valid provider/model saves and synthesizes using the provider's Bearer key without ttsKeyEnv.
    const okSave = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsModel: "route-tts/pocket-tts" }),
    });

    assert.equal(okSave.status, 200);
    const mp3 = await fetch(`${base}/api/tts/jobs/prov-1/part/0.mp3?test=1`, {
        headers: ownerHeaders,
    });

    assert.equal(mp3.status, 200);
    assert.equal(speechCalls[0]!.auth, "Bearer route-secret-token");
    assert.equal(speechCalls[0]!.model, "pocket-tts");

    // ttsSpeed validates bounds and shortens transcoded audio duration via atempo.
    const badSpeed = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsSpeed: 3 }),
    });

    assert.equal(badSpeed.status, 400);
    const okSpeed = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ ttsSpeed: 1.4 }),
    });

    assert.equal(okSpeed.status, 200);
    const normalMp3 = await transcodeChunk(makeWav(2), "mp3", undefined, 1);
    const fastMp3 = await transcodeChunk(makeWav(2), "mp3", undefined, 1.4);

    assert.ok(fastMp3.durationSec < normalMp3.durationSec * 0.8);
});
