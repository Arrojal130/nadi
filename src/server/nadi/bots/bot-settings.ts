/**
 * a bot reads and changes its own settings from chat (rakazo's `update_bot`, #2553 and #2865): its name,
 * instructions, model, and thinking level. Every change is kept (`BotChangesDoc`), with what it replaced, and shows in
 * the transcript as a card the owner can undo.
 *
 * Name, model and thinking retain the direct-owner restriction. Instructions need no approval.
 * File-backed bots edit the bound file, not the active agent state. Only genuine bot sessions can edit.
 *
 * The main bot has the tool too, under the same rules: the owner talks to it most, and its settings are theirs to undo.
 */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Api, clampThinkingLevel, type Model, StringEnum } from "@earendil-works/pi-ai";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
    configure,
    type ConversationId,
    defineDoc,
    defineExtension,
    defineTool,
    type ModelRef,
    NestedCallDoc,
    type TaskId,
    type ToolExecutionApi,
    ToolTask,
    type ToolTaskInput,
} from "@earendil-works/pi-durable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { rebased } from "../../storage/docs.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { modelsNamed } from "../../models/providers/model-names.ts";
import { findModel, isThinkingLevel, THINKING_LEVELS } from "../../models/providers/models.ts";
import { CLEAN_RESULTS, runSoFar } from "../tools/approvals.ts";
import { decideCapability } from "../tools/turn-origin.ts";
import { editAgentFile, NADI_SAVE, readAgentFileForEdit } from "../agent-files/agent-file-edit.ts";
import { agentFrontmatter } from "../agent-files/agent-files.ts";
import { modelDefaultsFromSource, type BotProfile } from "./bots.ts";
import { requireOwner, ownerOf } from "./owner.ts";
import { setProfileModelSource } from "./profile-model.ts";

export const BOT_SETTINGS_EXTENSION = "noid-bot-settings";
export const BOT_SETTINGS_TOOL = "bot_settings";

/** The settings a bot can change, as they were or became. */
export type BotSettingsValues = {
    name?: string;
    instructions?: string;
    model?: ModelRef;
    thinkingLevel?: ModelThinkingLevel;
};

export type BotChange = {
    /** The call's task and id: a replayed call finds its change. */
    id: string;
    at: number;
    before: BotSettingsValues;
    after: BotSettingsValues;
    undone?: { at: number; by: string };
};

/** The most changes kept per bot: the oldest go first. */
const KEPT = 50;

/** A bot's own changes to its settings, newest last: what each replaced, for the owner's Undo. */
export const BotChangesDoc = defineDoc<{ changes: BotChange[] }>({
    kind: "x.noid.bot-changes",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ changes: [] }),
});

const reply = (text: string, details?: { change: string; summary: string }) => ({
    output: [{ type: "text" as const, text }],
    ...(details === undefined ? {} : { details }),
});

const failed = (text: string) => ({ ...reply(text), isError: true });

/** What changed, in words: "Instructions updated", "Name and model updated". */
export function changeSummary(after: BotSettingsValues): string {
    const parts = [
        ...(after.name === undefined ? [] : ["name"]),
        ...(after.instructions === undefined ? [] : ["instructions"]),
        ...(after.model === undefined ? [] : ["model"]),
        ...(after.thinkingLevel === undefined ? [] : ["thinking"]),
    ];
    const words =
        parts.length <= 1
            ? (parts[0] ?? "nothing")
            : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;

    return `${words[0]!.toUpperCase()}${words.slice(1)} updated`;
}

/**
 * The signed-in model `spec` names: `provider/id`, an id, or a name ("Claude Sonnet"). A name that fits several asks
 * which: the bot never picks one for its person.
 */
