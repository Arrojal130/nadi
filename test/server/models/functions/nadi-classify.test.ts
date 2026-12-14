import nadiClassify from "../../../../src/server/extensions/nadi-classify.ts";
import type { NadiHost } from "../../../../src/server/extension-runtime/host.ts";
import { EXPLICIT_ONLY_TOOLS } from "../../../../src/server/nadi/tools/tool-groups.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ClassifierAnswer, ImageContent } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

type Request = { purpose: string; questions: Record<string, unknown>; images?: ImageContent[] };
type Fake = (request: Request) => unknown;

function tools(
    skills: { name: string; description: string; filePath: string }[],
    fake: Fake,
    overrides: { host?: object; api?: object } = {},
) {
    const host = {
        classify: async (request: Request) => fake(request),
        skills: () => skills.map((skill) => ({ ...skill, baseDir: join(skill.filePath, "..") })),
        cwdOf: () => "/",
        ...overrides.host,
    } as unknown as NadiHost;
    const [classify, dryRun] = nadiClassify(host).tools!;
    const api = { conversationId: "c", ...overrides.api } as never;
    const context = { abortSignal: new AbortController().signal } as never;
    const run = async (tool: typeof classify, args: object) =>
        ((await tool!.execute(args as never, api, context)) as { output: { text: string }[] })
            .output[0]!.text;

    return {
        classify: (args: object) => run(classify, args),
        dryRun: (args: object) => run(dryRun, args),
    };
}

const choice = (name: string, p: number): ClassifierAnswer => ({
    type: "choice",
    choice: name,
    probabilities: { [name]: p, [name === "web" ? "other" : "web"]: 1 - p },
    confidence: p,
});
const bool = { type: "bool", instructions: "?", criteria: { true: "y", false: "n" } };

test("classify passes answers through, reports pending and refuses over 50 questions", async () => {
    const answers = { a: { type: "bool", probability: 0.9 } };
    let reply: unknown = { status: "answered", model: "m", answers, refused: [] };
    const { classify } = tools([], (request) => {
        assert.equal(Object.hasOwn(request, "images"), false);

        return reply;
    });
    const text = await classify({ state: {}, questions: { a: bool } });

    assert.match(text, /never permission/);
    assert.deepEqual(JSON.parse(text.split("\n")[1]!).answers, answers);

    reply = { status: "pending", reason: "unconfigured" };
    assert.match(await classify({ state: {}, questions: { a: bool } }), /Settings → Classifier/);

    const many = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`q${index}`, bool]));

    await assert.rejects(classify({ state: {}, questions: many }), /1 to 50/);
});

const firstPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==";
const secondPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const imageQuestions = { state: {}, questions: { a: bool } };
const reader = async () => ({ tools: [], callable: [{ name: "read" }] });

function imageTools(dir: string, fake: Fake) {
    return tools([], fake, {
        host: { cwdOf: () => dir, onHost: () => false, toolsAllowed: async () => () => true },
        api: { env: new NodeExecutionEnv({ cwd: dir }), agent: reader },
    });
}

test("classify sends workspace images in the supplied order", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "classify-images."));

    t.after(() => rmSync(dir, { recursive: true }));
    writeFileSync(join(dir, "first.png"), firstPng, "base64");
    writeFileSync(join(dir, "second.PNG"), secondPng, "base64");
    const calls: Request[] = [];
    const { classify } = imageTools(dir, (request) => {
        calls.push(request);

        return { status: "pending", reason: "unconfigured" };
    });

    await classify({ ...imageQuestions, images: [" second.PNG ", "first.png"] });

    assert.deepEqual(calls, [
        {
            purpose: "tool",
            ...imageQuestions,
            images: [secondPng, firstPng].map((data) => ({
                type: "image",
                mimeType: "image/png",
                data,
            })),
        },
    ]);
});

test("classify refuses invalid image lists without calling the classifier", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "classify-images."));

    t.after(() => rmSync(dir, { recursive: true }));
    writeFileSync(join(dir, "pic.png"), firstPng, "base64");
    writeFileSync(join(dir, "note.txt"), firstPng, "base64");
    const { classify } = imageTools(dir, () => assert.fail("classifier called"));

    await assert.rejects(classify({ ...imageQuestions, images: ["note.txt"] }), /reads PNG/);
    await assert.rejects(
        classify({ ...imageQuestions, images: ["pic.png", "missing.png"] }),
        /Could not read missing\.png/,
    );
    await assert.rejects(
        classify({ ...imageQuestions, images: Array(129).fill("pic.png") }),
        /128 images/,
    );
});

test("classify checks workspace, effective read and private Host owner before reading images", async () => {
    const env = new NodeExecutionEnv({ cwd: "/" });

    env.absolutePath = async () => assert.fail("image path resolved before permission checks");
    const host = {
        onHost: () => true,
        canReadVisionOnHost: async () => false,
        toolsAllowed: async () => () => true,
    };
    const api = { env, agent: reader };
    const noRead = { toolsAllowed: async () => () => false };
    const noReadTool = async () => ({ tools: [], callable: [] });

    for (const [args, overrides, error] of [
        [{}, {}, /needs a session with a workspace/],
        [api, noRead, /needs this bot's read permission/],
        [{ env, agent: noReadTool }, {}, /needs this bot's read permission/],
        [api, {}, /needs a private owner turn on Host/],
    ] as const) {
        const { classify } = tools([], () => assert.fail("classifier called"), {
            host: { ...host, ...overrides },
            api: args,
        });

        await assert.rejects(classify({ ...imageQuestions, images: ["pic.png"] }), error);
    }
});

test("the dry run tables skills from name and description, writes nothing and keeps pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl2."));
    const skills = ["alpha", "beta"].map((name) => {
        mkdirSync(join(dir, "shared", name), { recursive: true });
        const filePath = join(dir, "shared", name, "SKILL.md");

        writeFileSync(
            filePath,
            `---\nname: ${name}\nmetadata:\n  hermes:\n    category: web\n---\nSECRET BODY`,
        );

        return { name, description: `the ${name} skill`, filePath };
    });
    const before = readdirSync(join(dir, "shared"));
    const states: string[] = [];
    let first = true;
    const { dryRun } = tools(skills, (request) => {
        states.push(JSON.stringify(request));

        if (first) {
            first = false;

            return { status: "pending", reason: "timeout" };
        }

        return {
            status: "answered",
            model: "m",
            answers: { s0: choice("web", 0.5) },
            refused: [],
        };
    });
    const text = await dryRun({ categories: ["web", "devops"] });

    assert.match(text, /\| alpha \| shared \| .*pending \(timeout\)/);
    assert.match(text, /2 skills, 2 pending/);
    assert.ok(!states.join().includes("SECRET BODY"));
    assert.deepEqual(readdirSync(join(dir, "shared")), before);

    const second = tools(skills, () => ({
        status: "answered",
        model: "m",
        answers: { s0: choice("web", 0.5), s1: choice("other", 0.9) },
        refused: [],
    }));
    const table = await second.dryRun({});

    assert.match(table, /\| alpha \| shared \| web \| 0.50 \| other \| p < 0.6 \|/);
    assert.match(table, /\| beta \| shared \| other \| 0.90 \| web \| other \|/);
    assert.match(table, /2 skills that declare .*: 1 match; differ: beta/);
    rmSync(dir, { recursive: true });
});

test("both tools are recorded as explicit-only", () => {
    assert.ok("classify" in EXPLICIT_ONLY_TOOLS && "skill_sort_dry_run" in EXPLICIT_ONLY_TOOLS);
});
