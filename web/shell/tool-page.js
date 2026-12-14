// the owner's tools (group threads, the shared computer's terminal and desktop) as pages in the conversation's
// place, as the subagents board shows: room for a chat, a shell, or a screen, where a dialog over the conversation was
// cramped. Back, or ×, goes back to the conversation; Esc is the tool's own (a shell's editor needs it).
import { store } from "../sessions/stream/store.js";
import { lazyView } from "./lazy.js";
import { html } from "./ui.js";

const DesktopPage = lazyView(
    () => import("../computer/desktop.js"),
    (mod) => mod.DesktopPage,
);
const GroupsPage = lazyView(
    () => import("../bots/settings/groups.js"),
    (mod) => mod.GroupsPage,
);
const CalendarPage = lazyView(
    () => import("../triggers/calendar-page.js"),
    (mod) => mod.CalendarPage,
);
const RoutinePage = lazyView(
    () => import("../triggers/routine-page/page.js"),
    (mod) => mod.RoutinePage,
);
const HookPage = lazyView(
    () => import("../triggers/hook-page.js"),
    (mod) => mod.HookPage,
);
const TerminalPage = lazyView(
    () => import("../computer/terminal.js"),
    (mod) => mod.TerminalPage,
);

/** The tool open now, by its kind. */
export function ToolPage() {
    const { tool } = store.state;

    if (tool.kind === "desktop") {
        return html`<${DesktopPage} />`;
    }

    if (tool.kind === "calendar") {
        return html`<${CalendarPage} />`;
    }

    if (tool.kind === "routine") {
        return html`<${RoutinePage}
            key=${tool.home === null ? `new:${tool.botId ?? ""}:${tool.from ? "copy" : ""}` : `${tool.home}:${tool.scheduleId ?? ""}`}
            home=${tool.home}
            scheduleId=${tool.scheduleId}
            botId=${tool.botId}
            from=${tool.from}
        />`;
    }

    if (tool.kind === "hook") {
        return html`<${HookPage} key=${tool.id ?? "new"} id=${tool.id} fresh=${tool.fresh} />`;
    }

    if (tool.kind === "groups") {
        return html`<${GroupsPage} create=${tool.create === true} />`;
    }

    return html`<${TerminalPage} key=${tool.cwd ?? ""} cwd=${tool.cwd} />`;
}
