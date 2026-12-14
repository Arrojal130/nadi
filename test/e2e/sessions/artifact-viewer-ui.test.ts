import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { lastText, loadTools, newSession, say, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

const v3 = Promise.withResolvers<void>();
const interactive = `<input aria-label="Artifact notes">
<script>
addEventListener('message', ({ data, source }) => {
    if (source !== parent || data !== 'focus-notes') return;
    const control = document.querySelector('input');
    control.focus();
    parent.postMessage({ artifactNotes: control.value }, '*');
});
document.querySelector('input').addEventListener('input', (event) =>
    parent.postMessage({ artifactNotes: event.target.value }, '*'));
</script>`;
const diagram =
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18"/></svg>';
const publish = (id: string, type: "svg" | "html", content: string) =>
    fauxAssistantMessage([fauxToolCall("artifact", { id, title: id, type, content })], {
        stopReason: "toolUse",
    });
const ui = uiFixture({
    model: scriptedModel(
        async (request) => {
            const { role, text } = lastText(request as never);

            if (role !== "user") {
                return fauxAssistantMessage([fauxText("Published.")]);
            }

            if (text === "draw diagram") {
                return publish("diagram", "svg", diagram);
            }

            if (text === "publish 3") {
                await v3.promise;
            }

            return text.startsWith("publish ")
                ? publish("reader", "html", `${interactive}<p>${text}</p>`)
                : fauxAssistantMessage([fauxText(text)]);
        },
        { pace: false },
    ),
});
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
const click = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const frame = ".artifact-panel .viewer iframe";
const draft = ".composer textarea";
const version = ".artifact-panel select[aria-label=Version]";
const exact = `.reply a[href$="/reader/1"]`;

async function openReaderDuringPublication() {
    await ui.ready;
    const source = await newSession(ui.app);

    await loadTools(ui.app, source, "artifact");
    await say(ui.app, source, "publish 1");
    await say(ui.app, source, "publish 2");
    await say(
        ui.app,
        source,
        `[Read here](/a/${source}/reader/1)\n\n${"Filler paragraph.\n\n".repeat(55)}`,
    );
    await ui.page.setViewport({ ...VIEWPORTS.desktop, width: 1440 });
    await ui.page.navigate(`${ui.base}/s/${source}`);
    await see(
        `document.querySelector('${exact}') && document.querySelector('${draft}')`,
        "transcript and draft",
    );
    await ui.page.type({ selector: draft }, "unsent chat draft");
    const publication = say(ui.app, source, "publish 3");

    try {
        await see(
            `document.querySelector('.transcript').textContent.includes('publish 3')`,
            "v3 turn started",
        );
        await ui.page.evaluate(
            `document.querySelector('${exact}').scrollIntoView({ block: 'center' })`,
        );
        // The scripted tap can beat the scroll event that exits follow-bottom. Wait as a reader would.
        await see(
            `document.querySelector('${exact}').closest('.scroller').parentElement.hasAttribute('data-jump-ready')`,
            "transcript recognizes the reader has left follow-bottom",
        );
        await click(exact);
        await see(
            `document.querySelector('${frame}')?.src.includes('/reader/1')`,
            "pinned older version",
        );
        await ui.page.evaluate(`
            const select = document.querySelector('${version}');
            select.value = '2';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        `);
        await see(
            `document.querySelector('${frame}')?.src.includes('/reader/2')`,
            "explicit version two",
        );
        await ui.page.evaluate(`
            window.originalArtifact = document.querySelector('${frame}');
            window.originalComposer = document.querySelector('${draft}');
            addEventListener('message', (event) => {
                if (event.source === window.originalArtifact.contentWindow) {
                    window.artifactNotes = event.data?.artifactNotes;
                }
            });
        `);
        await until(async () => {
            await ui.page.evaluate(
                "window.originalArtifact.contentWindow.postMessage('focus-notes', '*')",
            );

            return await ui.inPage<boolean>("return JSON.stringify(window.artifactNotes === '');");
        }, "sandboxed input focused");
        await ui.page.type(undefined, "kept in artifact");
        await see(`window.artifactNotes === 'kept in artifact'`, "input in v2");
    } finally {
        v3.resolve();
        await publication;
    }

    return source;
}

test(
    "the pinned frame and both inputs survive v3, resize, expand, restore and Back",
    real,
    async () => {
        const source = await openReaderDuringPublication();

        await see(`document.querySelector('${version} option[value="3"]')`, "v3 in picker");
        await ui.page.evaluate(
            `document.querySelector('[aria-label="Resize artifact viewer"]').focus()`,
        );
        const width = await ui.inPage<number>(
            `return JSON.stringify(document.querySelector('.artifact-panel').offsetWidth)`,
        );

        await ui.page.press("ArrowLeft");
        await see(
            `document.querySelector('.artifact-panel').offsetWidth > ${width}`,
            "keyboard resize",
        );
        await click(`.artifact-panel button[aria-label="Expand"]`);
        await see(
            `document.querySelector('.artifact-panel[data-layout="full"]')`,
            "expanded viewer",
        );
        await click(`.artifact-panel button[aria-label="Restore"]`);
        await see(
            `document.querySelector('.artifact-panel[data-layout="docked"]')`,
            "restored viewer",
        );
        await see(
            `(() => {
        const link = document.querySelector('${exact}');
        const viewport = link.closest('.scroller').getBoundingClientRect();
        const reading = link.getBoundingClientRect();
        return reading.top >= viewport.top && reading.bottom <= viewport.bottom;
    })()`,
            "the passage being read is still in view",
        );
        await ui.page.setViewport(VIEWPORTS.mobile);
        await see(
            `document.querySelector('.artifact-panel button[aria-label="Back"]')`,
            "phone Back control",
        );
        await ui.page.evaluate(`
        window.artifactNotes = null;
        document.querySelector('${frame}').contentWindow.postMessage('focus-notes', '*');
    `);
        await see(`window.artifactNotes === 'kept in artifact'`, "preserved sandbox input");
        assert.deepEqual(
            await ui.inPage(`
        const current = document.querySelector('${frame}');
        return JSON.stringify({
            same: current === window.originalArtifact,
            version: new URL(current.src).pathname,
            separate: document.querySelector('.artifact-panel a[aria-label="Open separately"]').href === current.src,
        });
    `),
            { same: true, version: `/a/${source}/reader/2`, separate: true },
        );
        await click(`.artifact-panel button[aria-label="Back"]`);
        await see(`!document.querySelector('.artifact-panel')`, "returned to chat");
        assert.deepEqual(
            await ui.inPage(`
        const box = document.querySelector('${draft}');
        return JSON.stringify([location.pathname, box === window.originalComposer, box.value]);
    `),
            [`/s/${source}`, true, "unsent chat draft"],
        );
    },
);

test("a latest link from another chat pins the source's exact version", real, async () => {
    const source = await newSession(ui.app);
    const reading = await newSession(ui.app);

    await loadTools(ui.app, source, "artifact");
    await say(ui.app, source, "publish 1");
    await say(ui.app, reading, `[Read deliverable](/a/${source}/reader/latest)`);
    await ui.page.navigate(`${ui.base}/s/${reading}`);
    const link = `.reply a[href$="/reader/latest"]`;

    await see(`document.querySelector('${link}')`, "foreign latest link");
    await click(link);
    await see(
        `document.querySelector('${frame}')?.src.includes('/a/${source}/reader/1')`,
        "resolved source version",
    );
    await say(ui.app, source, "publish 2");
    await ui.page.evaluate(`window.beforeReload = document.querySelector('${frame}')`);
    await click(`.artifact-panel button[aria-label="Reload"]`);
    await see(
        `(() => {
        const current = document.querySelector('${frame}');
        return current !== window.beforeReload && current?.src.includes('/a/${source}/reader/1');
    })()`,
        "reload stays pinned",
    );
    assert.equal(await ui.inPage(`return JSON.stringify(location.pathname);`), `/s/${reading}`);
});

test("an SVG card shows its real thumbnail and opens that exact version", real, async () => {
    const source = await newSession(ui.app);

    await loadTools(ui.app, source, "artifact");
    await say(ui.app, source, "draw diagram");
    await ui.page.setViewport(VIEWPORTS.desktop);
    await ui.page.navigate(`${ui.base}/s/${source}`);
    const gallery = `button[aria-label="Artifacts"]`;

    await see(`document.querySelector('${gallery} .badge')`, "SVG in artifact index");
    await click(gallery);
    await see(
        `document.querySelector('.artifact-thumbnail')?.naturalWidth > 0`,
        "SVG delivered as thumbnail",
    );
    await click(`.artifact-card:has(.artifact-thumbnail)`);
    await see(
        `document.querySelector('${frame}')?.src.endsWith('/a/${source}/diagram/1')`,
        "SVG in the same viewer",
    );
});
