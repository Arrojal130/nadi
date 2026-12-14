// Drop-in extensions: the owner's own modules in the data folder load like built-in ones, but only once turned on.
import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const dataDir = join(root, "data");
const dropIns = join(dataDir, "extensions");

/** A drop-in that imports Pi Durable and pi-ai by name (with `runEndTask`, which Pi Durable 1.6 renamed `hookTask`), offers a tool (with the old `content` result, which Om still reads), and blocks bash with a hook. It returns a frozen list. */
const shout = (suffix: string) => `/** Shout offers a tool that shouts${suffix}. */
import type { Host, Pocket } from "./_pocket.d.ts";
export type LegacyBrowserApi = Pocket;
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, hook, runEndTask, ToolTask } from "@earendil-works/pi-durable";

export const pocketApi = 1;
if (typeof runEndTask !== "function") throw new Error("runEndTask is gone");

export const toolGroups = { "shout-fixture": ["shout"] };

export default (host: Host) => {
	return Object.freeze([defineExtension({
		name: "shout",
		tools: [
			defineTool({
				name: "shout",
				description: "Shout",
				parameters: Type.Object({ text: Type.String() }),
				execute: async (args) => ({ content: [{ type: "text", text: args.text.toUpperCase() + "${suffix}" }] }),
			}),
		],
		hooks: [hook(ToolTask, { beforeTool: (call) => (call.name === "bash" ? { block: "no shell while shouting" } : undefined) })],
	})]);
};
`;

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.endsWith("shout hello")) {
        return call("shout", { text: "hello" });
    }

    if (text.endsWith("list files")) {
        return call("bash", { command: "ls" });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);

let app: App;

before(async () => {
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "shout.ts"), shout("!"));
    // The name of a built-in module: never loaded in its place.
    writeFileSync(
        join(dropIns, "goals.ts"),
        "export default () => { throw new Error('a drop-in must not replace a built-in'); };",
    );
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

const module = (file: string) => app.loader.list().filter((each) => each.file === file);

test("drop-ins are off until the owner turns them on, and cannot replace a built-in module", async () => {
    const [listed] = module("shout.ts");

    assert.equal(listed?.source, "drop-in");
    assert.equal(listed?.enabled, false);
    assert.deepEqual(
        module("goals.ts").map((each) => each.source),
        ["built-in"],
    );
    // Where the server keeps files is the owner's to know.
    const scoped = app.config.addUser("Sid", "guest", ["1"]).user;
    const seen = await app.extensions(scoped);

    assert.equal(seen.dropIns, undefined);
    assert.equal(seen.modules.find((each) => each.file === "shout.ts")?.path, undefined);
    assert.equal((await app.extensions(owner(app))).dropIns, dropIns);
    // Nadi's types beside the drop-ins: a link to them, never a module.
    assert.match(
        readFileSync(join(dropIns, "_pocket.d.ts"), "utf8"),
        /export type \{ Nadi as Pocket \} from "\.\/_nadi\.d\.ts"/,
    );
    assert.deepEqual(module("_pocket.d.ts"), []);
    assert.deepEqual(module("_nadi.d.ts"), []);
    assert.equal(
        realpathSync(join(dropIns, "_nadi.d.ts")),
        realpathSync(new URL("../../../types/nadi.d.ts", import.meta.url)),
    );
});

test("_pocket.d.ts: a link the owner pointed elsewhere stays, and only Pi Pocket's own copy is refreshed", async () => {
    const { linkTypes } = await import("../../../src/server/extension-runtime/reload.ts");
    const types = realpathSync(new URL("../../../types/nadi.d.ts", import.meta.url));
    const folder = join(root, "types-link");
    const elsewhere = join(root, "their-pocket.d.ts");
    const link = join(folder, "_pocket.d.ts");

    mkdirSync(folder, { recursive: true });
    writeFileSync(elsewhere, "export {};\n");
    symlinkSync(elsewhere, link, "file");
    linkTypes(folder, types);
    assert.equal(realpathSync(link), elsewhere);

    rmSync(link);
    symlinkSync(join(root, "owner-missing.d.ts"), link, "file");
    linkTypes(folder, types);
    assert.equal(readlinkSync(link), join(root, "owner-missing.d.ts"));

    rmSync(link);
    symlinkSync(new URL("../../../types/pocket.d.ts", import.meta.url), link, "file");
    linkTypes(folder, types);
    const alias = readFileSync(link, "utf8");

    assert.match(alias, /export type \* from "\.\/_nadi\.d\.ts"/);

    // Where links cannot be made, Nadi keeps a copy: a stale one is refreshed, a file of the owner's is not.
    rmSync(link);
    const legacy =
        "// A copy of Pi Pocket's types/pocket.d.ts: Pi Pocket refreshes it at each start. Edits here are lost.\n";

    writeFileSync(link, `${legacy}export type Old = 1;\n`);
    linkTypes(folder, types);
    assert.equal(readFileSync(link, "utf8"), alias);
    writeFileSync(link, "export type Mine = 1;\n");
    linkTypes(folder, types);
    assert.equal(readFileSync(link, "utf8"), "export type Mine = 1;\n");
});

