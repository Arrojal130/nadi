import assert from "node:assert/strict";
import { test } from "node:test";
import { addressed } from "../../../src/server/nadi/bots/coordination/groups.ts";
// @ts-expect-error: a browser module, without types.
import * as mentions from "../../../web/bots/settings/group-mentions.js";

const {
    applyGroupMention,
    findMentionSpans,
    groupMentionAt,
    parseGroupMentions,
    suggestGroupMembers,
    keptMentions,
    pickedMentionSpans,
    departedMentions,
    mentionHint,
    pickHinted,
} = mentions;

const ada = { id: "ada", name: "Ada" };
const adaLovelace = { id: "ada-l", name: "Ada Lovelace" };
const support = { id: "support", name: "Support" };
const ops = { id: "ops", name: "Ops Bot" };

test("parseGroupMentions matches server addressed() across edge cases", () => {
    const members = [ada, adaLovelace, support];
    const known = [...members, ops];

    // Broadcast when no @mentions exist or only bare @ / email-like tokens appear.
    for (const text of ["hello team", "hi @", "@ ", "mail user@example.com or a+b@x.org"]) {
        const parsed = parseGroupMentions(text, members, known);

        assert.deepEqual(parsed.named, []);
        assert.deepEqual(parsed.unresolved, []);
        assert.equal(parsed.broadcast, true);
        assert.deepEqual(addressed(text, members, undefined, known), [
            ada.id,
            adaLovelace.id,
            support.id,
        ]);
    }

    // Longest-match, space-stripped, Unicode case folding, and punctuation-adjacent mentions.
    const targeted = "—@Ada Lovelace and @@OpsBot? Wait no, —@ſupport and @ada";
    const parsedMulti = parseGroupMentions("—@Ada Lovelace and @@support and @ada", members, known);

    assert.deepEqual(parsedMulti.named, [ada.id, adaLovelace.id, support.id]);
    assert.deepEqual(parsedMulti.unresolved, []);
    assert.equal(parsedMulti.broadcast, false);
    assert.deepEqual(
        addressed("—@Ada Lovelace and @@support and @ada", members, parsedMulti.named, known),
        parsedMulti.named,
    );

    // Removed bot in known (even if prefix matches a current member, or space-stripped).
    const removedText = `Check with @Ops Bot and @Unknown`;
    const parsedRemoved = parseGroupMentions(removedText, members, known);

    assert.deepEqual(parsedRemoved.named, []);
    assert.deepEqual(parsedRemoved.unresolved, ["@Ops Bot", "@Unknown"]);
    assert.equal(parsedRemoved.broadcast, false);
    assert.throws(() => addressed(removedText, members, undefined, known), /Unknown or ambiguous/);

    // Punctuation-adjacent unknown mention —@Unknown and @@Unknown.
    const punct = parseGroupMentions("Hello —@Unknown and @@Missing", members, known);

    assert.deepEqual(punct.unresolved, ["@Unknown", "@Missing"]);
    assert.throws(() => addressed("Hello —@Unknown and @@Missing", members, undefined, known));

    // Duplicate display names in roster are flagged as ambiguous (unresolved).
    const dupA = { id: "dup-1", name: "Reviewer" };
    const dupB = { id: "dup-2", name: "Reviewer" };
    const dupParsed = parseGroupMentions("Ask @Reviewer", [dupA, dupB], [dupA, dupB]);

    assert.deepEqual(dupParsed.named, []);
    assert.deepEqual(dupParsed.unresolved, ["@Reviewer"]);
    assert.throws(() => addressed("Ask @Reviewer", [dupA, dupB]), /Unknown or ambiguous/);

    // Non-empty text with zero unresolved still blocks if targeted check fails; trailing unused `targeted` check.
    assert.equal(parseGroupMentions(targeted, members, known).unresolved.includes("@OpsBot"), true);
});

test("groupMentionAt, suggestGroupMembers, and applyGroupMention handle caret and multi-word names", () => {
    const members = [ada, adaLovelace, { id: "dup-1", name: "Ada" }];

    assert.equal(groupMentionAt("user@example.com", 16, members), null);
    assert.equal(groupMentionAt("@Ada hello", 10, members), null);
    assert.deepEqual(groupMentionAt("Ask —@Ada L", 11, members), {
        start: 5,
        end: 11,
        query: "Ada L",
    });

    const all = suggestGroupMembers(members, "");

    assert.equal(all.length, 3);
    assert.equal(all[0].duplicate, true);
    assert.equal(all[1].duplicate, false);

    const compact = suggestGroupMembers(members, "adalove");

    assert.deepEqual(
        compact.map((item: { member: { id: string } }) => item.member.id),
        ["ada-l"],
    );

    const mention = groupMentionAt("Ping @adal", 10, members)!;
    const applied = applyGroupMention("Ping @adal, please", mention, adaLovelace);

    assert.equal(applied.text, "Ping @Ada Lovelace , please");
    assert.equal(applied.caret, "Ping @Ada Lovelace ".length);
});

test("findMentionSpans locates resolved mentions and skips email addresses", () => {
    const members = [ada, adaLovelace, support];
    const spans = findMentionSpans(
        "Hi @Ada Lovelace, mail user@ada.org and ping @Support!",
        members,
    );

    assert.deepEqual(
        spans.map((span: { text: string; botId: string }) => ({
            text: span.text,
            botId: span.botId,
        })),
        [
            { text: "@Ada Lovelace", botId: "ada-l" },
            { text: "@Support", botId: "support" },
        ],
    );
});

test("picked mentions hold while whole, plain @text never picks, and a close miss only hints", () => {
    const work = { id: "work", name: "Work" };
    const art = { id: "art", name: "Art Desk" };
    const picked = [{ botId: work.id, label: "Work" }];

    assert.deepEqual(
        pickedMentionSpans("hi @Work and @Work.", picked).map(
            ({ start, end }: { start: number; end: number }) => [start, end],
        ),
        [
            [3, 8],
            [13, 18],
        ],
    );
    assert.deepEqual(keptMentions("hi @Work, go", picked), picked);
    assert.deepEqual(keptMentions("hi @Wor, go", picked), [], "an edit inside drops it");
    assert.deepEqual(keptMentions("hi @Workshop", picked), [], "a longer word is not the pick");
    assert.deepEqual(departedMentions(picked, [art]), picked);
    assert.deepEqual(departedMentions(picked, [work, art]), []);

    for (const plain of [
        "ask @karpathy",
        "@dataclass",
        "npm i @scope/pkg",
        "mail a@work.io",
        "@x",
    ]) {
        assert.equal(mentionHint(plain, [work, art]), null, plain);
    }

    const hint = mentionHint("ping @wor please", [work, art]);

    assert.equal(hint?.member.id, work.id);
    assert.equal(mentionHint("ping @Worl", [work, art])?.member.id, work.id, "one letter off");
    assert.equal(mentionHint("hi @Work", [work], picked), null, "a picked one needs no hint");
    const desk = mentionHint("ping @Art Desk now", [work, art]);

    assert.equal(pickHinted("ping @Art Desk now", desk, []).text, "ping @Art Desk now");
    assert.deepEqual(pickHinted("ping @wor please", hint, []), {
        text: "ping @Work please",
        caret: 10,
        mentions: picked,
    });
});
