/**
 * Triggers start work from outside the app: a PR watch tells Pi when its pull request's checks fail, it has conflicts,
 * or reviewers comment, until it is merged; repository watches tell the main bot what happens on the owner's repositories;
 * webhooks turn posts from other services into messages to a session or to the main bot. While this is off, watches wait
 * and webhooks answer 503. Also registers the owner-turn `webhook` tool.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { PrWatch } from "../storage/docs.ts";
import { bool, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { blankAsUndefined } from "../runtime/optional-args.ts";
import { literal } from "../models/functions/tool-schema.ts";
import { quoted } from "../sessions/runs/fence.ts";
import type { NadiHost } from "../extension-runtime/host.ts";
import { endedText, MAX_SENT, TRIGGERS_EXTENSION, WATCH_VIA } from "../work/code/watches.ts";

const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });

const turnOf = (api: { conversationId: never; taskId: never; callId: string }) => ({
    conversationId: api.conversationId,
    taskId: api.taskId,
    callId: api.callId,
});

/** A watch in a line, as Pi reads it: a note with no failed look says why it waits. */
export function describeWatch(watch: PrWatch): string {
    const head = `PR #${watch.number} ${quoted(watch.title)} (${watch.url})`;

    if (watch.status !== "watching") {
        return `${head}: watched ${endedText(watch)}.`;
    }

    const checks =
        watch.checks === undefined || watch.checks === "none"
            ? ""
            : `, checks ${watch.checks === "pending" ? "running" : watch.checks}`;

    const note = watch.note?.replace(/\.$/, "");

    const unchecked =
        watch.unchecked === true
            ? `; only the repository owner's comments count: gh's account cannot push to ${watch.repo}, so GitHub does not tell it who else can write there`
            : "";

    return `${head}: watching${checks}, ${watch.sent} of ${watch.max} messages sent${unchecked}${note === undefined ? "" : watch.errors > 0 ? `; last look failed: ${note}` : `; waiting: ${note}`}.`;
}