test("an old install can regenerate confirmed managed links and compile its old import", async () => {
    const data = join(root, "upgraded-install");
    const folder = join(data, "extensions");
    const old = join(root, "fixture-store/nadi-old/share/pi-pocket/types/nadi.d.ts");
    const canonical = join(folder, "_nadi.d.ts");
    const legacy = join(folder, "_pocket.d.ts");
    const ownerFile = join(folder, "_owner.d.ts");
    const probe = join(folder, "_legacy-type-probe.mts");
    const compiler = fileURLToPath(
        new URL("../../../node_modules/typescript/bin/tsc", import.meta.url),
    );

    mkdirSync(folder, { recursive: true });
    mkdirSync(dirname(old), { recursive: true });
    writeFileSync(old, "export type Old = 1;\n");
    symlinkSync(old, canonical, "file");
    symlinkSync(old, legacy, "file");
    writeFileSync(ownerFile, "export type Owner = 1;\n");
    await (await openApp(model, data)).close();
    assert.equal(readlinkSync(canonical), old);
    assert.equal(readlinkSync(legacy), old);
    // The operator confirmed these two fixture links were generated by the previous install.
    rmSync(canonical);
    rmSync(legacy);
    await (await openApp(model, data)).close();
    assert.equal(readFileSync(ownerFile, "utf8"), "export type Owner = 1;\n");
    assert.equal(readFileSync(old, "utf8"), "export type Old = 1;\n");
    assert.equal(
        realpathSync(canonical),
        realpathSync(new URL("../../../types/nadi.d.ts", import.meta.url)),
    );

    writeFileSync(
        probe,
        `import type { Host, Pocket } from "./_pocket.d.ts";
import type { Nadi } from "./_nadi.d.ts";
export const legacy = (api: Pocket): Nadi => api;
export const current = (api: Nadi): Pocket => api;
export const version = (host: Host): string => host.nadiVersion;
// @ts-expect-error a broken alias must not silently become any
export const invalid: Pocket["version"] = "one";
`,
    );
    execFileSync(
        process.execPath,
        [
            compiler,
            "--strict",
            "--skipLibCheck",
            "--noEmit",
            "--module",
            "NodeNext",
            "--target",
            "esnext",
            probe,
        ],
        { cwd: folder, encoding: "utf8", stdio: "pipe" },
    );
});

test("a supported API declaration cannot hide an unsupported one in a server module", async () => {
    const file = "future.ts";

    writeFileSync(
        join(dropIns, file),
        'export const nadiApi = 1, pocketApi = 42; export default () => { throw new Error("ran setup"); };',
    );
    await assert.rejects(app.setExtensionEnabled(owner(app), file, true), /needs version 42/);
});

test("a drop-in that is on gives Pi its tools and hooks, reloads when edited, and goes away when deleted", async () => {
    await app.setExtensionEnabled(owner(app), "shout.ts", true);
    assert.deepEqual(module("shout.ts")[0]?.extensions, [
        {
            name: "shout",
            tools: ["shout"],
            readOnlyTools: [],
            hooks: ["beforeTool"],
            sections: [],
            wraps: [],
        },
    ]);
    const id = await newSession(app);

    await say(app, id, "shout hello");
    await say(app, id, "list files");
    const said = (await modelTexts(app, id)).join("\n");

    assert.match(said, /tool said: HELLO!/);
    assert.match(said, /no shell while shouting/, "its hook runs on the built-in bash tool");

    // The owner's tab hears when the edited file is reloaded.
    const tab = fakeTab(undefined, owner(app));

    await app.attach(tab.client);
    app.loader.watch();

    try {
        writeFileSync(join(dropIns, "shout.ts"), shout("!!"));
        const notices = () =>
            tab.events
                .filter((each) => each.event === "notice")
                .map((each) => String(each.data.message));

        await until(
            () => notices().includes("Reloaded shout.ts: shout"),
            "the edited file to be reloaded",
        );
        await say(app, id, "shout hello");
        assert.match((await modelTexts(app, id)).join("\n"), /tool said: HELLO!!/);

        rmSync(join(dropIns, "shout.ts"));
        await until(
            () => notices().includes("Removed the drop-in extension shout.ts."),
            "the deleted drop-in to be uninstalled",
        );
        assert.equal(app.loader.extensionNames().includes("shout"), false);
        assert.deepEqual(module("shout.ts"), []);
        assert.ok(!app.loader.toolGroups().some(({ file }) => file === "shout.ts"));
        assert.ok(!app.loader.pluginTools().some(({ file }) => file === "shout.ts"));
    } finally {
        app.detach(tab.client);
    }
});

