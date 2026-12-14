// JIT capability requests (`request_capability`): owner-only approval card, same-turn activation,
// crash-safe 1-turn auto-revert, 3rd-use Pin promotion, MCP read/write warnings, privileged caps,
// skills, and delegation bubbling to the parent conversation.
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    modelTexts,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PromptInput } from "@earendil-works/pi-durable";

import {
    BotPoliciesDoc,
    CapTempCountsDoc,
    McpCatalogDoc,
    McpServersDoc,
} from "../../../src/server/storage/docs.ts";

process.env.NOID_DOCKER = "false";

/**
 * Supports:
 * - "call TOOL {json}" -> calls TOOL, then replies "tool: <result>"
 * - "chain TOOL1 {json1} THEN TOOL2 {json2}" -> calls TOOL1, then on its toolResult calls TOOL2 in the SAME turn!
 */
const pendingChain = new Map<string, { tool: string; args: Parameters<typeof fauxToolCall>[1] }>();

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        const follow = pendingChain.get("next");

        if (follow !== undefined) {
            pendingChain.delete("next");

            return fauxAssistantMessage([fauxToolCall(follow.tool, follow.args)], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText(`tool: ${text}`)]);
    }

    const chainMatch = /^chain (\w+) (\{.*\}) THEN (\w+) (\{.*\})$/s.exec(text);

    if (chainMatch !== null) {
        pendingChain.set("next", { tool: chainMatch[3]!, args: JSON.parse(chainMatch[4]!) });

        return fauxAssistantMessage([fauxToolCall(chainMatch[1]!, JSON.parse(chainMatch[2]!))], {
            stopReason: "toolUse",
        });
    }

    const callMatch = /^call (\w+) (.*)$/s.exec(text);

    if (callMatch !== null) {
        return fauxAssistantMessage([fauxToolCall(callMatch[1]!, JSON.parse(callMatch[2]!))], {
            stopReason: "toolUse",
        });
    }

    // Delegated brief containing "DELEGATE_CALL tool {json}"
    const delegMatch = /DELEGATE_CALL (\w+) (\{.*\})/s.exec(text);

    if (delegMatch !== null) {
        return fauxAssistantMessage([fauxToolCall(delegMatch[1]!, JSON.parse(delegMatch[2]!))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

let app: App;

before(async () => {
    const skillDir = join(home, ".agents", "skills", "jit-test-skill");

    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: jit-test-skill\ndescription: JIT test skill\n---\nInstructions.\n",
    );
    app = await openApp(scriptedModel(route), join(root, "jit-cap"), undefined, { mainBot: true });
    const main = app.bots.list().find((each) => each.bot.main)!.conversationId;

    await app.commands.configure(main, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
});

after(async () => {
    await app.close();
    cleanUp();
});

async function configureFaux(id: ConversationId) {
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
}

async function send(id: ConversationId, text: string) {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function lastReply(id: ConversationId) {
    return (await modelTexts(app, id)).at(-1) ?? "";
}

test("request_capability: This turn only activates same-turn tool, enforces unscoped owner, and auto-reverts after turn", async () => {
    const me = owner(app);
    const { id } = await app.bots.create(
        me,
        { name: "Reader Bot", role: "Reads files", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(id);
    await app.toolPolicies.save(me, id, {
        skills: { mode: "allow", skills: [], preloadSkills: [] },
    });

    assert.equal((await app.toolPolicies.allows(id, context))("write"), false);

    const outFile = join(work, "jit-written.txt");
    const prompt = `chain request_capability ${JSON.stringify({
        kind: "tool",
        name: "write",
        reason: "Need to save summary file",
    })} THEN write ${JSON.stringify({ path: outFile, content: "hello-jit" })}`;

    const turn = send(id, prompt);

    await until(
        () => app.approvals.forConversation(id).some((a) => a.tool === "request_capability"),
        "JIT card shown",
    );
    const card = app.approvals.forConversation(id).find((a) => a.tool === "request_capability")!;

    assert.equal(card.ownerOnly, true);
    // Scoped owner must be rejected on ownerOnly JIT cards.
    await assert.rejects(
        () =>
            app.answerApproval(card.id, true, { ...me, sessions: [String(id)] }, false, {
                decision: "This turn only",
            }),
        { status: 403 },
    );
    assert.equal(
        await app.answerApproval(card.id, true, me, false, { decision: "This turn only" }),
        true,
    );
    await turn;

    // File was written in the SAME turn!
    const replyText = await lastReply(id);

    assert.equal(
        existsSync(outFile),
        true,
        `expected file written in same turn; reply=${replyText}`,
    );
    assert.equal(readFileSync(outFile, "utf8"), "hello-jit");

    // Ephemeral grant auto-reverts once the turn ends.
    await until(
        async () => !(await app.toolPolicies.allows(id, context))("write"),
        "auto-reverted",
    );
    assert.equal((await app.toolPolicies.allows(id, context))("write"), false);
});

test("request_capability: 3rd temporary request highlights Pin to <Bot> (used 3×) and persists permanently", async () => {
    const me = owner(app);
    const { id, bot } = await app.bots.create(
        me,
        { name: "Pin Bot", role: "Tests 3x pin", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(id);
    await app.toolPolicies.save(me, id, {
        skills: { mode: "allow", skills: [], preloadSkills: [] },
    });

    // 1st and 2nd temporary grants.
    for (let attempt = 1; attempt <= 2; attempt++) {
        const turn = send(
            id,
            `call request_capability ${JSON.stringify({
                kind: "tool",
                name: "edit",
                reason: `Temp edit #${attempt}`,
            })}`,
        );

        await until(
            () => app.approvals.forConversation(id).some((a) => a.tool === "request_capability"),
            `temp card ${attempt}`,
        );
        const card = app.approvals.forConversation(id)[0]!;
        const labels = card.form!.fields[0]!.choices.map((c) => c.label);

        assert.equal(labels[0], "Grant to Pin Bot");
        await app.answerApproval(card.id, true, me, false, { decision: "This turn only" });
        await turn;
    }

    // 3rd request highlights "Pin to Pin Bot (used 3×)".
    const third = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "tool",
            name: "edit",
            reason: "Third edit",
        })}`,
    );

    await until(
        () => app.approvals.forConversation(id).some((a) => a.tool === "request_capability"),
        "3rd card",
    );
    const thirdCard = app.approvals.forConversation(id)[0]!;
    const thirdLabels = thirdCard.form!.fields[0]!.choices.map((c) => c.label);

    assert.equal(thirdLabels[0], "Pin to Pin Bot (used 3×)");
    await app.answerApproval(thirdCard.id, true, me, false, {
        decision: "Pin to Pin Bot (used 3×)",
    });
    await third;

    // Now permanently granted and temp count cleared.
    assert.equal((await app.toolPolicies.allows(id, context))("edit"), true);
    const counts = (await app.harness.snapshot(CapTempCountsDoc, context))?.counts ?? {};

    assert.equal(counts[`${bot.id}::tool:edit`], undefined);
});

test("request_capability: MCP read vs write warning, privileged system cap warning, host desktop refusal & skill grant", async (t) => {
    const me = owner(app);

    t.mock.method(app.mcp, "isEnabled", () => true);
    await app.harness.commit(async (tx) => {
        const servers = await tx.doc(McpServersDoc);
        const catalog = await tx.doc(McpCatalogDoc);

        servers.servers = [
            {
                name: "acme-mcphub",
                url: "https://hub.example/mcp",
                enabled: true,
                timeout: 30,
                generation: 1,
                exposure: "direct",
            },
        ];
        catalog.entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: Date.now(), toolCount: 4 },
                tools: [
                    {
                        name: "brain-vault-note_read",
                        description: "Read",
                        inputSchema: { type: "object" },
                        digest: "r1",
                    },
                    {
                        name: "brain-vault-note_create",
                        description: "Create",
                        inputSchema: { type: "object" },
                        digest: "w1",
                    },
                    {
                        name: "samsk-samsk_search",
                        description: "Search",
                        inputSchema: { type: "object" },
                        digest: "r2",
                    },
                    {
                        name: "samsk-samsk_add",
                        description: "Add",
                        inputSchema: { type: "object" },
                        digest: "w2",
                    },
                ],
            },
        ];
    }, context);
    await app.mcp.syncExtensions();

    const { id, bot } = await app.bots.create(
        me,
        { name: "Scoped Specialist", role: "Specialist", kind: "host", folder: work },
        undefined,
        {
            tools: ["read", "request_capability"],
            skills: [],
            system: {
                mail: false,
                chatSearch: false,
                botSettings: false,
                sessionTools: false,
                desktop: false,
            },
        },
    );

    await configureFaux(id);
    await app.toolPolicies.save(me, id, {
        skills: { mode: "allow", skills: [], preloadSkills: [] },
    });

    // 1. Desktop refused cleanly on Host bot without popping a card.
    await send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "system",
            name: "desktop",
            reason: "Want desktop",
        })}`,
    );
    assert.match(await lastReply(id), /Computer bots/);

    // 2. Privileged sessionTools shows warning and Reject leaves it off.
    const privTurn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "system",
            name: "sessionTools",
            reason: "Inspect sessions",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "priv card");
    const privCard = app.approvals.forConversation(id)[0]!;

    assert.match(privCard.form!.text ?? "", /PRIVILEGED CAPABILITY/);
    await app.answerApproval(privCard.id, true, me, false, { decision: "Reject" });
    await privTurn;
    assert.equal((await app.toolPolicies.allows(id, context))("sessions"), false);

    // 3. MCP full mode shows WRITE ACCESS warning; permanent grant persists to policy.
    const mcpTurn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "mcp",
            name: "brain-vault",
            mode: "full",
            reason: "Create note",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "mcp card");
    const mcpCard = app.approvals.forConversation(id)[0]!;

    assert.match(mcpCard.form!.text ?? "", /WRITE ACCESS/);
    await app.answerApproval(mcpCard.id, true, me, false, {
        decision: "Grant to Scoped Specialist",
    });
    await mcpTurn;
    const pol = (await app.harness.snapshot(BotPoliciesDoc, context))?.bots[bot.id];

    assert.deepEqual(pol?.override?.mcp, [
        "acme-mcphub:brain-vault-note_create",
        "acme-mcphub:brain-vault-note_read",
    ]);

    // 4. Skill permanent grant unlocks jit-test-skill.
    const skillTurn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "skill",
            name: "jit-test-skill",
            reason: "Follow skill instructions",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "skill card");
    const skillCard = app.approvals.forConversation(id)[0]!;

    await app.answerApproval(skillCard.id, true, me, false, {
        decision: "Grant to Scoped Specialist",
    });
    await skillTurn;
    assert.deepEqual(await app.toolPolicies.selectedSkills(id, context), ["jit-test-skill"]);
});

test("request_capability: delegated bot bubbles approval card to parent conversation", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: workerId } = await app.bots.create(
        me,
        { name: "Worker Bot", role: "Delegated worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(workerId);

    // Om (main bot) delegates to Worker Bot.
    const delegCall = send(
        om.conversationId,
        `call bot_delegate ${JSON.stringify({
            profile: "Worker Bot",
            chat: "new",
            brief: `DELEGATE_CALL request_capability ${JSON.stringify({
                kind: "tool",
                name: "grep",
                reason: "Search files for delegated report",
            })}`,
            reason: "Run delegated search",
        })}`,
    );

    // Wait for Worker's request_capability card to bubble up to Om's conversation!
    await until(
        () =>
            app.approvals
                .forConversation(om.conversationId)
                .some((a) => a.tool === "request_capability"),
        "bubbled JIT card visible on parent Om conversation",
    );
    const bubbled = app.approvals
        .forConversation(om.conversationId)
        .find((a) => a.tool === "request_capability")!;

    assert.equal(bubbled.bubbleTo, om.conversationId);
    assert.notEqual(bubbled.conversationId, om.conversationId);
    assert.match(bubbled.form!.text ?? "", /Worker Bot \(delegated by Om\)/);

    // Scoped owner seeing only parent cannot reject a bubbled worker card.
    assert.equal(
        await app.answerApproval(
            bubbled.id,
            false,
            { ...me, sessions: [String(om.conversationId)] },
            false,
        ),
        false,
    );

    // Unscoped owner permanently grants from parent on a delegated `chat: "new"` worker (verifies anchorId resolution!).
    assert.equal(
        await app.answerApproval(bubbled.id, true, me, false, {
            decision: "Grant to Worker Bot",
        }),
        true,
    );
    await delegCall;
    assert.equal((await app.toolPolicies.allows(workerId, context))("grep"), true);
});

test("capability guidance is offered only to a bot trial with the tool exposed", async (t) => {
    const conversationId = 1001 as ConversationId;

    t.mock.method(app, "isEvalConversation", () => true);
    t.mock.method(app, "parentOf", () => assert.fail("live parent"));
    t.mock.method(app.bots, "toolOrigin", () => assert.fail("live origin"));
    const lease = t.mock.method(app, "trialEnvOptions", () => ({
        bot: { id: "trial", name: "Trial Bot", role: "Worker", kind: "computer" },
    }));
    const extension = app.capabilityRequest.extension;
    const input = {
        conversationId,
        agent: { tools: extension.tools, callable: [] },
    } as unknown as PromptInput;

    assert.match((await extension.sections![0]!.render(input, context))!, /request_capability/);
    lease.mock.mockImplementation(() => undefined);
    assert.equal(await extension.sections![0]!.render(input, context), undefined);
});