function modelFor(app: NadiApp, spec: string): Model<Api> {
    const exact = findModel(app.models, spec);

    if (exact !== undefined) {
        return exact;
    }

    const available = app.models.getAvailableSnapshot();
    const named = modelsNamed(spec, available, true, app.models.getModels(), false);

    if (named.length === 1) {
        return named[0]!;
    }

    if (named.length > 1) {
        throw new Error(
            `${spec} fits ${named.map((model) => `${model.provider}/${model.id}`).join(", ")}: ask your person which one.`,
        );
    }

    throw new Error(
        `${spec} is not a model signed in here. Ask your person which model they mean.`,
    );
}

type SettingsArgs = {
    action?: "read" | "update";
    name?: string;
    instructions?: string;
    model?: string;
    thinkingLevel?: string;
    fileRevision?: string;
};

/** What a `bot_settings` call asks for: a field left blank is not asked for (it never wipes a setting). */
export function settingsAsked(args: SettingsArgs): SettingsArgs {
    return Object.fromEntries(
        Object.entries(args).filter(
            ([, value]) => typeof value === "string" && value.trim() !== "",
        ),
    );
}

/** The `bot_settings` tool, its changes, and their Undo. */
export class BotSettings {
    readonly #app: NadiApp;
    readonly extension;