/** A drop-in with one extension, and one tool in it when `tool` is given. */
const named = (extension: string, tool?: string) => `/** ${extension}, for the names test. */
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";

export default () =>
	defineExtension({
		name: "${extension}",
		tools: [${
            tool === undefined
                ? ""
                : `defineTool({ name: "${tool}", description: "x", parameters: Type.Object({}), execute: async () => ({ output: [{ type: "text", text: "${extension}" }] }) })`
        }],
	});
`;

test("a drop-in cannot take a name Nadi keeps: it is refused", async () => {
    const refused = async (file: string, source: string, why: RegExp) => {
        writeFileSync(join(dropIns, file), source);
        await assert.rejects(app.setExtensionEnabled(owner(app), file, true), why);
        assert.deepEqual(module(file)[0]?.extensions, [], `${file} installed nothing`);
    };

    // Lancet Guard's name, while the guard is off: turning it on later would replace the drop-in, and the drop-in
    // turned off would remove the guard.
    await refused("guard-twin.ts", named("pocket-guard"), /pocket-guard is Nadi's own/);
    await refused("my-bash.ts", named("my-bash", "bash"), /bash is a built-in tool's/);
});

test("only installed owned tools contribute; disable and rejected replacements do not publish grants", async () => {
    const file = "group-owner.ts";
    const path = join(dropIns, file);
    const marker = join(root, "group-owner-imported");
    const contribution = (group: string, name: string) =>
        `\nexport const toolGroups = { "${group}": ["${name}"] };`;
    const fixture = named("group-owner", "group_probe");
    const active = () => app.loader.toolGroups().find((module) => module.file === file);
    const generated = () => app.loader.pluginTools().find((module) => module.file === file);

    writeFileSync(
        path,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported");` +
            fixture +
            contribution("good", "group_probe"),
    );
    await app.loader.reload(file);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(active(), { file, status: "disabled", groups: {} });
    assert.deepEqual(generated(), { file, status: "disabled", tools: [] });
    await app.setExtensionEnabled(owner(app), file, true);
    assert.equal(existsSync(marker), true);
    assert.deepEqual(active(), { file, status: "active", groups: { good: ["group_probe"] } });
    assert.deepEqual(generated(), { file, status: "active", tools: ["group_probe"] });

    writeFileSync(path, fixture + `\nexport const toolGroupExclude = ["read"];`);
    await assert.rejects(app.loader.reload(file), /toolGroupExclude lists read/);
    writeFileSync(path, fixture + contribution("plugin:reserved.ts", "group_probe"));
    await assert.rejects(app.loader.reload(file), /lowercase letters, digits and hyphens/);
    writeFileSync(path, fixture + contribution("rejected", "read"));
    await assert.rejects(app.loader.reload(file), /read, which this module does not install/);
    assert.deepEqual(active(), {
        file,
        status: "reload-failed",
        groups: { good: ["group_probe"] },
    });
    writeFileSync(
        path,
        fixture.replace(
            'name: "group-owner"',
            'name: "group-owner", sections: [{ key: "INVALID" }]',
        ) + contribution("rejected", "group_probe"),
    );
    await assert.rejects(app.loader.reload(file), /Tagged section key "INVALID"/);
    assert.deepEqual(active(), {
        file,
        status: "reload-failed",
        groups: { good: ["group_probe"] },
    });

    assert.deepEqual(generated(), { file, status: "reload-failed", tools: ["group_probe"] });
    await app.setExtensionEnabled(owner(app), file, false);
    assert.deepEqual(active(), { file, status: "disabled", groups: {} });
    assert.deepEqual(generated(), { file, status: "disabled", tools: [] });
    await assert.rejects(
        app.setExtensionEnabled(owner(app), file, true),
        /Tagged section key "INVALID"/,
    );
    assert.deepEqual(active(), { file, status: "unavailable", groups: {} });
});
