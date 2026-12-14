import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AutoReviewDoc } from "../../../src/server/nadi/tools/auto-review.ts";
import {
    cleanUp,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";

after(cleanUp);

test("stored auto-review preferences stay readable and inactive", async () => {
    let checked = false;
    const fixture = scriptedModel((request) => {
        if (JSON.stringify(request).includes("fast safety checker")) {
            checked = true;

            return fauxAssistantMessage([fauxText('{"decision":"ask","reason":"fixture"}')]);
        }

        return lastText(request as never).role === "user"
            ? fauxAssistantMessage(
                  [fauxToolCall("write", { path: "legacy-review.txt", content: "done" })],
                  { stopReason: "toolUse" },
              )
            : fauxAssistantMessage([fauxText("finished")]);
    });
    const data = join(root, "legacy-review");
    let app = await openApp(fixture, data, undefined, { mainBot: true });

    try {
        const { id } = await app.bots.create(owner(app), {
            name: "Scout",
            kind: "host",
            folder: work,
        });

        await app.commands.configure(id, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
        });
        await app.harness.commit(async (tx) => {
            (await tx.doc(AutoReviewDoc)).on = true;
        }, context);
        await app.close();
        app = await openApp(fixture, data, undefined, { mainBot: true });
        assert.equal((await app.harness.snapshot(AutoReviewDoc, context))?.on, true);
        await say(app, id, "Save the fixture.");
        assert.equal(readFileSync(join(work, "legacy-review.txt"), "utf8"), "done");
        assert.equal(checked, false);
        assert.equal(app.approvals.forConversation(id).length, 0);
    } finally {
        await app.close();
    }
});
