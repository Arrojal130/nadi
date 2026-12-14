/** Names sessions after their first complete answer and offers the session_title tool. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { NadiHost } from "../extension-runtime/host.ts";

const TOOL = "session_title";

export const toolGroups = { "nadi-chat-tools": [TOOL] };

export default function sessionTitle(host: NadiHost) {
    return defineExtension({
        name: "noid-session-title",
        tasks: [host.titles.task],
        tools: [
            defineTool({
                name: TOOL,
                description:
                    "Generate a new title for this session, or set its title marker with status: open, close, later, waiting, drop. A marker never archives.",
                parameters: obj({
                    status: opt(str({ description: "Title marker; omit to generate a title" })),
                }),
                replay: "unsafe",
                execute: async ({ status }, api, context) => ({
                    output: [
                        {
                            type: "text",
                            text: await host.titles.name(
                                api.conversationId,
                                status,
                                context.abortSignal,
                            ),
                        },
                    ],
                }),
            }),
        ],
    });
}
