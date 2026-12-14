// Edit bot → Manage: move a bot between the Computer and Host, keeping its sessions.
// Server: src/server/nadi/bots/bot-move.ts.
import { useEffect, useState } from "preact/hooks";
import { InfoTip, SubSheet } from "../../shell/controls.js";
import { api, closeSheet, navigate, notify } from "../../sessions/stream/store.js";
import { html } from "../../shell/ui.js";

const SIDE = { host: "Host", computer: "the Computer" };
const REACH = {
    host: {
        gains: "bash, read, write and edit run unsandboxed as your user; the Host checkout, worktrees, git and project scripts; Host skills.",
        loses: "the desktop extension and its tools; Computer-only skills and packages. The browser stays.",
    },
    computer: {
        gains: "commands run inside the Computer, away from Host files outside the bind; the desktop extension in its original and fresh sessions; Computer skills and packages.",
        loses: "the Host checkout and Host-only skills. A bot made on Host keeps desktop tools off until you enable Desktop in Tools.",
    },
};

export function BotMove({ id, kind }) {
    const [open, setOpen] = useState(false);

    return html`
        <button class="button small" type="button" onClick=${() => setOpen(true)}>
            ${kind === "host" ? "Move to Computer" : "Move to Host"}
        </button>
        ${open && html`<${BotMoveSheet} id=${id} onClose=${() => setOpen(false)} />`}
    `;
}

function BotMoveSheet({ id, onClose }) {
    const [status, setStatus] = useState(null);
    const [pause, setPause] = useState([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const url = `bots/${id}/move`;

    // Always the stored placement: after a lost reply the sheet shows what happened.
    // It never toggles blind.
    // A route that is gone after a refresh drops out of the picker too.
    const load = () =>
        api(url, { preview: true }).then(
            (next) => {
                setStatus(next);
                setPause((keys) => keys.filter((key) => next.routes.some((r) => r.key === key)));
            },
            (failure) => setError(failure.message),
        );

    useEffect(() => {
        load();
    }, [id]);

    // A finished move or file write closes the sheet, so a second tap cannot move the bot back.
    const send = async (body, done, close = false) => {
        setBusy(true);
        setError("");

        try {
            const result = await api(url, body);

            setStatus(result.status);
            setPause([]);
            notify(
                result.fileError ? "error" : "info",
                result.fileError ? `Agent file not updated: ${result.fileError}` : done,
            );

            if (close && !result.fileError) {
                onClose();
            }
        } catch (failure) {
            setError(failure.message);
            await load();
        } finally {
            setBusy(false);
        }
    };

    const title = status ? `Move to ${SIDE[status.to]}` : "Move bot";
    const blocked = !status || status.blockers.length > 0 || busy;
    const confirm = () =>
        send(
            { from: status.from, to: status.to, digest: status.digest, pause },
            `Moved to ${SIDE[status.to]}.`,
            true,
        );
    const finish = () =>
        send(
            { finish: true, revision: status.finish.revision },
            "The agent file names the bot's folder.",
            true,
        );
    const resume = (key) => send({ resume: [key] }, "Resumed.");
    const footer = html`<${MoveFooter}
        status=${status}
        busy=${busy}
        blocked=${blocked}
        title=${title}
        onConfirm=${confirm}
        onFinish=${finish}
        onClose=${onClose}
    />`;

    return html`<${SubSheet} title=${title} footer=${footer} onClose=${onClose}>
        ${error && html`<p class="error" role="alert">${error}</p>`}
        ${!status && !error && html`<p class="muted small">Checking…</p>`}
        ${
            status &&
            html`<${MoveDetails}
                status=${status}
                pause=${pause}
                setPause=${setPause}
                resume=${resume}
                busy=${busy}
            />`
        }
    <//>`;
}

function MoveFooter({ status, busy, blocked, title, onConfirm, onFinish, onClose }) {
    const finish = Boolean(status?.finish);
    const idle = finish ? "Finish move" : title;

    return html`<div class="bot-sheet-footer">
        <div class="sheet-actions">
            <button class="button" type="button" onClick=${onClose}>Cancel</button>
            <button
                class="button primary"
                type="button"
                disabled=${finish ? busy : blocked}
                onClick=${finish ? onFinish : onConfirm}
            >
                ${busy ? "Working…" : idle}
            </button>
        </div>
    </div>`;
}

function ChatLink({ session }) {
    return html`<button
        class="button small"
        type="button"
        onClick=${() => {
            closeSheet();
            navigate(session);
        }}
    >
        Session #${session}
    </button>`;
}

function MoveDetails({ status, pause, setPause, resume, busy }) {
    const reach = REACH[status.to];

    return html`
        ${status.blockers.map(
            (blocker) => html`<p class="error" role="alert">
                ${blocker.session !== undefined && html`<${ChatLink} session=${blocker.session} />`}
                ${" "}${blocker.text}
            </p>`,
        )}
        ${
            status.finish &&
            html`<p>
                The agent file says <span class="mono">${status.finish.from}</span>; Finish move
                writes <span class="mono">${status.finish.to}</span>.
            </p>`
        }
        <div class="label">Sessions and subagents that move: ${status.members.length}</div>
        <ul class="sheet-list">
            ${status.members.map(
                (member) => html`<li class="mono small">
                    #${member.id} ${member.from} → ${member.to || "?"}
                </li>`,
            )}
        </ul>
        ${
            status.file &&
            html`<p>
                Agent file <span class="mono">nadiFolder</span>:${" "}
                <span class="mono">${status.file.to}</span>
            </p>`
        }
        <p><strong>Gains:</strong> ${reach.gains}</p>
        <p><strong>Loses:</strong> ${reach.loses}</p>
        ${
            status.left.length > 0 &&
            html`<p>
                Sessions it started on Host stay there:${" "}
                ${status.left.map((session) => html`<${ChatLink} session=${session} />`)}
            </p>`
        }
        ${
            status.to === "host" &&
            html`<${PausePicker} status=${status} pause=${pause} setPause=${setPause} />`
        }
        ${
            status.paused.length > 0 &&
            html`<${PausedRoutes} status=${status} resume=${resume} busy=${busy} />`
        }
    `;
}

function PausePicker({ status, pause, setPause }) {
    const toggle = (key, on) =>
        setPause(on ? [...pause, key] : pause.filter((each) => each !== key));

    return html`<fieldset>
        <legend class="label-info">
            Pause while on Host
            <${InfoTip} label="Pause while on Host">
                Ticked scheduled routines wait.${" "}
                Ticked incoming webhooks, bot mail and delegations are refused, not saved.${" "}
                Unticked routes run on Host.
            <//>
        </legend>
        ${status.routes.map(
            (route) => html`<label class="bot-check">
                <input
                    type="checkbox"
                    checked=${pause.includes(route.key)}
                    onChange=${(event) => toggle(route.key, event.currentTarget.checked)}
                />
                <span>${route.label}</span>
            </label>`,
        )}
        <p class="muted small">
            Not paused here: group rounds and results of work this bot asked others for can still
            start turns on Host.
        </p>
    </fieldset>`;
}

function PausedRoutes({ status, resume, busy }) {
    const label = (key) => status.routes.find((route) => route.key === key)?.label ?? key;

    return html`<div class="label">Paused</div>
        ${status.paused.map(
            (key) => html`<p>
                ${label(key)}${" "}
                <button
                    class="button small"
                    type="button"
                    disabled=${busy}
                    onClick=${() => resume(key)}
                >
                    Resume
                </button>
            </p>`,
        )}`;
}
