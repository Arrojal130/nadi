import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

let app: App;
const requests: string[] = [];

before(async () => {
    const model = scriptedModel((request) => {
        const { text, role } = lastText(request as never);

        requests.push(JSON.stringify(request));

        if (role === "user" && text.includes("START_A_TEAM")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "start",
                        message: "Count the files.",
                        title: "",
                        model: "",
                        thinking: "",
                        to: "",
                        steer: false,
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });

    model.models.find((each) => each.id === "faux-1")!.reasoning = true;
    app = await openApp(model);
    const team = () => app.registeredTools().some(({ tool }) => tool.name === "team");

    assert.ok(team(), "on by default");
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", false);
    assert.ok(!team(), "off once the owner turns it off");
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
});
after(async () => {
    await app?.close();
    cleanUp();
});

test("a bot's linked session works with its tools, never as the bot", async () => {
    const { id } = await app.bots.create(owner(app), {
        name: "Persona",
        kind: "host",
        folder: work,
        instructions: "PERSONA_RULE: speak as Persona.",
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await app.toolPolicies.save(owner(app), id, { tools: ["read", "team"] });
    await say(app, id, "START_A_TEAM");
    const linked = () => requests.filter((each) => each.includes("<linked-session-message>"));

    await until(() => linked().length > 0, "the linked session's model call");
    assert.match(requests[0]!, /You are Persona[\s\S]*PERSONA_RULE/, "the bot itself has them");
    linked().forEach((each) => assert.doesNotMatch(each, /PERSONA_RULE|You are Persona/));
});

// With no count limit, the words are what keeps two agents from thanking each other without end (the spend limit is the brake).
test("the team tool and the linked message tell Pi that the answer comes by itself, and not to poll or acknowledge", async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), { thinkingLevel: "high" });
    await say(app, id, "START_A_TEAM");
    const started = app.sessions().find((session) => session.linkedFrom?.id === Number(id));

    assert.ok(started, "a linked session");
    assert.equal(started.title, "Count the files.");
    assert.equal((await app.agentState(started.id as never))?.thinkingLevel, "high");
    const source = (await modelTexts(app, id)).join("\n");

    assert.match(source, /Its final answer comes to you by itself when its run ends/);
    assert.match(source, /do not ask for it, and do not poll/);

    await until(
        async () =>
            (await modelTexts(app, started.id as never)).some((text) =>
                text.includes("<linked-session-message>"),
            ),
        "the first message",
    );
    const target = (await modelTexts(app, started.id as never)).join("\n");

    assert.match(target, /your final answer reaches it by itself when your run ends/);
    assert.match(target, /do not send thanks or acknowledgements/);
});
