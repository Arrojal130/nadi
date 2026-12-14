// The extension loader on its own, with a real registry: a version that fails part way through installing, a load that
// never finishes, and who hears about it all.
import {
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner as appOwner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createRegistry, UsageDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ExtensionWebs } from "../../../src/server/extension-runtime/extension-web.ts";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";
import { ExtensionLoader } from "../../../src/server/extension-runtime/reload.ts";

after(cleanUp);

/** What the test modules reach on `globalThis`: gates to hold their import, and counts of their cleanups. */
const shared = globalThis as unknown as {
    gates?: Record<string, Promise<void>>;
    cleaned?: Record<string, number>;
    checkpointIdentity?: unknown;
    startupSteps?: string[];
};

shared.gates = {};
shared.cleaned = {};

let folders = 0;

/** A loader on fresh folders, with every drop-in on. */
function setUp(loadLimitMs?: number, changed?: () => void) {
    const directory = join(root, `loader-${++folders}`);
    const builtIn = join(directory, "built-in");
    const dropIn = join(directory, "drop-ins");

    mkdirSync(builtIn, { recursive: true });
    mkdirSync(dropIn, { recursive: true });

    const registry = createRegistry();
    const notices: { to: string; level: string; message: string }[] = [];
    const host = {
        notice: (level: string, message: string) =>
            notices.push({ to: "everyone", level, message }),
    } as unknown as NadiHost;
    const webs = new ExtensionWebs(changed === undefined ? {} : { changed });
    const choices: Record<string, boolean> = {};
    const loader = new ExtensionLoader(
        registry,
        host,
        { builtIn, dropIn },
        (file) => choices[file] ?? true,
        {
            webs,
            notify: (level, message) => notices.push({ to: "owner", level, message }),
            persistChoices: (updates) => Object.assign(choices, updates),
            ...(loadLimitMs === undefined ? {} : { loadLimitMs }),
        },
    );
    const installed = () =>
        registry
            .snapshot()
            .installed()
            .filter((extension) => extension.name.startsWith("t-"))
            .map((extension) => `${extension.name}@${(extension as { v?: number }).v}`);

    return { builtIn, dropIn, notices, webs, loader, installed, choices };
}

/** A module that adds a route answering its version, and one extension. */
const gated = (name: string, version: number) => `/** ${name}, version ${version}. */
export default (_host, web) => {
	web.route("GET", "v", () => ({ v: ${version} }));
	return { name: "t-${name}", v: ${version} };
};
`;

/** A gate the test opens by hand. */
function gate(name: string): () => void {
    let open!: () => void;

    shared.gates![name] = new Promise<void>((resolve) => (open = resolve));

    return open;
}

const owner = { role: "owner" as const };

const answer = (webs: ExtensionWebs, module: string) => {
    const found = webs.match(module, "GET", ["v"], owner);

    return found !== undefined && "route" in found
        ? (found.route.handle({} as never) as { v?: unknown })
        : undefined;
};

test("legacy drop-in documents write through frozen helper definitions, reload, and restart", async () => {
    const data = join(root, "legacy-documents");
    const dropIn = join(data, "extensions");
    const file = join(dropIn, "legacy.ts");
    const source = (amount: number) => `/** Legacy documents. */
import { defineExtension, UsageDoc } from "@earendil-works/pi-durable";
import { Legacy, Family, Explicit } from "./legacy/docs.ts";
if (UsageDoc !== globalThis.checkpointIdentity) throw new Error("Durable identity changed");
export default () => defineExtension({ name: "legacy-documents", tools: [{
    name: "legacy_documents", description: "Count", parameters: { type: "object", properties: { read: { type: "boolean" } } },
    execute: async (args, api, context) => {
        if (!args.read) await api.commit(async tx => {
            (await tx.doc(Legacy, api.conversationId)).count += ${amount};
            (await tx.doc(Family, api.conversationId, "one", null)).count += ${amount};
            (await tx.doc(Explicit, api.conversationId)).count += ${amount};
        }, context);
        const a = await api.snapshot(Legacy, api.conversationId, context);
        const b = await api.snapshot(Family, api.conversationId, "one", context);
        const c = await api.snapshot(Explicit, api.conversationId, context);
        return { output: [{ type: "text", text: a.count + "/" + b.count + "/" + c.count }] };
    }
}] });`;

    mkdirSync(join(dropIn, "legacy"), { recursive: true });
    writeFileSync(
        join(dropIn, "legacy", "docs.ts"),
        `
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
const definition = Object.freeze({ kind: "x.legacy.count", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({ count: 0 }) });
export const Legacy = defineDoc(definition);
export const Family = defineDocFamily(Object.freeze({ ...definition, kind: "x.legacy.family", family: true }));
const checkpointWhen = () => true;
export const Explicit = defineDoc({ ...definition, kind: "x.legacy.explicit", checkpointWhen });
if ("checkpointWhen" in definition || Explicit.definition.checkpointWhen !== checkpointWhen) throw new Error("Definition changed");
`,
    );
    writeFileSync(file, source(1));
    shared.checkpointIdentity = UsageDoc;

    const model = () =>
        scriptedModel((input) => {
            const { role, text } = lastText(input as never);

            return role === "toolResult"
                ? fauxAssistantMessage([fauxText(text)])
                : fauxAssistantMessage(
                      [fauxToolCall("legacy_documents", { read: text.includes("read") })],
                      { stopReason: "toolUse" },
                  );
        });
    let app = await openApp(model(), data);

    try {
        const tab = fakeTab(undefined, appOwner(app));

        app.attach(tab.client);
        await app.setExtensionEnabled(appOwner(app), "legacy.ts", true);
        const warnings = tab.events.filter(
            (event) =>
                event.event === "notice" &&
                String(event.data.message).includes("has no checkpointWhen"),
        );

        assert.equal(warnings.length, 2);
        assert.ok(
            warnings.every((event) =>
                String(event.data.message).startsWith("legacy: document x.legacy."),
            ),
        );
        const id = await newSession(app);

        await say(app, id, "count");
        assert.match((await modelTexts(app, id)).at(-1)!, /1\/1\/1/);
        writeFileSync(file, source(2));
        await app.loader.reload("legacy.ts");
        await say(app, id, "count again");
        assert.match((await modelTexts(app, id)).at(-1)!, /3\/3\/3/);
        await app.close();
        app = await openApp(model(), data);
        await say(app, id, "read");
        assert.match((await modelTexts(app, id)).at(-1)!, /3\/3\/3/);
    } finally {
        await app.close();
    }
});

