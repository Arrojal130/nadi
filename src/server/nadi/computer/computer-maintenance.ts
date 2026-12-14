import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { NadiApp } from "../../app.ts";

export const COMPUTER_MAINTENANCE_EXTENSION = "noid-computer-maintenance";
export const COMPUTER_MAINTENANCE_TOOL = "computer_maintenance";

function reply(text: string, refused = false) {
    return { output: [{ type: "text" as const, text }], ...(refused ? { isError: true } : {}) };
}

/** Explicit-only, never a tool group: this changes the Computer used by all bots. */
export function computerMaintenanceExtension(
    app: NadiApp,
    allowed: (id: ConversationId) => boolean,
) {
    return defineExtension({
        name: COMPUTER_MAINTENANCE_EXTENSION,
        tools: [
            defineTool({
                name: COMPUTER_MAINTENANCE_TOOL,
                description:
                    "On the owner's direct request, queue idle Computer maintenance. Restart keeps active folders; Recreate applies the current owner-saved folders. Check Settings → Computer for the result.",
                parameters: obj({
                    action: StringEnum(["restart", "recreate"] as const, {
                        description: "Restart the Computer or recreate it with the saved folders.",
                    }),
                }),
                callers: ["model"],
                replay: "unsafe",
                execute: async ({ action }, api, context) => {
                    const id = api.conversationId;

                    if (!(await app.canRunComputerMaintenance(id, api.taskId))) {
                        return reply(
                            "Refused: requires a direct owner turn in the main bot's original session on Host.",
                            true,
                        );
                    }

                    context.abortSignal?.throwIfAborted();
                    const result = app.computer.requestModelMaintenance(action, () => allowed(id));

                    if ("refused" in result) {
                        return reply(`Refused: ${result.refused}`, true);
                    }

                    if ("operation" in result) {
                        return result.operation === action
                            ? reply(
                                  `Started: ${action} was already in progress. No new request was queued.`,
                              )
                            : reply(`Refused: ${result.operation} is already in progress.`, true);
                    }

                    return reply(
                        `Waiting: ${result.waiting} will start when the Computer is idle. Check Settings → Computer for the result.`,
                    );
                },
            }),
        ],
    });
}
