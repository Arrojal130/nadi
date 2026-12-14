/**
 * Background tasks let Pi start a command and not wait for it (a dev server, a long build, a test run), read what it
 * printed later, and stop it; Pi gets a message when it ends. Its command passes Lancet Guard when enabled, and shows
 * in Running now, where the owner can stop it too. While this extension is off, no new tasks start, while watches and
 * stops continue running in core.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import {
    BACKGROUND_EXTENSION,
    BACKGROUND_PREFIX,
    type BackgroundTask,
    type ByteRange,
    duration,
    outcome,
} from "../sessions/runs/background.ts";
import { hasExposedTool, type ApprovalAnswer, type NadiHost } from "../extension-runtime/host.ts";

const guide = (quiet: string, taskQuiet: string) =>
    `Use the background tool for a command that runs long or never ends by itself (a dev server, a watcher, a long build or test run): start it, carry on, and read its output when you need it. Use bash for a command you need the result of now. A message that starts with "${BACKGROUND_PREFIX.trim()}" says that one of your background tasks ended with its status; read its output with action output if you need it. Stop the tasks you no longer need, such as a dev server once you are done with it. A task ends when the processes it started end; one that left a daemon running (a build tool's) says so, and a stop ends the daemon too.${quiet}${taskQuiet}`;

/** `background` is explicit-only (never auto-included via `plugin:background.ts` or "All groups"). */
export const toolGroupExclude = ["background"];

const NOTIFY_DESCRIPTION =
    "start: get a message when it ends (default true). In delegated work, explicit notify: true waits for completion. For persistent servers or daemons pass false or omit notify.";

