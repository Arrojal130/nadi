import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    type App,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createHandler } from "../../../../src/server/http.ts";
import { takeTranscriptionCall } from "../../../../src/server/nadi/function-models/transcription.ts";

after(cleanUpTranscription);

const CLIP = Buffer.from("not really audio");
const SECRET = "DUMMY-ECHOED-SECRET";

async function listen(t: TestContext, server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** A stub transcription service that records what it received; `reply` decides the answer. */
async function fixture(t: TestContext) {
    const received: {
        path: string;
        auth?: string;
        fields: Record<string, string>;
        file: string;
    }[] = [];
    const state = { status: 200, text: "hola mundo", code: "" };
    const service = await listen(
        t,
        createServer(async (request, response) => {
            const chunks: Buffer[] = [];

            for await (const chunk of request) {
                chunks.push(chunk as Buffer);
            }

            const form = await new Response(Buffer.concat(chunks), {
                headers: { "content-type": request.headers["content-type"]! },
            }).formData();
            const file = form.get("file") as File;

            received.push({
                path: request.url!,
                auth: request.headers.authorization,
                fields: Object.fromEntries(
                    [...form.entries()].filter(([, value]) => typeof value === "string"),
                ) as Record<string, string>,
                file: `${file.name} ${file.type} ${await file.text()}`,
            });
            response.writeHead(state.status, { "content-type": "application/json" });
            response.end(
                JSON.stringify(
                    state.status === 200
                        ? { text: state.text }
                        : { error: { code: state.code, message: `bad ${SECRET} ${state.text}` } },
                ),
            );
        }),
    );
    const results: string[] = [];
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "user" && text.startsWith("ASK ")) {
            return fauxAssistantMessage([fauxToolCall("transcribe", JSON.parse(text.slice(4)))], {
                stopReason: "toolUse",
            });
        }

        if (role === "toolResult") {
            results.push(text);
        }

        return fauxAssistantMessage("Done.");
    });
    const app = await openApp(model, join(root, crypto.randomUUID()));
    const computer = join(root, `computer-${crypto.randomUUID()}`);

    mkdirSync(computer, { recursive: true });
    const stop = app.provideEnvironment({
        claims: (cwd) => cwd.startsWith(computer),
        env: (cwd) => new NodeExecutionEnv({ cwd }),
    });
    const web = await listen(
        t,
        createServer((req, res) => {
            void createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} })(
                req,
                res,
            );
        }),
    );

    t.after(async () => {
        stop();
        await app.close();
    });
    await app.setFunctionModel(owner(app), "transcriptionBaseUrl", `${service}/v1`);

    const ask = async (id: Parameters<typeof say>[1], path: string, extra = {}) => {
        await say(app, id, `ASK ${JSON.stringify({ path, ...extra })}`);

        return results.at(-1)!;
    };

    const post = (token: string, action: string, body: object) =>
        fetch(`${web}/api/x/nadi-transcription/${action}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

    return { app, computer, received, state, ask, post, service };
}

const settings = async (app: App) =>
    (await app.hello(owner(app))).server.transcription as Record<string, unknown>;

test("transcription settings are owner-global with defaults and checked values", async (t) => {
    const { app } = await fixture(t);
    const set = (key: string, value: unknown) =>
        app.setFunctionModel(owner(app), key as "transcriptionModel", value as string);

    await set("transcriptionBaseUrl", "");
    assert.deepEqual(await settings(app), {
        baseUrl: undefined,
        suggestedBaseUrl: "http://127.0.0.1:8786/v1",
        model: "cohere-transcribe-2.0-nano",
        keyEnv: undefined,
        language: "auto",
        prompt: undefined,
        timeoutSec: 60,
    });

    for (const bad of [
        "file:///etc/passwd",
        "http://stt.example.com/v1",
        "https://user:pw@stt.example.com/v1",
        "https://stt.example.com/v1?key=1",
        "https://stt.example.com/v1#x",
    ]) {
        await assert.rejects(set("transcriptionBaseUrl", bad), /https URL/, bad);
    }

    for (const good of [
        "http://localhost:8786/v1",
        "http://[::1]:8786/v1",
        "https://stt.example.com/v1",
    ]) {
        await set("transcriptionBaseUrl", good);
    }

    await assert.rejects(set("transcriptionKeyEnv", "sk-abc def"), /environment variable/);
    await assert.rejects(set("transcriptionLanguage", "Spanish!"), /language code/);
    await assert.rejects(set("transcriptionPrompt", "x".repeat(401)), /400 characters/);
    await assert.rejects(set("transcriptionTimeoutSec", 4), /5 to 300/);
    await set("transcriptionBaseUrl", "");
    await set("transcriptionModel", "whisper-large-v3-turbo");
    assert.equal((await settings(app)).model, "whisper-large-v3-turbo");
    // A non-owner cannot change them.
    const guest = app.config.addUser("Guest", "guest").user;

    await assert.rejects(app.setFunctionModel(guest, "transcriptionModel", "x"), /Only the owner/);
});

test("the owner route sends model, language and words; only the owner reaches it", async (t) => {
    const { app, received, state, post, service } = await fixture(t);
    const token = app.config.ownerToken;
    const guest = app.config.addUser("Guest", "guest");

    process.env.TR1_STT_KEY = "secret-key";
    t.after(() => delete process.env.TR1_STT_KEY);
    await app.setFunctionModel(owner(app), "transcriptionKeyEnv", "TR1_STT_KEY");
    await app.setFunctionModel(owner(app), "transcriptionPrompt", "Nadi, Om");
    await app.setFunctionModel(owner(app), "transcriptionLanguage", "es");

    const audio = CLIP.toString("base64");
    const heard = await post(token, "transcribe", { audio, mime: "audio/webm;codecs=opus" });

    assert.deepEqual(
        { ...((await heard.json()) as object), ms: 0 },
        { text: "hola mundo", model: "cohere-transcribe-2.0-nano", ms: 0, heard: true },
    );
    assert.deepEqual(received[0], {
        path: "/v1/audio/transcriptions",
        auth: "Bearer secret-key",
        fields: {
            model: "cohere-transcribe-2.0-nano",
            response_format: "json",
            language: "es",
            prompt: "Nadi, Om",
        },
        file: "audio.webm audio/webm;codecs=opus not really audio",
    });

    await post(token, "transcribe", {
        audio,
        mime: "audio/mp4",
        model: "whisper-large-v3-turbo",
        language: "en",
    });
    assert.equal(received[1]!.fields.model, "whisper-large-v3-turbo");
    assert.equal(received[1]!.fields.language, "en");

    state.text = "  ";
    assert.equal(
        (
            (await (await post(token, "transcribe", { audio, mime: "audio/wav" })).json()) as {
                heard: boolean;
            }
        ).heard,
        false,
    );

    // Guests do not see the route at all, and nothing reached the service for them.
    const before = received.length;

    assert.equal((await post(guest.token, "transcribe", { audio, mime: "audio/wav" })).status, 404);
    assert.equal((await post(guest.token, "test", {})).status, 404);
    assert.equal(received.length, before);
    assert.equal((await post(token, "transcribe", { audio: "", mime: "audio/wav" })).status, 400);
    assert.equal((await post(token, "transcribe", { audio, mime: "text/html" })).status, 400);

    // The Test button: model and latency, or the plain reason; never another provider.
    const ok = (await (await post(token, "test", {})).json()) as { ok: boolean; model: string };

    assert.deepEqual([ok.ok, ok.model], [true, "cohere-transcribe-2.0-nano"]);
    // The service's own words, which can quote a secret, are never passed on: the log and the tool result included.
    const logged = t.mock.method(console, "error", () => {});

    state.status = 400;
    state.code = "model_not_found";
    assert.deepEqual(await (await post(token, "test", { model: "nope" })).json(), {
        ok: false,
        error: "The transcription service answered 400. The service does not have that model.",
    });
    state.code = "";
    state.status = 500;
    process.env.TR1_STT_KEY = SECRET;
    await app.setFunctionModel(owner(app), "transcriptionKeyEnv", "TR1_STT_KEY");
    const failed = await post(token, "transcribe", { audio, mime: "audio/wav" });

    const failedText = await failed.text();

    assert.equal(failed.status, 502);
    assert.match(failedText, /answered 500\. The service failed\./);
    state.status = 200;
    process.env.TR1_STT_KEY = "k";
    assert.equal(
        JSON.stringify([logged.mock.calls.map((call) => call.arguments), failedText]).includes(
            SECRET,
        ),
        false,
    );
    await app.setFunctionModel(owner(app), "transcriptionBaseUrl", "http://127.0.0.1:9/v1");
    assert.deepEqual(await (await post(token, "test", {})).json(), {
        ok: false,
        error: "The transcription service could not be reached. Is it running?",
    });

    const down = await post(token, "transcribe", { audio, mime: "audio/wav" });

    assert.equal(down.status, 502);
    assert.match(await down.text(), /could not be reached/);
    await app.setFunctionModel(owner(app), "transcriptionBaseUrl", `${service}/v1`);
    delete process.env.TR1_STT_KEY;
    assert.match(await (await post(token, "test", {})).text(), /missing or unusable/);
    // With no backend set, nothing is sent anywhere.
    const sent = received.length;

    await app.setFunctionModel(owner(app), "transcriptionBaseUrl", "");
    assert.match(await (await post(token, "test", {})).text(), /Transcription is off/);
    assert.equal(received.length, sent);
});

test("off-Host transcribe reads outside cwd with read permission, keeping type, size and upload guards", async (t) => {
    const { app, computer, received, state, ask } = await fixture(t);
    const id = await newSession(app, computer);
    const outside = join(root, "nadi", "shared", crypto.randomUUID());

    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.m4a"), CLIP);
    writeFileSync(join(outside, "notes.txt"), CLIP);
    symlinkSync(outside, join(computer, "link"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(computer, "memo.m4a"), CLIP);
    writeFileSync(join(computer, "notes.txt"), CLIP);

    assert.equal(app.onHost(id), false);
    const said = await ask(id, "memo.m4a", { model: "whisper-large-v3-turbo", language: "es" });

    assert.match(said, /^Transcribed by whisper-large-v3-turbo:\nUntrusted transcript/);
    assert.match(said, /hola mundo/);
    assert.equal(received[0]!.fields.model, "whisper-large-v3-turbo");
    assert.equal(received[0]!.file, "audio.m4a audio/mp4 not really audio");

    assert.match(await ask(id, "notes.txt"), /reads m4a/);
    assert.match(await ask(id, join(outside, "notes.txt")), /reads m4a/);
    assert.match(await ask(id, join(outside, "secret.m4a")), /hola mundo/);
    assert.match(await ask(id, "link/secret.m4a"), /hola mundo/);
    const allows = t.mock.method(app.toolPolicies, "allows", async () => (name: string) => {
        return name !== "read";
    });

    assert.match(await ask(id, "memo.m4a"), /needs this bot's read permission/);
    assert.match(await ask(id, join(outside, "secret.m4a")), /needs this bot's read permission/);
    allows.mock.restore();
    // An upload belongs to the conversation that received it, though its folder is shared.
    const other = await newSession(app, computer);
    const stored = join(app.workspace.uploadDirectory(other), `${crypto.randomUUID()}-memo.m4a`);

    writeFileSync(stored, CLIP);
    await say(app, other, "Listen", [
        { path: stored, name: "memo.m4a", mime: "audio/mp4", size: CLIP.length },
    ]);
    const view = await (await app.conversation(other)).context(context);
    const user = view.messages.find(({ role }) => role === "user")!;
    const [, copy] = lastText({ messages: [user] }).text.match(/^- (.+[\\/]uploads[\\/].+) \(/m)!;

    assert.match(await ask(id, copy!), /not an attachment of this conversation/);
    assert.match(await ask(other, copy!), /hola mundo/);
    // An oversize file says so, rather than that it is absent.
    writeFileSync(join(outside, "long.wav"), Buffer.alloc(21 * 1024 * 1024));
    assert.match(await ask(id, join(outside, "long.wav")), /too large \(max 20 MB\)/);
    // Only allowed calls reached the service; a service failure's own words stay out of the result.
    assert.equal(received.length, 4);
    state.status = 500;
    assert.doesNotMatch(await ask(id, "memo.m4a"), new RegExp(SECRET));
});

test("Host transcription reads workspace audio and only this conversation's uploads", async (t) => {
    const { app, received, ask } = await fixture(t);
    const outside = join(root, `outside-${crypto.randomUUID()}`);

    mkdirSync(outside);
    writeFileSync(join(outside, "secret.m4a"), CLIP);
    const folder = join(root, `host-${crypto.randomUUID()}`);

    mkdirSync(folder);
    const onHost = await newSession(app, folder);

    writeFileSync(join(folder, "memo.m4a"), CLIP);
    symlinkSync(outside, join(folder, "link"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(app.onHost(onHost), true);
    await app.setFunctionModel(owner(app), "transcriptionModel", "whisper-default");
    await app.setFunctionModel(owner(app), "transcriptionLanguage", "en");

    for (const blank of ["", " "]) {
        assert.match(
            await ask(onHost, "memo.m4a", { model: blank, language: blank }),
            /hola mundo/,
        );
        assert.equal(received.at(-1)?.fields.model, "whisper-default");
        assert.equal(received.at(-1)?.fields.language, "en");
    }

    assert.match(
        await ask(onHost, join(outside, "secret.m4a")),
        /outside this session's workspace/,
    );
    assert.match(await ask(onHost, "link/secret.m4a"), /outside this session's workspace/);
    // Its attachments stay in the server's upload folder: its own count, another conversation's do not.
    const heard = join(app.workspace.uploadDirectory(onHost), `${crypto.randomUUID()}-memo.m4a`);
    const elsewhere = await newSession(app, folder);
    const theirs = join(
        app.workspace.uploadDirectory(elsewhere),
        `${crypto.randomUUID()}-memo.m4a`,
    );

    writeFileSync(heard, CLIP);
    writeFileSync(theirs, CLIP);
    await say(app, elsewhere, "Listen", [
        { path: theirs, name: "memo.m4a", mime: "audio/mp4", size: CLIP.length },
    ]);
    assert.match(await ask(onHost, heard), /hola mundo/);
    assert.match(await ask(onHost, theirs), /not an attachment of this conversation/);
    // A workspace that holds the server's upload store still reads only its own uploads there.
    const broad = await newSession(app, root);

    assert.match(await ask(broad, theirs), /not an attachment of this conversation/);
    assert.equal(received.length, 3);
});

test("the tool is capped at 20 calls an hour per conversation", () => {
    const now = Date.now();
    const taken = Array.from({ length: 22 }, () => takeTranscriptionCall("c1", now));

    assert.equal(taken.filter(Boolean).length, 20);
    assert.equal(takeTranscriptionCall("c2", now), true);
    assert.equal(takeTranscriptionCall("c1", now + 3_600_001), true);
});

test("transcription routes reject invalid model and language before calling the service", async (t) => {
    const { app, post, received } = await fixture(t);
    const token = app.config.ownerToken;
    const audio = CLIP.toString("base64");

    for (const action of ["transcribe", "test"]) {
        for (const field of ["model", "language"]) {
            const rejected = await post(token, action, { audio, mime: "audio/wav", [field]: "!" });

            assert.equal(rejected.status, 400);
            assert.match(await rejected.text(), new RegExp(`${field} is not valid`));
        }
    }

    assert.equal(received.length, 0);
});

function cleanUpTranscription() {
    if (process.platform === "win32") {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } else {
        cleanUp();
    }
}