    constructor(app: NadiApp) {
        this.#app = app;
        this.extension = defineExtension({
            name: BOT_SETTINGS_EXTENSION,
            tools: [this.#tool()],
        });
    }

    /** A bot's changes, newest last, for the cards: the owner's alone. */
    async changes(user: User, id: ConversationId): Promise<BotChange[]> {
        requireOwner(user, "Only the owner sees a bot's changes.");
        this.#app.requireSee(user, id);

        return (await this.#app.harness.snapshot(BotChangesDoc, id, context))?.changes ?? [];
    }

    /**
     * Put back what a change replaced, as the owner: through the same checks as the bot's settings. Only while the bot's
     * settings still hold what the change made them: a later change is not silently thrown away.
     */
    async undo(user: User, id: ConversationId, changeId: string): Promise<BotChange> {
        // The owner's alone, as their list is.
        const change = (await this.changes(user, id)).find((each) => each.id === changeId);

        if (change === undefined) {
            throw new HttpError(404, "No such change.");
        }

        if (change.undone !== undefined) {
            throw new HttpError(409, "That change was undone already.");
        }

        const { before, after } = change;

        if (after.model !== undefined && before.model === undefined) {
            throw new HttpError(409, "The bot had no model before: choose one in its settings.");
        }

        const moved = await this.#changedSince(id, after);

        if (moved !== undefined) {
            throw new HttpError(
                409,
                `The bot's ${moved} changed since: change it in the bot's settings.`,
            );
        }

        // Claimed first, in one commit: two quick taps, or two tabs, undo it once.
        const claimed = await this.#mark(id, changeId, { at: Date.now(), by: user.id });

        if (claimed === undefined) {
            throw new HttpError(409, "That change was undone already.");
        }

        try {
            await this.#apply(id, before, user);
        } catch (error) {
            await this.#mark(id, changeId, undefined);

            throw error;
        }

        return claimed;
    }

    /** Which of `after`'s settings the bot no longer has, if any. */
    async #changedSince(id: ConversationId, after: BotSettingsValues): Promise<string | undefined> {
        const agent = await this.#app.agentState(id);

        if (after.name !== undefined && this.#app.sessionMeta(id)?.bot?.name !== after.name) {
            return "name";
        }

        if (
            after.instructions !== undefined &&
            (agent?.instructions ?? "") !== after.instructions
        ) {
            return "instructions";
        }

        if (
            after.model !== undefined &&
            (agent?.model?.provider !== after.model.provider ||
                agent.model.modelId !== after.model.modelId)
        ) {
            return "model";
        }

        if (
            after.thinkingLevel !== undefined &&
            (agent?.thinkingLevel ?? "off") !== after.thinkingLevel
        ) {
            return "thinking";
        }

        return undefined;
    }

    /**
     * Mark a change undone (or not, to give it back after a failed Undo), in one commit; a copy of it once marked, and
     * undefined when it was marked so already or is gone.
     */
    async #mark(
        id: ConversationId,
        changeId: string,
        undone: BotChange["undone"],
    ): Promise<BotChange | undefined> {
        let marked: BotChange | undefined;

        await this.#app.harness.commit(async (tx) => {
            const stored = (await tx.doc(BotChangesDoc, id)).changes.find(
                (each) => each.id === changeId,
            );

            if (stored === undefined || (undone !== undefined && stored.undone !== undefined)) {
                return;
            }

            if (undone === undefined) {
                delete stored.undone;
            } else {
                stored.undone = undone;
            }

            // A copy: the stored one is gone once the commit ends.
            marked = JSON.parse(JSON.stringify(stored)) as BotChange;
        }, context);

        return marked;
    }

    /** The settings now, for a call with no fields. */
    async #read(id: ConversationId): Promise<string> {
        const app = this.#app;
        const bot = app.sessionMeta(id)?.bot;
        const agent = await app.agentState(id);
        const model =
            agent?.model === undefined
                ? undefined
                : app.models.getModel(agent.model.provider, agent.model.modelId);

        return [
            `Name: ${bot?.name ?? ""}`,
            `Role: ${bot?.role || "none"}`,
            `Model: ${agent?.model === undefined ? "none" : `${model?.name ?? agent.model.modelId} (${agent.model.provider}/${agent.model.modelId})`}`,
            `Thinking: ${agent?.thinkingLevel ?? "off"}`,
            ...(bot?.file === undefined
                ? []
                : [
                      `From ${bot.file}. Its name and instructions cannot be changed through bot_settings.`,
                  ]),
            `Instructions:\n${agent?.instructions ?? "(none)"}`,
        ].join("\n");
    }

    #tool() {
        return defineTool({
            name: BOT_SETTINGS_TOOL,
            description:
                'Read your own settings by default. To change them when your person asks, pass action: "update". Instructions are replaced whole: keep what should stay.',
            parameters: obj(
                {
                    action: opt(
                        StringEnum(["read", "update"] as const, {
                            description:
                                'Use "read" (default) to inspect settings, or "update" to modify them.',
                        }),
                    ),
                    name: opt(str({ description: "Your new display name" })),
                    instructions: opt(str({ description: "Your full replacement instructions" })),
                    fileRevision: opt(
                        str({
                            description:
                                "Revision returned by bot_settings before editing an agent file.",
                        }),
                    ),
                    model: opt(str({ description: 'A name like "Claude Sonnet", or provider/id' })),
                    thinkingLevel: opt(
                        StringEnum(THINKING_LEVELS, {
                            description: "How hard you reason: raise it when asked to think harder",
                        }),
                    ),
                },
                { open: true },
            ),
            replay: "unsafe",
            execute: (given, api) => this.#settings(settingsAsked(given), api),
        });
    }

    async #settingsBot(id: ConversationId) {
        const app = this.#app;

        if (app.sessionMeta(id)?.forkedFrom?.ownerBot !== undefined) {
            const bot = app.bots.of(id);
            const allows = await app.toolPolicies.allows(id, context);

            return bot?.main !== true && bot?.file !== undefined && allows("bot_settings")
                ? bot
                : undefined;
        }

        const own = app.bots.toolOrigin(id, false);

        return own?.id === id && (own.fresh === undefined || own.bot?.file !== undefined)
            ? own.bot
            : undefined;
    }

    async #settings(args: SettingsArgs, api: ToolExecutionApi) {
        const id = api.conversationId;
        const bot = await this.#settingsBot(id);

        if (bot === undefined) {
            return failed("Only the bot itself, in its own session, changes its settings.");
        }

        const updating = args.action === "update";
        const hasSettings = [args.name, args.instructions, args.model, args.thinkingLevel].some(
            (value) => value !== undefined,
        );

        if (updating !== hasSettings) {
            return failed(
                updating
                    ? 'With action: "update", provide at least one of name, instructions, model, or thinkingLevel.'
                    : 'bot_settings defaults to read-only. Pass action: "update" to modify settings, or omit the setting fields to read.',
            );
        }

        try {
            if (bot.fileClaimReleased === true) {
                throw new Error("The retired bot’s agent file is unavailable.");
            }

            if (bot.main !== true && bot.file !== undefined) {
                return await this.#fileSettings(
                    id,
                    api.taskId,
                    String(api.callId),
                    bot.file,
                    bot.name,
                    args,
                );
            }

            return updating
                ? await this.#inlineSettings(
                      id,
                      api.taskId,
                      String(api.callId),
                      `${api.taskId}:${api.callId}`,
                      args,
                  )
                : reply(await this.#read(id));
        } catch (error) {
            return failed(describe(error));
        }
    }

    async #inlineSettings(
        id: ConversationId,
        taskId: TaskId,
        callId: string,
        changeId: string,
        args: SettingsArgs,
    ) {
        const app = this.#app;
        const done = (await app.harness.snapshot(BotChangesDoc, id, context))?.changes.find(
            (each) => each.id === changeId,
        );

        if (done !== undefined) {
            if (done.undone === undefined) {
                await this.#apply(id, done.after);
            }

            return reply(`${changeSummary(done.after)}.`, {
                change: done.id,
                summary: changeSummary(done.after),
            });
        }

        const change = await this.#change(id, taskId, callId, args);

        if (change === undefined) {
            return reply("Nothing changed: those are your settings already.");
        }

        change.id = changeId;
        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(BotChangesDoc, id);

            doc.changes.push(change);
            doc.changes.splice(0, Math.max(0, doc.changes.length - KEPT));
        }, context);

        try {
            await this.#apply(id, change.after);
        } catch (error) {
            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(BotChangesDoc, id);

                doc.changes = doc.changes.filter((each) => each.id !== changeId);
            }, context);

            throw error;
        }

        const summary = changeSummary(change.after);

        return reply(`${summary}. The owner can undo it from the card in the chat.`, {
            change: change.id,
            summary,
        });
    }

    async #fileSettings(
        id: ConversationId,
        taskId: TaskId,
        callId: string,
        path: string,
        name: string,
        args: SettingsArgs,
    ) {
        const app = this.#app;

        if (!app.bots.agentFiles().some((file) => file.path === path && file.name === name)) {
            throw new Error("The bound agent file is no longer available.");
        }

        if (args.action !== "update") {
            const { source, revision } = readAgentFileForEdit(path);
            const { body } = agentFrontmatter(source);
            const { model, thinking } = modelDefaultsFromSource(source);

            return reply(
                JSON.stringify({
                    name,
                    path,
                    fileRevision: revision,
                    model: model ?? undefined,
                    thinkingLevel: thinking ?? undefined,
                    instructions: body.trim(),
                }),
            );
        }

        if (args.name !== undefined && args.name.trim() !== name) {
            throw new Error("The agent file's bot name cannot be changed through bot_settings.");
        }

        const editable = [args.instructions, args.model, args.thinkingLevel];

        if (editable.every((value) => value === undefined)) {
            return reply("Nothing changed.");
        }

        // The name was checked above: a file bot's never changes here.
        await this.#requireOwnerTurn(id, taskId, callId, { ...args, name: undefined }, () => {
            const ref = modelFor(app, args.model!);

            return `${ref.provider}/${ref.id}`;
        });

        const { fileRevision } = args;

        if (fileRevision === undefined) {
            throw new Error("Read bot_settings for the agent file's revision before editing it.");
        }

        const model =
            args.model === undefined ? undefined : await this.#checkedFileModel(args.model);

        if (args.thinkingLevel !== undefined && !isThinkingLevel(args.thinkingLevel)) {
            throw new Error(`thinkingLevel is one of ${THINKING_LEVELS.join(", ")}.`);
        }

        const bot = app.bots.of(id);

        if (bot?.file !== path) {
            throw new Error("The bot's agent file changed.");
        }

        const modelPatch =
            model === undefined && args.thinkingLevel === undefined
                ? {}
                : app.bots.modelSavePatch(id, bot, readAgentFileForEdit(path).source, {
                      revision: fileRevision,
                      model,
                      thinking: args.thinkingLevel,
                  });
        const changed = editAgentFile(
            path,
            fileRevision,
            { instructions: args.instructions, ...modelPatch },
            { ...NADI_SAVE, guardPermissions: true },
        );

        return reply(
            changed
                ? `Updated ${path}. New sessions use the edited agent file.`
                : "Nothing changed.",
        );
    }

    async #checkedFileModel(spec: string) {
        const app = this.#app;
        const { provider, id: modelId } = modelFor(app, spec);
        const problem = await app.providers.problem({ provider, modelId }, true);

        if (problem !== undefined) {
            throw new Error(`${provider}/${modelId} cannot be used now: ${problem}.`);
        }

        return `${provider}/${modelId}`;
    }

    #inlineIdentityChange(bot: BotProfile, args: SettingsArgs, currentInstructions: string) {
        const before: BotSettingsValues = {};
        const after: BotSettingsValues = {};
        const instructions = args.instructions?.trim() ?? currentInstructions;
        const name = args.name?.trim() ?? bot.name;

        if (bot.file !== undefined && (instructions !== currentInstructions || name !== bot.name)) {
            throw new Error(
                "This bot's name and instructions cannot be changed through bot_settings. Edit its agent file instead.",
            );
        }

        if (instructions !== currentInstructions) {
            const maxChars = this.#app.config.limit("sessionInstructionsChars");

            if (instructions.length > maxChars) {
                throw new Error(`Instructions are at most ${maxChars} characters.`);
            }

            before.instructions = currentInstructions;
            after.instructions = instructions;
        }

        if (name !== bot.name) {
            before.name = bot.name;
            after.name = name;
        }

        return { before, after };
    }

    /** The asked changes, after every check, not yet applied; undefined when nothing differs. */
    async #change(
        id: ConversationId,
        taskId: TaskId,
        callId: string,
        args: SettingsArgs,
    ): Promise<BotChange | undefined> {
        const app = this.#app;
        const bot = app.sessionMeta(id)!.bot!;
        const agent = await app.agentState(id);
        const { before, after } = this.#inlineIdentityChange(bot, args, agent?.instructions ?? "");
        let model = agent?.model;

        if (args.model !== undefined) {
            const chosen = modelFor(app, args.model);

            if (chosen.provider !== model?.provider || chosen.id !== model?.modelId) {
                model = { provider: chosen.provider, modelId: chosen.id };
                after.model = model;

                if (agent?.model !== undefined) {
                    before.model = agent.model;
                }
            }
        }

        const level = agent?.thinkingLevel ?? "off";
        const wanted = args.thinkingLevel ?? level;

        if (!isThinkingLevel(wanted)) {
            throw new Error(`thinkingLevel is one of ${THINKING_LEVELS.join(", ")}.`);
        }

        const resolved =
            model === undefined ? undefined : app.models.getModel(model.provider, model.modelId);
        const thinkingLevel =
            resolved === undefined ? wanted : clampThinkingLevel(resolved, wanted);

        if (thinkingLevel !== level) {
            before.thinkingLevel = level;
            after.thinkingLevel = thinkingLevel;
        }

        if (Object.keys(after).length === 0) {
            return undefined;
        }

        // Check what would change, not padded arguments that repeat current settings.
        await this.#requireOwnerTurn(
            id,
            taskId,
            callId,
            after,
            () => `${after.model!.provider}/${after.model!.modelId}`,
        );

        // Only once the owner asked, and only for a new model: a fresh check can renew a provider's sign-in, and a
        // failed renewal warns the owner.
        if (after.model !== undefined) {
            const { provider, modelId } = after.model;
            const problem = await app.providers.problem({ provider, modelId }, true);

            if (problem !== undefined) {
                throw new Error(`${provider}/${modelId} cannot be used now: ${problem}.`);
            }
        }

        return { id: "", at: Date.now(), before, after };
    }

    /**
     * Name, model and thinking change on the owner's own message, or on a verified hand-off's brief with a model the
     * owner already allowed for subagents. A hand-off never replaces instructions.
     */
    async #requireOwnerTurn(
        id: ConversationId,
        taskId: TaskId,
        callId: string,
        change: Partial<Record<"name" | "instructions" | "model" | "thinkingLevel", unknown>>,
        model: () => string,
    ) {
        const app = this.#app;
        const facts = await app.turnFacts(id, taskId);
        const delegated = facts?.origin === "owner-delegated" || (facts?.receipts.length ?? 0) > 0;
        const asked = (["instructions", "name", "model", "thinkingLevel"] as const).filter(
            (key) => change[key] !== undefined,
        );

        if (delegated) {
            for (const op of asked) {
                const { reasons } = decideCapability({ turn: { facts } }, "bot_settings", op);

                if (reasons.length > 0) {
                    throw new Error(`${reasons[0]} Tell the owner what you would change.`);
                }
            }
        }

        if (asked.every((key) => key === "instructions")) {
            return;
        }

        const run = await runSoFar(app, id, callId);
        const nestedClean = !callId.includes("/") || (await this.#cleanCodemodeCall(id, taskId));

        if (!(run.byOwner || (delegated && run.delegated)) || run.outside || !nestedClean) {
            throw new Error(
                "Your name, model, and thinking change only when the owner asks you in their own message, before you read anything else, or in a verified hand-off. Tell them what you would change.",
            );
        }

        if (
            delegated &&
            change.model !== undefined &&
            !app.config.subagentModels.includes(model())
        ) {
            throw new Error(
                `${model()} is not a model the owner allowed for delegated work (Settings, models for subagents). Tell them what you would change.`,
            );
        }
    }

    async #cleanCodemodeCall(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const current = await this.#app.harness.commit(async (tx) => {
            const task = await tx.task(taskId);
            const input = task?.input as ToolTaskInput | undefined;

            if (
                task?.kind !== ToolTask.definition.name ||
                task.conversationId !== id ||
                input?.kind !== "nested"
            ) {
                return undefined;
            }

            const match = /^c([1-9]\d{0,2})$/.exec(input.key);

            return match === null ? undefined : { parent: input.parent, index: Number(match[1]) };
        }, context);

        if (current === undefined) {
            return false;
        }

        for (let prior = 1; prior < current.index; prior++) {
            const slot = await this.#app.harness.snapshot(
                NestedCallDoc,
                current.parent,
                `c${prior}`,
                context,
            );

            if (slot?.taskId === undefined) {
                return false;
            }

            const clean = await this.#app.harness.commit(async (tx) => {
                const sibling = await tx.task(slot.taskId!);
                const sibInput = sibling?.input as ToolTaskInput | undefined;

                return (
                    sibling?.kind === ToolTask.definition.name &&
                    sibling.conversationId === id &&
                    sibInput?.kind === "nested" &&
                    sibInput.parent === current.parent &&
                    CLEAN_RESULTS.has(sibInput.call.name)
                );
            }, context);

            if (!clean) {
                return false;
            }
        }

        return true;
    }

    /**
     * Give the bot `values`, as `user` (the owner, for the bot's own call): name and instructions through the bot's own
     * edit, which checks them (a file's bot, a name taken); then the model, which nothing there can refuse. The same
     * again changes nothing.
     */
    async #apply(id: ConversationId, values: BotSettingsValues, user = ownerOf(this.#app)!) {
        const app = this.#app;
        const { name, instructions, model, thinkingLevel } = values;

        if (name !== undefined || instructions !== undefined) {
            await app.bots.update(
                user,
                id,
                {
                    ...(name === undefined ? {} : { name }),
                    ...(instructions === undefined ? {} : { instructions }),
                },
                { legacyNameOnly: true },
            );
        }

        if (model !== undefined || thinkingLevel !== undefined) {
            await app.harness.commit(async (tx) => {
                await configure(tx, id, { model, thinkingLevel });
                await setProfileModelSource(tx, id, "override");
            }, context);
        }
    }
}
