// Where the app opens Antigravity's run viewer from: a run's row in Background, the antigravity tool's card, and the
// message when a run ends. The viewer is the `run` sheet of the built-in `antigravity` browser module, which loads
// only for the owner while the module is on: for anyone else, and while it loads, nothing here shows.
import { moduleSheetReady, openModuleSheet } from "./extension-ui.js";

const MODULE = "antigravity";
const SHEET = "run";
const RUN_ID = /^[0-9a-f]{6,16}$/i;
const BG_TASK_HEADER = /^\[background\] Task ([0-9a-f]{6,16}) /i;
const AGY_END_LINE =
    /(?:^|\n)(?:Read the whole report with|If you need its output, call) the antigravity tool: action output, id ([0-9a-f]{6,16})\.(?:\n<\/background-output>)?$/i;

/** Whether the viewer can open here now. */
export const agyViewer = () => moduleSheetReady(MODULE, SHEET);

/** Open run `id` of session `session`; `focus: "report"` puts its report in view. */
export function openAgyRun(session, id, focus) {
    return openModuleSheet(MODULE, SHEET, { session, id, ...(focus ? { focus } : {}) });
}

/** A background task Antigravity started: the server names its source, from the task's key. */
export const isAgyTask = (task) => task?.source === "antigravity";

/**
 * The run an antigravity tool call is about: `start`'s from what it said, or the `id` it was given. Undefined for a call
 * of another tool, a list, or a start that did not start one.
 */
export function agyRunOfCall(call, resultText) {
    if (call?.name !== "antigravity") {
        return undefined;
    }

    const args = call.args ?? {};

    if (args.action === "start") {
        return /\bAntigravity run ([0-9a-f]{6,16})\b/i.exec(resultText ?? "")?.[1];
    }

    return ["output", "steer", "stop"].includes(args.action) &&
        typeof args.id === "string" &&
        RUN_ID.test(args.id)
        ? args.id
        : undefined;
}

/**
 * The run id of a `[background]` completion message for an Antigravity run (both summarized reports and status-only
 * notices), only when the task header id matches the antigravity tool line id.
 */
export function agyRunOfEndMessage(text) {
    if (typeof text !== "string" || !text.startsWith("[background] ")) {
        return undefined;
    }

    const taskId = BG_TASK_HEADER.exec(text)?.[1];
    const agyId = AGY_END_LINE.exec(text.trimEnd())?.[1];

    return taskId !== undefined &&
        agyId !== undefined &&
        taskId.toLowerCase() === agyId.toLowerCase()
        ? taskId
        : undefined;
}
