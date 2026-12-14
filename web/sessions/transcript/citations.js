import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "../../shell/back.js";
import { html, Icon, Markdown, replyText, writtenText } from "../../shell/ui.js";
import { useConversation } from "../stream/conversation-view.js";
import { sessionBot } from "../stream/store.js";
import { jumpToEntry, showHistory } from "./chat.js";

// Only the checked footer of a bot summary. Ordinary prose (including IDs) is Markdown as before.
function parse(summary) {
    const [notes, footer] = summary.split("\n\nNadi sources v1:\n");
    const refs = [];

    if (footer?.endsWith("\n</summary>")) {
        for (const line of footer.split("\n").slice(0, -1)) {
            const match = /^Source #([1-9]\d*) (user|assistant|toolResult): (.{1,120})$/.exec(line);

            if (!match || refs.length === 8) {
                return null;
            }

            refs.push({ id: Number(match[1]), kind: match[2], text: match[3] });
        }
    }

    return refs.length ? { notes: notes.split("<summary>\n").at(-1), refs } : null;
}

const CITATION_PAGES = 25;

// As in Find, page before the current head. One scan for all sources; never cross a reset.
async function earlier(conv, head, refs, live) {
    const first = Math.min(...refs.map((ref) => ref.id));
    const pages = [];
    let before = head;

    while (
        pages.length < CITATION_PAGES &&
        live() &&
        conv.view.entries.get(head)?.kind === "compaction"
    ) {
        const page = await conv.actions.history(before);
        const reset = page.findLastIndex((entry) => entry.kind === "reset");

        pages.push(page.slice(reset + 1));

        // A coldResume divider can sort ahead of a lower stored ID.
        const next = Math.min(...page.map((entry) => entry.id));

        if (reset >= 0 || !page.length || next >= before) {
            break;
        }

        before = next;

        if (page.some((entry) => entry.kind === "assistant" && entry.id < first)) {
            break;
        }
    }

    return pages.reverse().flat();
}

function locate(entries, ref) {
    const at = entries.findIndex((entry) => entry.id === ref.id);
    const entry = entries[at];

    if (entry?.kind !== ref.kind) {
        return -1;
    }

    if (entry.kind !== "toolResult") {
        const text = entry.kind === "user" ? writtenText(entry) : replyText(entry);

        return text.includes(ref.text) ? at : -1;
    }

    if (ref.text !== `${entry.name} ${entry.isError ? "failed" : "returned"}`) {
        return -1;
    }

    const call = entries.findLastIndex((row, i) => i < at && row.kind === "assistant");
    const matches = (block) =>
        block.type === "toolCall" && block.id === entry.callId && block.name === entry.name;

    return entries[call]?.blocks.some(matches) ? call : -1;
}

export function Summary({ entry }) {
    const conv = useConversation();
    const data = sessionBot(conv.id) && parse(entry.summary);

    if (!data) {
        return html`<${Markdown} text=${entry.summary} />`;
    }

    return html`<${Markdown} text=${data.notes} />
        <${Sources} key=${conv.view.order[0]} refs=${data.refs} />`;
}

function Sources({ refs }) {
    const conv = useConversation();
    const chat = conv.id;
    const head = conv.view.order[0];
    const [entries, setEntries] = useState(null);
    const [place, setPlace] = useState(null);
    const [error, setError] = useState(false);
    const active = useRef(null);

    useLayoutEffect(() => {
        let live = true;
        const current = () => live && chat === conv.id && head === conv.view.order[0];

        earlier(conv, head, refs, current).then(
            (rows) => current() && setEntries(rows),
            () => current() && setError(true),
        );

        return () => {
            live = false;
            active.current = null;
        };
    }, [chat, head]);

    useBack(Boolean(place), () => {
        active.current = null;
        setPlace(null);
        const { button, top, root, here, history } = place;

        if (here()) {
            conv.set({ history });
            requestAnimationFrame(() => {
                if (here()) {
                    button.focus({ preventScroll: true });
                    root.scrollTop += button.getBoundingClientRect().top - top;
                }
            });
        }
    });

    const jump = async (button, ref, at) => {
        const root = button.closest(".scroller");
        const here = () =>
            button.isConnected &&
            root.contains(button) &&
            chat === conv.id &&
            head === conv.view.order[0];
        const current = () => active.current === here && here();
        const top = button.getBoundingClientRect().top;

        active.current = here;
        setPlace({ button, root, here, top, history: conv.ui.history });
        setError(false);

        try {
            const result = entries.find((entry) => entry.id === ref.id);
            const full = result.clipped ? await conv.actions.fullEntry(result.id) : result;

            if (current()) {
                const history = entries.map((row) => (row === result ? full : row));

                showHistory(conv, history, at);
                jumpToEntry(ref.id, { root, chat, current });
            }
        } catch {
            if (current()) {
                setError(true);
                setPlace(null);
            }
        }
    };

    const source = (ref) => {
        const at = locate(entries, ref);

        return (
            at >= 0 &&
            html`<button
                class="text-action summary-source"
                onClick=${(event) => jump(event.currentTarget, ref, at)}
            >
                <${Icon} name="up" size=${14} />
                <span class=${ref.kind === "toolResult" ? "mono" : ""}>${ref.text}</span>
            </button>`
        );
    };

    return html`${entries && refs.map(source)}
        ${error && html`<div class="error" role="alert">Could not open source</div>`}`;
}
