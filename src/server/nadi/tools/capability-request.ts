/**
 * Just-In-Time (JIT) capability requests (`request_capability`):
 * Lets any active bot pause its turn with an owner-only inline approval card to request
 * a missing local tool, MCP subgroup/tool, skill, or system capability (including privileged
 * capabilities with explicit warnings), bubbling to the parent or Group room when delegated,
 * with permanent ("Grant to Bot") or crash-safe 1-turn ("This turn only") activation and
 * 3rd-use automatic Pin highlighting.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { BACKGROUND_CONTEXT as background, type Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
    defineExtension,
    defineTool,
    LiveDoc,
    section,
    type ConversationId,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { NadiApp } from "../../app.ts";
import {
    hasExposedTool,
    type ApprovalAnswer,
    type ApprovalRequest,
    type AskChoice,
    type AskForm,
} from "../../extension-runtime/host.ts";
import { visible } from "../../sessions/runs/fence.ts";
import { hasExternalEventInput } from "../../sessions/submissions/requests.ts";
import { CapTempCountsDoc } from "../../storage/docs.ts";
import {
    discoverMcpSubgroups,
    discoverSkills,
    HOST_ONLY_TOOLS,
    resolveMcpGrants,
} from "../bots/bot-create-selection.ts";
import { incomingDelegationReceipt } from "../bots/coordination/delegations.ts";
import { ownerOf } from "../bots/owner.ts";
import { canonicalHostPath, hostRealpath } from "../../runtime/paths.ts";
import { hostPath, hostPathFromComputer, refusal } from "../skills/skill-folders.ts";
import {
    describeSkillSource,
    placeSkillSource,
    scanSkillSource,
    skillSourceTarget,
    type SkillSourceScan,
} from "../skills/skill-source.ts";

/** What one skill-source card shows and what trusting it writes, fixed before the card. */
type SourcePlan = {
    root: string;
    target: string;
    manifest: string;
    skills: string[];
    lines: string[];
};
import { fitsSkillList } from "../skills/skills.ts";
import { describe } from "../../runtime/errors.ts";
import { denyInTime } from "./approvals.ts";
import {
    DELEGATION_TOOLS,
    MAIN_TOOLS,
    SYSTEM,
    type BotSystemCapabilities,
} from "./policy-types.ts";

export const CAPABILITY_REQUEST_EXTENSION = "nadi-capability-request";
export const CAPABILITY_REQUEST_TOOL = "request_capability";

const MAX_TEMP_COUNT_KEYS = 200;

const FORBIDDEN_JIT_TOOLS = new Set([
    "eval_mcp",
    ...MAIN_TOOLS,
    "computer_maintenance",
    CAPABILITY_REQUEST_TOOL,
]);

// Session history is set in the bot's Tools settings only: a turn grant would reopen session_read's old modes.
const SYSTEM_KEYS: (keyof BotSystemCapabilities)[] = (
    Object.keys(SYSTEM) as (keyof BotSystemCapabilities)[]
).filter((key) => key !== "sessionHistory" && key !== "sessionHistoryPi");

const PRIVILEGED_SYSTEM_WARNINGS: Partial<Record<keyof BotSystemCapabilities, string>> = {
    sessionTools:
        "Session tools acts as owner across Host sessions (list, read, start, message, stop and schedule).",
    desktop: "Desktop lets this bot view and control the shared Computer GUI.",
    botSettings: "Bot settings lets this bot modify its own profile settings.",
};

const GUIDANCE =
    "If a task needs a local tool, MCP subgroup/tool, skill, or system capability you lack, call request_capability(kind, name, reason) instead of giving up: the owner gets a 1-tap approval card and your turn resumes with it active.";

export type ResolvedCapabilityGrant =
    | {
          kind: "tool";
          canonicalKey: string;
          label: string;
          summary: string;
          toolName: string;
          agentToolNames: string[];
          hasWrite: false;
          privilegedWarning?: undefined;
      }
    | {
          kind: "mcp";
          canonicalKey: string;
          label: string;
          summary: string;
          grants: string[];
          readGrants: string[];
          writeGrants: string[];
          agentToolNames: string[];
          hasWrite: boolean;
          privilegedWarning?: undefined;
      }
    | {
          kind: "skill";
          canonicalKey: string;
          label: string;
          summary: string;
          skillName: string;
          agentToolNames: string[];
          hasWrite: false;
          privilegedWarning?: undefined;
      }
    | {
          kind: "system";
          canonicalKey: string;
          label: string;
          summary: string;
          systemKey: keyof BotSystemCapabilities;
          agentToolNames: string[];
          hasWrite: false;
          privilegedWarning?: string;
      };

