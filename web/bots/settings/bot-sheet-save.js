// One click, the existing independent writes. Only acknowledge a write once it returns successfully.
import { api } from "../../sessions/stream/store.js";
import { BOT_SAVE_FIELDS, coreSaveField } from "./bot-sheet-shell.js";

const DEFAULTS = "Profile defaults";
const DELEGATION = "Delegation";

export function botSaveProgress(plan, followUps) {
    const pending = [
        ...(plan.body ? [DEFAULTS] : []),
        ...(plan.delegation ? [DELEGATION] : []),
        ...followUps.map(({ label }) => label),
    ];
    const saved = [];

    return {
        done(label) {
            pending.splice(pending.indexOf(label), 1);
            saved.push(label);
        },
        report(errors = []) {
            return { saved, pending, errors };
        },
    };
}

function isStaleRevisionConflict(error) {
    return (
        error?.status === 409 &&
        /latest revision|agent file changed|saved in (?:Noid|Nadi)\. Reload|reload the bot's settings/i.test(
            error.message ?? "",
        )
    );
}

function reviewWriteError(core, error, plan) {
    const reason = error?.message ?? String(error);
    const label = DEFAULTS;

    if (isStaleRevisionConflict(error)) {
        core.setConflict({ kind: "stale", message: reason });

        return { reason, inConflict: true };
    }

    const field = coreSaveField(error, plan.body ?? {});

    if (field === BOT_SAVE_FIELDS.folders) {
        core.setSkillsState((prev) => ({ ...prev, foldersError: reason }));
    }

    return { label, reason, field };
}

export async function saveBotPolicy({ id, core, plan, progress, rememberFileRevision }) {
    const url = `bots/${id}/tools`;
    const writeFile = core.coreSource === "file";
    let revision = core.boundRevision;
    let delegationRevision = plan.delegation?.revision;
    let savingDelegation = false;

    const advanceRevision = (next, replaced = revision) => {
        if (
            typeof replaced === "string" &&
            typeof next === "string" &&
            delegationRevision === replaced
        ) {
            core.advanceDelegationRevision(replaced, next);
            delegationRevision = next;
        }

        revision = next ?? revision;
        rememberFileRevision(next, replaced);
    };

    try {
        if (plan.body) {
            const nextView = await api(url, writeFile ? { ...plan.body, revision } : plan.body);

            progress.done(DEFAULTS);
            core.syncAfterCoreSave(
                nextView,
                core.modelDirty ? { ...core.modelDraft } : null,
                core.skillsDirty ? core.skillsState.draft?.mode : null,
                core.foldersDirty,
            );
            core.setConflict(null);
            advanceRevision(nextView.savedFileRevision);
        }

        if (plan.delegation) {
            savingDelegation = true;
            const nextView = await api(url, { ...plan.delegation, revision: delegationRevision });

            progress.done(DELEGATION);
            core.markDelegationSaved(nextView);
            core.setConflict(null);
            rememberFileRevision(nextView.savedFileRevision, delegationRevision);
        }

        return null;
    } catch (error) {
        const reviewed = reviewWriteError(core, error, plan);

        return savingDelegation && !reviewed.inConflict
            ? { ...reviewed, label: DELEGATION, field: BOT_SAVE_FIELDS.delegation }
            : reviewed;
    }
}

export async function saveBotFollowUps(tasks, progress, setConflict) {
    const settled = await Promise.allSettled(tasks.map(async (task) => task.run()));
    const errors = [];

    settled.forEach((result, index) => {
        const task = tasks[index];

        if (result.status === "fulfilled") {
            progress.done(task.label);
            task.onSaved();
        } else {
            const error = result.reason;
            const reason = error?.message ?? String(error);
            const inConflict = isStaleRevisionConflict(error);

            if (inConflict) {
                setConflict({ kind: "stale", message: reason });
            }

            errors.push({
                label: task.label,
                reason,
                field: task.fieldForError(error),
                inConflict,
            });
        }
    });

    return errors;
}