test("startup imports enabled built-ins in parallel but installs and reports failures in order", async (t) => {
    const { builtIn, dropIn, loader, installed, notices, choices } = setUp();
    const release = gate("startup-import");
    const steps: string[] = [];

    shared.startupSteps = steps;

    t.after(() => loader.close());
    choices["diagrams.ts"] = false;
    writeFileSync(
        join(builtIn, "prompt.ts"),
        'await globalThis.gates["startup-import"];\n' + gated("prompt", 1),
    );
    writeFileSync(join(builtIn, "artifacts.ts"), 'throw new Error("startup artifact failed");');
    writeFileSync(
        join(builtIn, "browser.ts"),
        'globalThis.startupSteps.push("browser imported");\n' + gated("browser", 1),
    );
    writeFileSync(
        join(builtIn, "diagrams.ts"),
        'globalThis.startupSteps.push("disabled imported");',
    );
    writeFileSync(
        join(dropIn, "extra.ts"),
        'globalThis.startupSteps.push("drop-in imported");\n' + gated("extra", 1),
    );
    const loading = loader.loadAll();

    try {
        await until(
            () => steps.includes("browser imported"),
            "later built-in import while prompt is blocked",
        );
        assert.deepEqual(steps, ["browser imported"]);
        assert.deepEqual(installed(), []);
        assert.equal(notices.length, 0);
    } finally {
        release();
        await loading;
    }

    assert.deepEqual(installed(), ["t-prompt@1", "t-browser@1", "t-extra@1"]);
    assert.deepEqual(steps, ["browser imported", "drop-in imported"]);
    assert.match(notices[0]!.message, /artifacts\.ts failed to load: startup artifact failed/);
    assert.equal(notices.length, 1);
});

test("an exclusive startup fallback disables the failed preference and refuses its direct reload", async (t) => {
    const { builtIn, loader, installed, choices } = setUp();
    const preferred = join(builtIn, "nadi-samskara.ts");

    t.after(() => loader.close());
    writeFileSync(join(builtIn, "memory.ts"), gated("fallback", 1));
    writeFileSync(preferred, 'throw new Error("cannot start");');
    await loader.loadAll();
    assert.deepEqual(installed(), ["t-fallback@1"]);
    assert.equal(choices["nadi-samskara.ts"], false);

    // An enabled choice left on disk (for example if startup could not persist its resolution).
    choices["nadi-samskara.ts"] = true;
    writeFileSync(preferred, gated("preferred", 1));
    await assert.rejects(loader.reload("nadi-samskara.ts"), /memory\.ts.*exclusive group/);
    assert.deepEqual(installed(), ["t-fallback@1"]);
});

test("an overtaken exclusive swap rejects without committing choices", async (t) => {
    const { builtIn, loader, installed, choices } = setUp();
    const release = gate("exclusive-swap");
    const file = "nadi-samskara.ts";

    t.after(() => loader.close());
    choices[file] = false;
    writeFileSync(join(builtIn, "memory.ts"), gated("fallback", 1));
    writeFileSync(
        join(builtIn, file),
        'await globalThis.gates["exclusive-swap"];\n' + gated("preferred", 1),
    );
    await loader.loadAll();

    const pending = loader.swapEnable(file, ["memory.ts"], () => {
        choices[file] = true;
    });

    await loader.apply(file);
    release();
    await assert.rejects(pending, /superseded/);
    assert.equal(choices[file], false);
    assert.deepEqual(installed(), ["t-fallback@1"]);
});