export default function createTriggers(host: NadiHost) {
    const watchPr = defineTool({
        name: "watch_pr",
        description:
            `Watch this session's pull request on GitHub until it is merged or closed: when its checks fail (with their logs), it has conflicts, or reviewers comment, you get a message starting "[via ${WATCH_VIA}]". ` +
            `Start it after you open a PR (gh pr create) when the person wants it seen through. At most ${MAX_SENT} messages. Actions: start (pr: its number in this folder's repository, or the address or owner/name#12 of one in another repository you can push to; default the PR of the current branch), status, stop.`,
        parameters: obj(
            {
                action: StringEnum(["start", "status", "stop"] as const, {
                    description: "Start, check, or stop a pull request watch.",
                }),
                pr: opt(
                    str({
                        description:
                            "start: the PR's number, address, or owner/name#12; default the current branch's",
                    }),
                ),
            },
            { open: true },
        ),
        // Safe to run again: a start finds the watch this very call made, status only reads, and stopping twice is
        // stopping once.
        replay: "safe",
        execute: async (args, api) => {
            if (args.action === "status") {
                const watch = await host.watches.get(api.conversationId);

                return reply(
                    watch === undefined ? "No pull request is watched here." : describeWatch(watch),
                );
            }

            if (args.action === "stop") {
                const watch = await host.watches.stop(api.conversationId);

                return reply(
                    watch === undefined
                        ? "No pull request was watched here."
                        : `Stopped watching PR #${watch.number}.`,
                );
            }

            const watch = await host.watches.start(
                api.conversationId,
                host.requesterOf(api.conversationId),
                {
                    ...(args.pr === undefined ? {} : { pr: args.pr }),
                    byPi: true,
                    key: `${String(api.taskId)}:${api.callId}`,
                },
            );

            return reply(
                `Watching PR #${watch.number} ${quoted(watch.title)}. Messages come when its checks fail, it has conflicts, or reviewers comment; it stops when the PR is merged or closed.`,
            );
        },
    });

    const webhook = defineTool({
        name: "webhook",
        description:
            "Manage incoming webhooks shown in Routines -> Hooks (and Settings -> Webhooks and watches). " +
            "Actions: list, add (name, instructions; optional target: 'here' | 'main' | session id, signed, anyone, gate), set_gate (id, gate), rotate (id), remove (id). " +
            "Webhook secret URLs and signing secrets stay in the owner UI and are never returned in tool output.",
        parameters: obj(
            {
                action: StringEnum(["list", "add", "set_gate", "rotate", "remove"] as const, {
                    description:
                        "List, add, update the gate for, rotate the secret for, or remove a webhook.",
                }),
                id: opt(str({ description: "set_gate/rotate/remove: webhook id from list" })),
                name: opt(str({ description: "add: webhook name (up to 60 chars)" })),
                instructions: opt(
                    str({ description: "add: what the bot should do with incoming posts" }),
                ),
                target: opt(
                    union([literal("here"), literal("main"), literal("noid"), num()], {
                        description:
                            "add: destination session ('here', 'main', or numeric session id; default 'here')",
                    }),
                ),
                signed: opt(
                    bool({
                        description: "add: true for signed GitHub webhook, false for generic",
                    }),
                ),
                anyone: opt(
                    bool({
                        description: "add: GitHub only, allow non-collaborator events",
                    }),
                ),
                gate: opt(
                    str({
                        description:
                            "add/set_gate: gate script name in the data folder's gates/ directory (generic hooks only; empty string detaches on set_gate)",
                    }),
                ),
            },
            { open: true },
        ),
        replay: "unsafe",
        execute: async (args, api) => {
            const turn = turnOf(api as never);

            if (args.action === "list") {
                const items = await host.automation.listWebhooks(turn);

                if (items.length === 0) {
                    return reply("No webhooks.");
                }

                return reply(
                    items
                        .map((item) => {
                            const parts = [
                                `${item.name} (${item.id})`,
                                `to /s/${String(item.target)} (${item.targetTitle})`,
                                item.signed ? "GitHub signed" : "generic",
                                item.gate === undefined ? undefined : `gate ${item.gate}`,
                                `${String(item.count)} posts`,
                                item.lastOutcome === undefined
                                    ? undefined
                                    : `last ${item.lastOutcome.outcome}${item.lastOutcome.reason ? `: ${item.lastOutcome.reason}` : ""}`,
                            ].filter(Boolean);

                            return parts.join(" · ");
                        })
                        .join("\n"),
                );
            }

            if (args.action === "add") {
                const created = await host.automation.addWebhook(turn, {
                    name: args.name,
                    instructions: args.instructions,
                    target: args.target,
                    signed: args.signed,
                    anyone: args.anyone,
                    gate: blankAsUndefined(args.gate),
                });

                return reply(
                    `Created webhook “${created.name}” (${created.id}) targeting /s/${String(created.target)} (${created.targetTitle})${created.gate ? `, gate ${created.gate}` : ""}. Copy its secret URL${created.signed ? " and secret" : ""} from Routines -> Hooks (or Settings -> Webhooks and watches) in the UI.`,
                );
            }

            if (args.action === "set_gate") {
                const updated = await host.automation.setWebhookGate(
                    turn,
                    args.id,
                    args.gate ?? null,
                );

                return reply(
                    updated.gate === undefined
                        ? `Detached gate from webhook “${updated.name}” (${updated.id}).`
                        : `Attached gate “${updated.gate}” to webhook “${updated.name}” (${updated.id}).`,
                );
            }

            if (args.action === "rotate") {
                const rotated = await host.automation.rotateWebhook(turn, args.id);

                return reply(
                    `Rotated secret for webhook “${rotated.name}” (${rotated.id}). Copy the new address${rotated.signed ? " and secret" : ""} from Routines -> Hooks in the UI.`,
                );
            }

            const removed = await host.automation.removeWebhook(turn, args.id);

            return reply(`Removed webhook “${removed.name}” (${removed.id}).`);
        },
    });

    // A server started before repository watches has none to run: they come with its restart.
    const repoWatches = (host as Partial<NadiHost>).repoWatches;

    return defineExtension({
        name: TRIGGERS_EXTENSION,
        tasks: [host.watches.task, ...(repoWatches === undefined ? [] : [repoWatches.task])],
        tools: [watchPr, webhook],
    });
}