const reply = (text: string, addTools?: string[]) => ({
    output: [{ type: "text" as const, text }],
    ...(addTools && addTools.length > 0 ? { control: { addTools } } : {}),
});

function formatListPreview(items: readonly string[], limit = 6): string {
    if (items.length <= limit) {
        return items.join(", ");
    }

    return `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;
}

/** Resolve the bot's anchor conversation ID across direct chats, fresh profile chats, and Group rooms. */
function anchorOf(origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>): ConversationId {
    return (origin.fresh?.anchor as ConversationId | undefined) ?? origin.groupAnchor ?? origin.id;
}

function shortChoiceBotName(name: string, max = 34): string {
    const clean = visible(name).trim();

    return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export class CapabilityRequest {
    readonly #app: NadiApp;
    readonly extension;

    constructor(app: NadiApp) {
        this.#app = app;
        this.extension = defineExtension({
            name: CAPABILITY_REQUEST_EXTENSION,
            tools: [this.#tool()],
            sections: [
                section("capability_request", ({ agent, conversationId }) =>
                    hasExposedTool(agent, CAPABILITY_REQUEST_TOOL) &&
                    (app.isEvalConversation(conversationId)
                        ? app.trialEnvOptions(conversationId)?.bot !== undefined
                        : app.parentOf(conversationId) === undefined &&
                          app.bots.toolOrigin(conversationId)?.bot !== undefined)
                        ? GUIDANCE
                        : undefined,
                ),
            ],
        });
    }

    #tool() {
        return defineTool({
            name: CAPABILITY_REQUEST_TOOL,
            description:
                "Request a missing local tool, MCP subgroup/tool, skill, or system capability from the owner mid-turn. Pauses for a 1-tap inline owner card (Grant to bot / This turn only / Reject) and resumes this turn with it active.",
            callers: ["model"],
            parameters: obj(
                {
                    kind: StringEnum(["tool", "mcp", "skill", "system", "skill-source"] as const, {
                        description:
                            "Category of capability needed. skill-source: trust a host folder of others' skills you downloaded, and optionally give them to bots",
                    }),
                    name: str({
                        description:
                            "Exact tool name, MCP subgroup/server:tool, skill name, system key (mail, intercomDirect, botSettings, sessionTools, desktop), or for skill-source the folder's host path",
                    }),
                    bots: opt(
                        arr(str(), {
                            description:
                                "For kind='skill-source': bots to give the folder's skills to (only Om may name other bots)",
                        }),
                    ),
                    mode: opt(
                        StringEnum(["read", "full"] as const, {
                            description:
                                "For kind='mcp': 'read' (default, read-only tools) or 'full' (includes write/side-effect tools)",
                        }),
                    ),
                    reason: str({
                        description: "Short plain explanation of why this task needs it",
                    }),
                },
                { open: true },
            ),
            replay: "safe",
            execute: async (args, api, toolContext) =>
                this.#execute(
                    args as {
                        kind: "tool" | "mcp" | "skill" | "system" | "skill-source";
                        name: string;
                        mode?: "read" | "full";
                        reason: string;
                        bots?: string[];
                    },
                    api,
                    toolContext,
                ),
        });
    }

    #activeBotOrigin(id: ConversationId) {
        const app = this.#app;

        if (app.parentOf(id) !== undefined || app.isDeleted(id)) {
            return undefined;
        }

        const origin = app.bots.toolOrigin(id);
        const bot = origin?.bot;

        if (origin === undefined || bot === undefined) {
            return undefined;
        }

        const anchorId = anchorOf(origin);

        if (
            app.sessionMeta(anchorId)?.archived === true ||
            !app.bots.list().some((each) => each.bot.id === bot.id)
        ) {
            return undefined;
        }

        return { origin, bot, anchorId };
    }

    async #execute(
        args: {
            kind: "tool" | "mcp" | "skill" | "system" | "skill-source";
            name: string;
            mode?: "read" | "full";
            reason: string;
            bots?: string[];
        },
        api: ToolExecutionApi,
        toolContext: Context,
    ) {
        const app = this.#app;
        const id = api.conversationId;

        // Check completed outcome memo FIRST so replay after crash preserves `control.addTools` and skips discovery I/O.
        const doneKey = `cap_req.done.${api.taskId}.${api.callId}`;
        const prior = await api.memo<{ text: string; addTools?: string[] }>(doneKey, toolContext);

        if (prior !== undefined) {
            return reply(prior.text, prior.addTools);
        }

        const active = this.#activeBotOrigin(id);

        if (active === undefined) {
            return reply(
                "request_capability is only available to active top-level bot sessions (not subagents or retired bots).",
            );
        }

        const { origin, bot } = active;
        const ownerUser = ownerOf(app);

        if (ownerUser === undefined) {
            return reply("No owner is configured to approve capability requests.");
        }

        const cleanName = visible(args.name).trim();
        const cleanReason = visible(args.reason).trim().slice(0, 240);

        if (cleanName === "") {
            return reply("Specify the exact name of the capability you are requesting.");
        }

        if (cleanReason === "") {
            return reply("Provide a short reason explaining why this task needs the capability.");
        }

        if (args.kind === "skill-source") {
            const outcome = await this.#skillSource(
                active.bot,
                ownerUser,
                cleanName,
                cleanReason,
                args.bots ?? [],
                api,
                toolContext,
            );

            if (!outcome.superseded) {
                await api.memo(doneKey, { text: outcome.text }, toolContext);
            }

            return reply(outcome.text);
        }

        const resolved = await this.#resolveRequest(
            id,
            origin,
            bot,
            args.kind,
            cleanName,
            args.mode,
            toolContext,
        );

        if ("message" in resolved) {
            return reply(resolved.message);
        }

        const capKey = `${bot.id}::${resolved.canonicalKey}`;

        // Single commit read: live turnKey, delegation receipt, direct external-event check, and temp count.
        const runInfo = await app.harness.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);
            const runTaskId = live.run?.taskId;
            const turnKey =
                live.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]);
            const [receipt, directExternal, countsDoc] = await Promise.all([
                runTaskId === undefined
                    ? Promise.resolve(undefined)
                    : incomingDelegationReceipt(tx, id, runTaskId),
                hasExternalEventInput(tx, id),
                tx.doc(CapTempCountsDoc),
            ]);

            return {
                turnKey,
                receipt,
                externalEvent: directExternal || receipt?.externalRelay === true,
                prevCount: countsDoc.counts[capKey] ?? 0,
            };
        }, background);

        const prevCount = runInfo.prevCount;
        const promote = prevCount >= 2;
        const shortName = shortChoiceBotName(bot.name);
        const grantLabel = promote
            ? `Pin to ${shortName} (used ${prevCount + 1}×)`
            : `Grant to ${shortName}`;
        const tempLabel = "This turn only";
        const rejectLabel = "Reject";

        let bubbleTo: ConversationId | undefined;
        let provenance = visible(bot.name);

        if (runInfo.receipt !== undefined) {
            if (runInfo.receipt.group !== undefined) {
                bubbleTo = runInfo.receipt.group.originRoom as ConversationId;
                provenance = `${visible(bot.name)} (delegated from Group)`;
            } else {
                bubbleTo = runInfo.receipt.source;
                provenance = `${visible(bot.name)} (delegated by ${visible(runInfo.receipt.senderName ?? "teammate")})`;
            }
        } else if (app.sessionMeta(id)?.groupRoom !== undefined) {
            provenance = `${visible(bot.name)} (in Group)`;
        }

        const grantPayload =
            resolved.kind === "mcp"
                ? resolved.grants
                : resolved.kind === "tool"
                  ? resolved.toolName
                  : resolved.kind === "skill"
                    ? resolved.skillName
                    : resolved.systemKey;
        // Bind the approval card digest to EVERY presented detail so replay cannot approve unseen tools or provenance.
        const digest = createHash("sha256")
            .update(
                JSON.stringify({
                    id: Number(id),
                    taskId: api.taskId,
                    callId: api.callId,
                    key: resolved.canonicalKey,
                    grantPayload,
                    agentToolNames: resolved.agentToolNames,
                    bubbleTo: bubbleTo === undefined ? null : Number(bubbleTo),
                    provenance,
                    externalEvent: runInfo.externalEvent,
                    hasWrite: resolved.hasWrite,
                    privilegedWarning: resolved.privilegedWarning ?? null,
                    grantLabel,
                }),
            )
            .digest("hex")
            .slice(0, 16);
        const memoKey = `cap_req.approval.${digest}`;
        let answer = await api.memo<ApprovalAnswer>(memoKey, toolContext);

        if (answer === undefined) {
            const choices: AskChoice[] = [
                {
                    label: grantLabel,
                    description: promote
                        ? `Used temporarily ${prevCount} times already. Saves permanently to ${shortName}.`
                        : `Saves permanently to ${shortName}'s profile and activates now.`,
                },
                ...(runInfo.turnKey !== undefined
                    ? [
                          {
                              label: tempLabel,
                              description:
                                  "Activates for this turn only and reverts automatically when the turn ends.",
                          },
                      ]
                    : []),
                {
                    label: rejectLabel,
                    description: "Refuse this capability request.",
                },
            ];

            const textLines = [
                `Bot: ${provenance}`,
                `Request: ${resolved.summary}`,
                `Reason: ${cleanReason}`,
            ];

            if (resolved.hasWrite) {
                textLines.push(
                    `⚠ WRITE ACCESS — allows modifying external data (${resolved.writeGrants.length} write tool${resolved.writeGrants.length === 1 ? "" : "s"}: ${formatListPreview(resolved.writeGrants, 5)}).`,
                );
            }

            if (resolved.privilegedWarning !== undefined) {
                textLines.push(`⚠ PRIVILEGED CAPABILITY — ${resolved.privilegedWarning}`);
            }

            if (runInfo.externalEvent) {
                textLines.push("⚠ Triggered by an external event or relay.");
            }

            const form: AskForm = {
                title: `${visible(bot.name)} requests ${resolved.label}`,
                text: textLines.join("\n"),
                fields: [
                    {
                        name: "decision",
                        label: "Allow this capability?",
                        header: resolved.privilegedWarning
                            ? "Privileged"
                            : resolved.hasWrite
                              ? "MCP Write"
                              : "Capability",
                        choices,
                    },
                ],
                submit: "Confirm",
            };

            const cardId = `${api.taskId}:${api.callId}:${digest}`;
            const timer = denyInTime(app.approvals, cardId);
            const request: ApprovalRequest = {
                id: cardId,
                conversationId: id,
                ...(bubbleTo !== undefined && bubbleTo !== id ? { bubbleTo } : {}),
                taskId: api.taskId,
                callId: api.callId,
                tool: CAPABILITY_REQUEST_TOOL,
                subject: `${provenance} requests ${resolved.label}`,
                reason: cleanReason,
                createdAt: Date.now(),
                ownerOnly: true,
                form,
            };

            try {
                answer = await app.approvals.request(request, toolContext);
            } finally {
                clearTimeout(timer);
            }

            if (answer.by !== "superseded") {
                answer = await api.memo<ApprovalAnswer>(memoKey, answer, toolContext);
            }
        }

        const picked = answer.allow ? answer.values?.decision : undefined;

        if (
            !answer.allow ||
            picked === rejectLabel ||
            (picked !== grantLabel && picked !== tempLabel)
        ) {
            const declined = {
                text: `Owner declined capability request for ${resolved.label}. Continue without it or explain the limitation.`,
            };

            await api.memo(doneKey, declined, toolContext);

            return reply(declined.text);
        }

        // Recheck bot/session liveness after the approval await before mutating policy or AgentDoc.
        const postAwait = this.#activeBotOrigin(id);

        if (postAwait === undefined || postAwait.bot.id !== bot.id) {
            const stale = {
                text: `Cannot apply ${resolved.label} because this bot or session is no longer active.`,
            };

            await api.memo(doneKey, stale, toolContext);

            return reply(stale.text);
        }

        if (picked === grantLabel) {
            await app.toolPolicies.grantPermanentCapability(
                ownerUser,
                postAwait.anchorId,
                id,
                postAwait.bot,
                resolved,
                runInfo.turnKey,
            );
            await this.#updateTempCount(capKey, "clear");
            const granted = {
                text: `Granted permanently to ${postAwait.bot.name}: ${resolved.summary}. It is active right now — continue your task.`,
                addTools: resolved.agentToolNames,
            };

            await api.memo(doneKey, granted, toolContext);

            return reply(granted.text, granted.addTools);
        }

        // Ephemeral "This turn only" grant bound to `runInfo.turnKey` (constant across tool rounds of this turn).
        if (runInfo.turnKey === undefined) {
            return reply("Could not bind a temporary grant because no active turn was found.");
        }

        await app.toolPolicies.applyTurnGrant(id, runInfo.turnKey, resolved);
        const nextCount = await this.#updateTempCount(capKey, "inc");
        const granted = {
            text: `Granted for this turn only (${nextCount}×): ${resolved.summary}. It is active right now and will auto-revert when this turn ends — continue your task.`,
            addTools: resolved.agentToolNames,
        };

        await api.memo(doneKey, granted, toolContext);

        return reply(granted.text, granted.addTools);
    }

    /**
     * Trust a host folder of others' skills: one owner card shows what is in it (skills, scripts, what they reach) and
     * binds a hash of every byte; on yes the folder is read again and must match. Trusted, its skills may then go to
     * the named bots (the folder joins their skill folders) now, or later through Om's bot_update without a card.
     */
    async #skillSource(
        bot: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>["bot"] & object,
        owner: NonNullable<ReturnType<typeof ownerOf>>,
        typed: string,
        reason: string,
        botNames: string[],
        api: ToolExecutionApi,
        toolContext: Context,
    ): Promise<{ text: string; superseded?: boolean }> {
        const app = this.#app;
        const id = api.conversationId;
        const others = botNames.filter((name) => name.toLowerCase() !== bot.name.toLowerCase());

        if (others.length > 0 && bot.main !== true) {
            return { text: "Only Om can ask to give skills to other bots." };
        }

        const targets: ReturnType<NadiApp["bots"]["list"]>[number][] = [];
        const seenTargets = new Set<string>();

        for (const name of botNames) {
            const target = app.bots
                .list()
                .find((each) => each.bot.name.toLowerCase() === name.toLowerCase());

            if (target === undefined) {
                return { text: `No bot is called ${name}.` };
            }

            if (seenTargets.has(target.bot.id)) {
                continue;
            }

            seenTargets.add(target.bot.id);

            if (target.bot.main === true) {
                return {
                    text: `${target.bot.name}'s own skill folders are set in Settings → Skill folders. Omit ${target.bot.name} from bots to trust the folder alone.`,
                };
            }

            if (!(await app.toolPolicies.canEditSkillFolders(target.conversationId, target.bot))) {
                return {
                    text: `${target.bot.name} has no editable agent file: the owner gives it skills in Edit bot → Skills.`,
                };
            }

            targets.push(target);
        }

        // The card and what trusting writes are fixed once per call, so a replay after a restart shows and applies the same.
        const planKey = `cap_req.skill_source.plan.${api.taskId}.${api.callId}`;
        let plan = await api.memo<SourcePlan>(planKey, toolContext);

        if (plan === undefined) {
            // A Computer bot names the folder as it sees it; trusting acts on the canonical host folder inside its bind.
            let root: string | undefined;

            if (app.onHost(id)) {
                const candidate = hostPath(typed, app.home);

                if (candidate === undefined) {
                    return {
                        text: `Cannot trust ${typed}: give an absolute path or one starting with ~/.`,
                    };
                }

                if (!lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
                    return { text: `Cannot trust ${typed}: ${candidate} is not a folder.` };
                }

                root = hostRealpath(candidate);
            } else {
                root = hostPathFromComputer(typed, await app.computerSkillBinds()) ?? undefined;

                if (root === undefined) {
                    return {
                        text: `Cannot trust ${typed}: it is not in a folder the Computer shares with the host (Settings → Computer), or crosses a link. Download it into a shared folder first.`,
                    };
                }
            }

            const refused = refusal(root, app.skillFolderPlaces());

            if (refused !== undefined) {
                return { text: `Cannot trust ${typed}: ${refused}` };
            }

            let scan: SkillSourceScan;

            try {
                scan = scanSkillSource(root);
            } catch (error) {
                return { text: `Cannot trust ${root}: ${describe(error)}` };
            }

            const skills = [
                ...new Set(
                    scan.skills
                        .map((each) => each.name)
                        .filter(
                            (name) => name !== "" && name !== "." && !/[/\\*\s]|\.\./.test(name),
                        ),
                ),
            ];

            if (skills.length === 0) {
                return { text: `${root} has no SKILL.md with a usable name.` };
            }

            const downloads =
                app.config.externalSkillsDir === undefined
                    ? undefined
                    : hostPath(app.config.externalSkillsDir, app.home);
            let target: string;

            try {
                target = skillSourceTarget(root, downloads);
            } catch (error) {
                return { text: `Cannot trust ${root}: ${describe(error)}` };
            }

            const refusedTarget = refusal(target, app.skillFolderPlaces());

            if (refusedTarget !== undefined) {
                return { text: `Cannot copy ${root} to ${target}: ${refusedTarget}` };
            }

            plan = await api.memo<SourcePlan>(
                planKey,
                { root, target, manifest: scan.manifest, skills, lines: describeSkillSource(scan) },
                toolContext,
            );
        }

        const { root, target, manifest, skills } = plan;
        const receipt = await app.harness.commit(async (tx) => {
            const runTaskId = (await tx.doc(LiveDoc, id)).run?.taskId;
            const [incoming, external] = await Promise.all([
                runTaskId === undefined
                    ? Promise.resolve(undefined)
                    : incomingDelegationReceipt(tx, id, runTaskId),
                hasExternalEventInput(tx, id),
            ]);

            return { incoming, external: external || incoming?.externalRelay === true };
        }, background);
        const bubbleTo =
            receipt.incoming === undefined
                ? undefined
                : ((receipt.incoming.group?.originRoom as ConversationId | undefined) ??
                  receipt.incoming.source);
        const assignLabel = `Trust and give to ${targets.map((each) => shortChoiceBotName(each.bot.name, 20)).join(", ")}`;
        const trustLabel = "Trust only";
        const rejectLabel = "Reject";
        const digest = createHash("sha256")
            .update(
                JSON.stringify({
                    id: Number(id),
                    taskId: api.taskId,
                    callId: api.callId,
                    root,
                    target,
                    manifest,
                    targets: targets.map((each) => each.bot.id),
                    reason,
                    bubbleTo: bubbleTo === undefined ? null : Number(bubbleTo),
                    external: receipt.external,
                }),
            )
            .digest("hex")
            .slice(0, 16);
        const memoKey = `cap_req.skill_source.${digest}`;
        let answer = await api.memo<ApprovalAnswer>(memoKey, toolContext);

        if (answer === undefined) {
            const choices: AskChoice[] = [
                ...(targets.length === 0
                    ? []
                    : [
                          {
                              label: assignLabel,
                              description:
                                  "Trust the folder as it is now and add it to these bots' skill folders.",
                          },
                      ]),
                {
                    label: trustLabel,
                    description:
                        "Trust the folder as it is now; Om may give its skills to bots later.",
                },
                { label: rejectLabel, description: "Do not trust this folder." },
            ];
            const form: AskForm = {
                title: `${visible(bot.name)} asks to trust skills from ${shortChoiceBotName(root.split("/").at(-1) ?? root, 40)}`,
                text: [
                    `Bot: ${visible(bot.name)}`,
                    ...plan.lines,
                    `Reason: ${reason}`,
                    ...(target === root ? [] : [`Copied to: ${target}`]),
                    ...(targets.length === 0
                        ? []
                        : [`Give to: ${targets.map((each) => visible(each.bot.name)).join(", ")}`]),
                    ...(receipt.external ? ["⚠ Triggered by an external event or relay."] : []),
                    "Trusting lets its scripts run with the tools of the bots that use it.",
                ].join("\n"),
                fields: [
                    {
                        name: "decision",
                        label: "Trust this folder?",
                        header: "Skills",
                        choices,
                    },
                ],
                submit: "Confirm",
            };
            const cardId = `${api.taskId}:${api.callId}:${digest}`;
            const timer = denyInTime(app.approvals, cardId);

            try {
                answer = await app.approvals.request(
                    {
                        id: cardId,
                        conversationId: id,
                        ...(bubbleTo !== undefined && bubbleTo !== id ? { bubbleTo } : {}),
                        taskId: api.taskId,
                        callId: api.callId,
                        tool: CAPABILITY_REQUEST_TOOL,
                        subject: `${visible(bot.name)} asks to trust skills from ${root}`,
                        reason,
                        createdAt: Date.now(),
                        ownerOnly: true,
                        form,
                    },
                    toolContext,
                );
            } finally {
                clearTimeout(timer);
            }

            if (answer.by !== "superseded") {
                answer = await api.memo<ApprovalAnswer>(memoKey, answer, toolContext);
            }
        }

        if (answer.by === "superseded") {
            return {
                text: `The trust request for ${root} was superseded. Continue without it.`,
                superseded: true,
            };
        }

        const picked = answer.allow ? answer.values?.decision : undefined;

        if (picked !== trustLabel && !(targets.length > 0 && picked === assignLabel)) {
            return { text: `The owner did not trust ${root}. Continue without it.` };
        }

        // The asking bot, paths, and each bot to give the skills to must still be valid after the wait for the owner.
        if (this.#activeBotOrigin(id)?.bot.id !== bot.id) {
            return { text: `Cannot trust ${root}: this bot or session is no longer active.` };
        }

        const postRefusedRoot = refusal(root, app.skillFolderPlaces());
        const postRefusedTarget = refusal(target, app.skillFolderPlaces());

        if (postRefusedRoot !== undefined || postRefusedTarget !== undefined) {
            return {
                text: `Nothing was trusted: ${postRefusedRoot ?? postRefusedTarget} Ask again if it is still needed.`,
            };
        }

        if (
            !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
            hostRealpath(root) !== root ||
            (target !== root && canonicalHostPath(target) !== target)
        ) {
            return {
                text: `Nothing was trusted: ${root} or ${target} changed path or gained a link after the owner saw it. Ask again if it is still needed.`,
            };
        }

        const live: ReturnType<NadiApp["bots"]["list"]>[number][] = [];

        for (const each of targets) {
            const now = app.bots.list().find((other) => other.bot.id === each.bot.id);

            if (
                now !== undefined &&
                (await app.toolPolicies.canEditSkillFolders(now.conversationId, now.bot))
            ) {
                live.push(now);
            }
        }

        // What is trusted is what the card showed: read again (and copied from those same bytes), or nothing.
        try {
            placeSkillSource(root, target, manifest);
        } catch (error) {
            return {
                text: `Nothing was trusted: ${describe(error)} Ask again if it is still needed.`,
            };
        }

        app.config.trustSkillSource({
            path: target,
            manifest,
            skills,
            reason,
            approvedAt: Date.now(),
        });

        const where = target === root ? root : `${target} (copied from ${root})`;

        if (picked === trustLabel) {
            return {
                text: `Trusted ${where}: ${skills.join(", ")}. Give its skills to bots with bot_update addSkills.`,
            };
        }

        const lines = [`Trusted ${where}: ${skills.join(", ")}.`];

        for (const gone of targets.filter(
            (each) => !live.some((now) => now.bot.id === each.bot.id),
        )) {
            lines.push(
                `Did not give them to ${gone.bot.name}: it was retired or lost its editable agent file.`,
            );
        }

        for (const each of live) {
            try {
                await app.toolPolicies.addSkills(
                    owner,
                    each.conversationId,
                    each.bot,
                    skills,
                    target,
                );
                lines.push(
                    each.bot.kind === "host"
                        ? `Gave them to ${each.bot.name}: new chats have them.`
                        : `Gave them to ${each.bot.name}, which works on the Computer: it sees them once ${target} is bound read-only in Settings → Computer.`,
                );
            } catch (error) {
                lines.push(`Could not give them to ${each.bot.name}: ${describe(error)}`);
            }
        }

        return { text: lines.join("\n") };
    }

    async #updateTempCount(capKey: string, op: "inc" | "clear"): Promise<number> {
        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(CapTempCountsDoc);

            if (op === "clear") {
                delete doc.counts[capKey];

                return 0;
            }

            const next = (doc.counts[capKey] ?? 0) + 1;

            doc.counts[capKey] = next;
            const keys = Object.keys(doc.counts);

            if (keys.length > MAX_TEMP_COUNT_KEYS) {
                for (const key of keys.slice(0, keys.length - MAX_TEMP_COUNT_KEYS)) {
                    if (key !== capKey) {
                        delete doc.counts[key];
                    }
                }
            }

            return next;
        }, background);
    }

    async #resolveRequest(
        id: ConversationId,
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        bot: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>["bot"] & object,
        kind: "tool" | "mcp" | "skill" | "system",
        name: string,
        mode: "read" | "full" | undefined,
        toolContext: Context,
    ): Promise<ResolvedCapabilityGrant | { message: string }> {
        const app = this.#app;

        if (kind === "tool") {
            if (FORBIDDEN_JIT_TOOLS.has(name)) {
                return { message: `Tool "${name}" cannot be requested via request_capability.` };
            }

            if (HOST_ONLY_TOOLS.has(name) && !app.onHost(id)) {
                return { message: `Tool "${name}" is only available on Host bots.` };
            }

            if (!app.toolPolicies.isHostPilotAllowed(id, name)) {
                return { message: `Tool "${name}" is not available on this bot's placement.` };
            }

            const inventory = app.toolPolicies.localToolInventory();
            const known = inventory.installedLocal.some((entry) => entry.name === name);

            if (!known) {
                return {
                    message: `Unknown or uninstalled local tool "${name}". Available tools: ${formatListPreview(
                        inventory.installedLocal.map((e) => e.name),
                        12,
                    )}.`,
                };
            }

            const allow = await app.toolPolicies.allows(id, toolContext);

            if (allow(name)) {
                return { message: `You already have tool "${name}". Use it directly.` };
            }

            return {
                kind: "tool",
                canonicalKey: `tool:${name}`,
                label: `tool ${name}`,
                summary: `Local tool: ${name}`,
                toolName: name,
                agentToolNames: [name],
                hasWrite: false,
            };
        }

        if (kind === "mcp") {
            const subgroups = await discoverMcpSubgroups(app);

            if (subgroups.length === 0) {
                return { message: "No MCP servers are enabled or discovered right now." };
            }

            const spec = name.includes(":") ? name : `${name}:${mode === "full" ? "full" : "read"}`;
            let resolvedMcp: { read: string[]; write: string[]; all: string[] };

            try {
                resolvedMcp = resolveMcpGrants([spec], subgroups, true, true);
            } catch (error) {
                return { message: error instanceof Error ? error.message : String(error) };
            }

            if (resolvedMcp.all.length === 0) {
                return {
                    message: `MCP request "${spec}" matched no tools (e.g. subgroup has no read-only tools; pass mode: "full" if write tools are needed).`,
                };
            }

            // Refuse hidden MCP tools so we never pop cards for uncallable tools.
            const hiddenSet = new Set<string>();

            for (const group of subgroups) {
                for (const tool of group.tools) {
                    if (tool.exposure === "hidden") {
                        hiddenSet.add(`${group.server}:${tool.name}`);
                    }
                }
            }

            const visibleAll = resolvedMcp.all.filter((grant) => !hiddenSet.has(grant));

            if (visibleAll.length === 0) {
                return {
                    message: `MCP "${name}" is hidden in Settings → MCP. Expose it there before requesting access.`,
                };
            }

            // Single selectionAll pass instead of O(G × T) per-grant scans.
            const [allow, currentSelection] = await Promise.all([
                app.toolPolicies.allows(id, toolContext),
                Promise.resolve(app.mcp.selectionAll([visibleAll])),
            ]);
            const missingAgentTools = currentSelection.granted.filter((t) => !allow(t));

            if (currentSelection.granted.length > 0 && missingAgentTools.length === 0) {
                return { message: `You already have MCP access for "${name}". Use it directly.` };
            }

            const missingGrants =
                currentSelection.granted.length === 0
                    ? visibleAll
                    : visibleAll.filter((grant) => {
                          const { granted } = app.mcp.selectionAll([[grant]]);

                          return granted.length === 0 || granted.some((t) => !allow(t));
                      });
            const missingSet = new Set(missingGrants);
            const missingRead = resolvedMcp.read.filter((g) => missingSet.has(g));
            const missingWrite = resolvedMcp.write.filter((g) => missingSet.has(g));
            const accessTag = missingWrite.length > 0 ? "read+write" : "read-only";

            return {
                kind: "mcp",
                canonicalKey: `mcp:${name.toLowerCase()}:${missingWrite.length > 0 ? "full" : "read"}`,
                label: `MCP ${name} (${accessTag})`,
                summary: `MCP ${name} (${missingGrants.length} tools, ${accessTag}): ${formatListPreview(missingGrants, 6)}`,
                grants: missingGrants,
                readGrants: missingRead,
                writeGrants: missingWrite,
                agentToolNames: missingAgentTools,
                hasWrite: missingWrite.length > 0,
            };
        }

        if (kind === "skill") {
            const botFolders = await app.toolPolicies.botSkillFolders(id, toolContext);
            const catalogue = await discoverSkills(
                app,
                bot.kind === "host" ? "host" : "computer",
                app.cwdOf(id),
                botFolders,
            );

            if (catalogue === undefined) {
                return { message: "The skill catalog is unavailable right now." };
            }

            const found = catalogue.find((skill) => skill.name === name);

            if (found === undefined) {
                return {
                    message: `Unknown skill "${name}". Installed skills (${catalogue.length}): ${formatListPreview(
                        catalogue.map((s) => s.name),
                        10,
                    )}.`,
                };
            }

            const selected = await app.toolPolicies.selectedSkills(id, toolContext);

            if (fitsSkillList([name], selected)) {
                return { message: `You already have skill "${name}". Use it directly.` };
            }

            return {
                kind: "skill",
                canonicalKey: `skill:${name}`,
                label: `skill ${name}`,
                summary: `Skill: ${name}${found.description ? ` — ${found.description.slice(0, 100)}` : ""}`,
                skillName: name,
                agentToolNames: [],
                hasWrite: false,
            };
        }

        // kind === "system"
        if (!SYSTEM_KEYS.includes(name as keyof BotSystemCapabilities)) {
            return {
                message: `Unknown system capability "${name}". Valid keys: ${SYSTEM_KEYS.join(", ")}.`,
            };
        }

        const systemKey = name as keyof BotSystemCapabilities;

        if (systemKey === "desktop" && bot.kind !== "computer") {
            return {
                message: "Desktop capability is only available to Computer bots, not Host bots.",
            };
        }

        if (systemKey === "botSettings" && origin.fresh !== undefined && bot.file === undefined) {
            return {
                message:
                    "Bot settings is not available in fresh chats of a bot without an agent file.",
            };
        }

        // For `mail`, only check/grant mail tools (never bypass delegation recipient policy for `bot_delegate`/`bot_sessions`).
        const tools = SYSTEM[systemKey].filter(
            (toolName) =>
                !DELEGATION_TOOLS.includes(toolName) &&
                (bot.main === true || !MAIN_TOOLS.includes(toolName)),
        );
        const allow = await app.toolPolicies.allows(id, toolContext);

        if (tools.length > 0 && tools.every((t) => allow(t))) {
            return {
                message: `You already have system capability "${systemKey}". Use it directly.`,
            };
        }

        return {
            kind: "system",
            canonicalKey: `system:${systemKey}`,
            label: `capability ${systemKey}`,
            summary: `System capability: ${systemKey} (${formatListPreview(tools, 6)})`,
            systemKey,
            agentToolNames: tools,
            hasWrite: false,
            privilegedWarning: PRIVILEGED_SYSTEM_WARNINGS[systemKey],
        };
    }
}
