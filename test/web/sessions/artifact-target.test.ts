import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Exercise the real opener without starting the browser store or an event stream.
const fakeStore = `
    export let sheet;
    export const rooms = new Map();
    export function openSheet(next) { sheet = next; }
    export function uiOf(id) { return rooms.get(id) ?? { view: {} }; }
`;
const stub = `data:text/javascript,${encodeURIComponent(fakeStore)}`;
const hooks = registerHooks({
    resolve(specifier, context, next) {
        if (
            specifier === "../stream/store.js" &&
            context.parentURL?.endsWith("/artifact-target.js")
        ) {
            return { url: stub, shortCircuit: true };
        }

        return next(specifier, context);
    },
});
// @ts-expect-error Browser module without declarations.
const { openArtifact } = await import("../../../web/sessions/settings/artifact-target.js");
const opened = await import(stub);

hooks.deregister();

const report = (versions: number[]) => ({
    id: "report",
    versions: versions.map((version) => ({ version })),
});

function index(id: number, versions: number[]) {
    opened.rooms.set(id, { view: { conversation: { id }, artifacts: [report(versions)] } });
}

test("same ID in two chats: latest is from the named source and stays pinned", () => {
    index(7, [1, 2]);
    index(8, [1, 2, 3, 4]);
    assert.equal(openArtifact({ conversationId: 7, id: "report" }), true);
    const { target } = opened.sheet;

    index(7, [1, 2, 3]);
    assert.equal(target.conversationId, 7);
    assert.equal(target.version, 2);
    assert.equal(target.resolvedVersion, undefined);

    openArtifact({ conversationId: 7, id: "report" });
    assert.equal(opened.sheet.target.version, 3);
});

test("Group opens exactly a posted version and never falls back to private room metadata", () => {
    index(7, [1, 2, 3, 4]);
    const target = { conversationId: 7, id: "report", artifact: { ...report([1, 3]), roomId: 7 } };

    assert.equal(openArtifact({ ...target, version: 1 }), true);
    const sheet = opened.sheet;

    assert.equal(sheet.target.version, 1);
    assert.equal(openArtifact({ ...target, version: 2 }), false);
    assert.equal(opened.sheet, sheet);
    assert.equal(openArtifact(target), true);
    assert.equal(opened.sheet.target.version, 3);
});

test("a foreign latest link requests the existing route once and pins its resolved version", async (t) => {
    const requests = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response("synthetic artifact", { headers: { "X-Nadi-Artifact-Version": "2" } }),
    );

    assert.equal(openArtifact({ conversationId: 91, id: "report" }), true);
    const { resolvedVersion } = opened.sheet.target;

    assert.equal(await resolvedVersion, 2);
    assert.deepEqual(
        requests.mock.calls.map(({ arguments: args }) => args[0]),
        ["/a/91/report/latest"],
    );
});

test("foreign latest without successful version metadata does not produce a frame version", async (t) => {
    const headers = { "X-Nadi-Artifact-Version": "7" };

    t.mock.method(
        globalThis,
        "fetch",
        async () => new Response("unavailable", { status: 404, headers }),
    );
    openArtifact({ conversationId: 92, id: "report" });
    assert.equal(await opened.sheet.target.resolvedVersion, undefined);
});