test("built-ins cannot publish another module's contributed tool name", async (t) => {
    const { builtIn, dropIn, loader, webs, installed } = setUp();

    t.after(() => loader.close());
    const source = (name: string, version: number) =>
        gated(name, version).replace(
            `v: ${version} };`,
            `v: ${version}, tools: [{ name: "contributed_probe", description: "Fixture", parameters: {}, execute: () => ({ output: [] }) }] };`,
        );
    const declaration = `\nexport const toolGroups = { "probe-group": ["contributed_probe"] };`;

    writeFileSync(join(dropIn, "probe.ts"), source("probe", 1) + declaration);
    await loader.reload("probe.ts");
    assert.deepEqual(installed(), ["t-probe@1"]);
    writeFileSync(join(builtIn, "builtin-probe.ts"), source("builtin-probe", 2));
    await assert.rejects(loader.reload("builtin-probe.ts"), /contributed_probe/);
    assert.deepEqual(installed(), ["t-probe@1"]);
    assert.equal(answer(webs, "builtin-probe"), undefined);
    assert.deepEqual(loader.toolGroups().find(({ file }) => file === "probe.ts")?.groups, {
        "probe-group": ["contributed_probe"],
    });
});

test("a version that fails part way through installing leaves the version before whole", async () => {
    const { dropIn, loader, webs, installed } = setUp();
    const module = (version: number, extra: string) => `/** Halves, version ${version}. */
export default (_host, web) => {
	web.route("GET", "v", () => ({ v: ${version} }));
	web.onDispose(() => { globalThis.cleaned.halves = (globalThis.cleaned.halves ?? 0) + 1; });
	return [{ name: "t-halves-a", v: ${version} }, ${extra}];
};
`;

    writeFileSync(join(dropIn, "halves.ts"), module(1, `{ name: "t-halves-b", v: 1 }`));
    await loader.reload("halves.ts");
    assert.deepEqual(installed(), ["t-halves-a@1", "t-halves-b@1"]);

    // The second extension of version 2 is refused by the registry (a bad section key), after the first installed.
    writeFileSync(
        join(dropIn, "halves.ts"),
        module(2, `{ name: "t-halves-c", v: 2, sections: [{ key: "BAD" }] }`),
    );
    await assert.rejects(loader.reload("halves.ts"), /Tagged section key "BAD"/);
    assert.deepEqual(installed(), ["t-halves-a@1", "t-halves-b@1"]);
    assert.deepEqual(answer(webs, "halves"), { v: 1 });
    // Version 2's own cleanup ran; version 1's did not.
    assert.equal(shared.cleaned!.halves, 1);
});

test("what the loader says about modules goes to the owner alone", async () => {
    const { dropIn, loader, notices } = setUp();

    writeFileSync(join(dropIn, "tell.ts"), gated("tell", 1));
    await loader.reload("tell.ts");
    loader.watch();

    try {
        // An edit that fails to load names what failed: words for the owner, as they can quote a secret.
        writeFileSync(
            join(dropIn, "tell.ts"),
            `/** Tell. */\nexport default () => { throw new Error("provider said sk-not-for-guests"); };\n`,
        );
        await until(
            () => notices.some((each) => /sk-not-for-guests/.test(each.message)),
            "the failure is told",
        );
        assert.ok(notices.every((each) => each.to === "owner"));
    } finally {
        await loader.close();
    }
});

test("a load that never finishes fails after the limit, and installs nothing if it finishes later", async () => {
    const { dropIn, loader, webs } = setUp(200);

    writeFileSync(
        join(dropIn, "stuck.ts"),
        `/** Stuck: waits for ever while it sets up. */
export default async (_host, web) => {
	web.route("GET", "v", () => ({ v: "stuck" }));
	await globalThis.gates.stuck;
};
`,
    );
    const open = gate("stuck");

    await assert.rejects(
        loader.reload("stuck.ts"),
        /did not finish loading in time \(0\.2 s at most/,
    );
    open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(answer(webs, "stuck"), undefined);
});

test("a new version with other tools tells the tabs, though its browser module stayed the same", async () => {
    let told = 0;
    const { dropIn, loader } = setUp(undefined, () => told++);
    const module = (tool: string) => `/** Tooled. */
export default (_host, web) => {
	web.client("tooled.js", { access: "view" });
	return { name: "t-tooled", tools: [{ name: "${tool}", description: "", parameters: { type: "object" }, execute: () => {} }] };
};
`;

    writeFileSync(join(dropIn, "tooled.js"), "export default () => {};\n");
    writeFileSync(join(dropIn, "tooled.ts"), module("tooled_a"));
    await loader.reload("tooled.ts");
    // Its browser module may now describe the new tool's calls, and no longer the old one's.
    writeFileSync(join(dropIn, "tooled.ts"), module("tooled_b"));
    await loader.reload("tooled.ts");
    assert.equal(told, 2);
});