export default function createBackground(host: NadiHost) {
    // A server from before background tasks: its next start has them.
    if ((host as Partial<NadiHost>).background === undefined) {
        return defineExtension({ name: BACKGROUND_EXTENSION });
    }

    const background = host.background;

    const quietNote = () => {
        const { commandQuietMs, taskQuietMs } = background.limits;
        const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

        return [
            commandQuietMs > 0
                ? ` A bash command that prints nothing for ${minutes(commandQuietMs)} is stopped as timed out, with what it printed, unless you pass timeout.`
                : "",
            taskQuietMs > 0
                ? ` A background task that prints nothing for ${minutes(taskQuietMs)} is stopped too, unless you start it with quietMinutes (0 for a server or a watcher that can be quiet for hours).`
                : "",
        ] as const;
    };

    const tool = defineTool({
        name: "background",
        description:
            "Run a background command on Host across server restarts. start takes a command. To resume an ended job, also pass jobId and expectedAttempt. Each launch has its own output and attempt ID. output reads new output by id (20,000 characters max); list shows this session's commands. jobs shows current attempts and recent adverse outcomes in this session, without their logs. stop takes id for a single task, or jobId and expectedAttempt for a job.",
        parameters: obj(
            {
                action: StringEnum(["start", "output", "list", "jobs", "stop"] as const, {
                    description: "Start or stop a task, read its output, or list tasks or jobs.",
                }),
                command: opt(str({ description: "start: the bash command to run" })),
                notify: opt(bool({ description: NOTIFY_DESCRIPTION })),
                quietMinutes: opt(
                    num({
                        description:
                            "start: stop it after this many minutes with no output; 0: never (a server). Default: the owner's setting",
                    }),
                ),
                id: opt(str({ description: "output, stop: a task ID from this session" })),
                jobId: opt(str({ description: "start, stop: logical job in this session" })),
                expectedAttempt: opt(
                    str({ description: "start, stop: current attempt ID from jobs" }),
                ),
            },
            { open: true },
        ),
        // Safe to run again: a start finds the task this very call reserved and never starts it twice, an output reads
        // the part this call pinned, and a stop of a task that ended changes nothing.
        replay: "safe",
        execute: async (args, api, context) => {
            const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });
            const auth = { taskId: api.taskId };
            const key = `${api.taskId}:${api.callId}`;
            const line = (item: BackgroundTask) =>
                `${item.id}: ${outcome(item)}, ${item.status === "running" ? `for ${duration(Date.now() - item.startedAt)}` : `after ${duration((item.endedAt ?? item.startedAt) - item.startedAt)}`} · ${background.describe(api.conversationId, item, 200)}`;

            const guarded = args.jobId !== undefined || args.expectedAttempt !== undefined;

            if (
                guarded &&
                (args.jobId === undefined ||
                    args.expectedAttempt === undefined ||
                    args.id !== undefined ||
                    (args.action !== "start" && args.action !== "stop"))
            ) {
                throw new Error(
                    "For a job start or stop, give both jobId and expectedAttempt, not id.",
                );
            }

            const isAntigravity = (item: BackgroundTask) =>
                item.key?.startsWith("antigravity:") === true;

            const rejectIfAntigravity = async (target: {
                id?: string;
                jobId?: string;
                expectedAttempt?: string;
            }) => {
                const items = await background.list(api.conversationId, auth);
                const hit = items.find(
                    (item) =>
                        isAntigravity(item) &&
                        ((target.id !== undefined && item.id === target.id) ||
                            (target.expectedAttempt !== undefined &&
                                item.id === target.expectedAttempt) ||
                            (target.jobId !== undefined && item.jobId === target.jobId)),
                );

                if (hit !== undefined) {
                    throw new Error(
                        `Run ${hit.id} belongs to Antigravity; use the antigravity tool instead of background.`,
                    );
                }
            };

            if (args.action === "jobs") {
                const allItems = await background.list(api.conversationId, auth);
                const antigravityIds = new Set(
                    allItems.filter(isAntigravity).map((item) => item.id),
                );
                const antigravityJobIds = new Set(
                    allItems
                        .filter(isAntigravity)
                        .map((item) => item.jobId)
                        .filter((jobId): jobId is string => jobId !== undefined),
                );
                const summary = await background.jobs(api.conversationId, auth);
                const keep = (row: { attemptId: string; jobId: string }) =>
                    !antigravityIds.has(row.attemptId) && !antigravityJobIds.has(row.jobId);

                return reply(
                    JSON.stringify({
                        ...summary,
                        jobs: summary.jobs.filter(keep),
                        recentAdverse: summary.recentAdverse.filter(keep),
                    }),
                );
            }

            if (args.action === "list") {
                const items = (await background.list(api.conversationId, auth)).filter(
                    (item) => !isAntigravity(item),
                );

                return reply(
                    items.length === 0
                        ? "No background tasks in this session."
                        : items.map(line).join("\n"),
                );
            }

            if (args.action === "start") {
                if (args.command === undefined) {
                    throw new Error("start needs a command.");
                }

                if (guarded) {
                    await rejectIfAntigravity({
                        jobId: args.jobId,
                        expectedAttempt: args.expectedAttempt,
                    });
                }

                const approved =
                    (await api.memo<ApprovalAnswer>("pocket.approval", context))?.allow === true;
                const request = {
                    command: args.command,
                    key,
                    taskId: api.taskId,
                    ...(approved ? { guardApproved: true } : {}),
                    ...(args.notify === undefined ? {} : { notify: args.notify }),
                    ...(typeof args.quietMinutes === "number" && Number.isFinite(args.quietMinutes)
                        ? { quietMinutes: args.quietMinutes }
                        : {}),
                };
                const requestedBy = guarded ? undefined : host.requesterOf(api.conversationId);
                const item = guarded
                    ? await background.controlJob(
                          api.conversationId,
                          {
                              action: "start",
                              ...request,
                              jobId: args.jobId!,
                              expectedAttempt: args.expectedAttempt!,
                          },
                          context.abortSignal,
                      )
                    : await background.start(
                          api.conversationId,
                          { ...request, ...(requestedBy === undefined ? {} : { requestedBy }) },
                          context.abortSignal,
                      );

                // This call, run again after a restart cut its start off: it is not started twice.
                if (item.status === "starting") {
                    return reply(
                        item.windowsJob === undefined
                            ? `A restart cut off the start of ${item.id}. It is not started again: Nadi looks for its process within a minute, and keeps it or records that it never ran. Check with list.`
                            : `A restart cut off the start of ${item.id}. Nadi could not confirm whether it ran and will not retry it automatically. Check with list.`,
                    );
                }

                if (item.status === "lost" && item.windowsJob !== undefined && item.pid === 0) {
                    return reply(
                        `Nadi could not confirm whether ${item.id} ran and will not retry it automatically. Check with list.`,
                    );
                }

                if (item.status !== "running") {
                    return reply(
                        `${item.id} started and has since ${outcome(item)}. Read it with action output.`,
                    );
                }

                return reply(
                    `Started ${item.id}${item.jobId === undefined ? "" : ` (attempt ${item.attempt} of job ${item.jobId})`} (pid ${item.pid}) in ${item.cwd}. ${item.notify ? "You get a message when it ends." : "You get no message when it ends: check it with list."} Read what it prints with action output, id ${item.id}.`,
                );
            }

            if (args.action === "stop" && guarded) {
                await rejectIfAntigravity({
                    jobId: args.jobId,
                    expectedAttempt: args.expectedAttempt,
                });
                const item = await background.controlJob(
                    api.conversationId,
                    {
                        action: "stop",
                        jobId: args.jobId!,
                        expectedAttempt: args.expectedAttempt!,
                        taskId: api.taskId,
                    },
                    context.abortSignal,
                );

                const remaining =
                    item.processAlive === undefined
                        ? " Process identity is unknown; termination is not confirmed."
                        : item.processAlive
                          ? " Verified processes still run."
                          : "";

                return reply(`${item.id}: ${outcome(item)}.${remaining}`);
            }

            if (args.id === undefined) {
                throw new Error(`${args.action} needs the task's id.`);
            }

            if (args.action === "stop") {
                await rejectIfAntigravity({ id: args.id });
                const item = await background.stop(api.conversationId, args.id, "pi", auth);

                if (item === undefined) {
                    return reply(`There is no background task ${args.id}.`);
                }

                return reply(
                    item.status === "stopped"
                        ? `Stopped ${item.id}.`
                        : `${item.id} had already ended: ${outcome(item)}. Anything it left running is stopped.`,
                );
            }

            // Enforce private-owner / Host / non-taint authorization and antigravity boundary BEFORE returning any cached memo reply.
            await background.authorize(api.conversationId, auth);
            await rejectIfAntigravity({ id: args.id });

            // What this call answered, kept with the call: run again, it answers the same, even after a trim.
            const answered = await api.memo<string>(`background.output.${args.id}`, context);

            if (answered !== undefined) {
                return reply(answered);
            }

            // The part this call reads, kept with the call before the read moves on.
            const pin = (range: ByteRange) =>
                api.memo<ByteRange>(`background.read.${args.id}`, range, context);
            const read = await background.read(api.conversationId, args.id, pin, auth);

            if (read === undefined) {
                return reply(`There is no background task ${args.id}.`);
            }

            const state = `${read.item.id}: ${outcome(read.item)}.`;
            const skipped =
                read.skipped > 0
                    ? `\n[${read.skipped} bytes before this not shown: past what one read gives, or dropped from a log that grew too long]`
                    : "";
            const text =
                read.text !== ""
                    ? `${state}${skipped}\n${read.text}`
                    : read.skipped > 0
                      ? `${state} ${read.skipped} bytes since the last read are gone: the log passed its limit, and its oldest part was removed.`
                      : `${state} Nothing new since the last read.`;

            return reply(await api.memo(`background.output.${args.id}`, text, context));
        },
    });

    // Note: `background.task` is registered in `pocket-core` (not here) so adoption, watching, and stopping
    // continue working even when this UI/tool extension is toggled off.
    return defineExtension({
        name: BACKGROUND_EXTENSION,
        tools: [tool],
        sections: [
            section("background_tasks", ({ agent }) =>
                hasExposedTool(agent, "background") ||
                agent.callable.some(
                    (tool) =>
                        tool.name === "background" &&
                        tool.deferred !== true &&
                        tool.callers?.includes("model") === false,
                )
                    ? guide(...quietNote())
                    : undefined,
            ),
        ],
    });
}
