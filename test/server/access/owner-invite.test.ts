import { cleanUp, openApp, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { ownerInviteCode } from "../../../src/launcher/phone-invite.ts";
import { createHandler } from "../../../src/server/http.ts";

const model = scriptedModel(() => fauxAssistantMessage([fauxText("ok")]));
const app = await openApp(model);

after(async () => {
    await app.close();
    cleanUp();
});

async function serving(localOwner: boolean, check: (port: number) => Promise<void>) {
    const options = { app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {}, localOwner };
    const server = createServer(createHandler(options));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        await check((server.address() as { port: number }).port);
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

test("the phone link is an owner invite that a device arriving through Serve can open", async () => {
    await serving(true, async (port) => {
        const code = await ownerInviteCode(port);

        assert.match(code ?? "", /^[a-z0-9]{10}$/);

        const page = await fetch(`http://127.0.0.1:${port}/join/${code}`, {
            headers: { "x-forwarded-for": "100.64.0.2" },
        });

        assert.match(await page.text(), /Sign in as owner/);
    });
});

test("a server that does not take this machine as its owner makes no invite", async () => {
    await serving(false, async (port) => {
        assert.equal(await ownerInviteCode(port), undefined);
    });
});
