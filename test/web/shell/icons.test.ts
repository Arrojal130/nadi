import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Keep ui.js's real htm/Preact rendering without booting the browser session.
const stubs: Record<string, string> = {
    "./gestures.js": "export const useDragToClose = null;",
    "../sessions/stream/store.js": `export let actions, closeSheet, filesShown, navigate, notify, openSheet, store;`,
    "../sessions/settings/artifact-target.js": "export const openArtifact = null;",
    dompurify: "export default { addHook() {} };",
};

const hooks = registerHooks({
    resolve(specifier, context, next) {
        const stub = stubs[specifier];

        if (stub && context.parentURL?.endsWith("/web/shell/ui.js")) {
            return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
        }

        return next(specifier, context);
    },
});

Object.assign(globalThis, {
    document: new EventTarget(),
    addEventListener() {},
    matchMedia: () => ({}),
});
// @ts-expect-error Browser module without declarations.
const { Icon, iconPath } = await import("../../../web/shell/ui.js");

hooks.deregister();

test("only named Stop is filled; custom paths and other action icons stay stroked", () => {
    for (const name of ["stop", "voice-transcribe", "play", "filter", "sort"]) {
        const { props } = Icon({ name });

        assert.match(iconPath(name), /^M\d/);
        assert.equal(props.children.props.d, iconPath(name));
        assert.equal(props.fill, name === "stop" ? "currentColor" : "none");
        assert.equal(props.stroke, name === "stop" ? "none" : "currentColor");
    }

    const { props } = Icon({ name: "stop", path: "M1 2h3" });

    assert.equal(props.children.props.d, "M1 2h3");
    assert.equal(props.fill, "none");
    assert.equal(props.stroke, "currentColor");
});
