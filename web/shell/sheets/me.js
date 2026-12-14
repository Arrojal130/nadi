// you: your name and your appearance. Both show at once wherever you are, to everyone here.
import { useContext, useState } from "preact/hooks";
import { Avatar } from "../../bots/avatar.js";
import {
    appearanceSummary,
    latestSelfFace,
    LookOverlay,
    openLookPanel,
} from "../../appearance/look-panel.js";
import { api, attempt, closeSheet, notify, signOut, store } from "../../sessions/stream/store.js";
import { composing, html, Icon, Sheet, SheetEmbed } from "../ui.js";

export function MeSheet() {
    const { me } = store.state;
    const face = latestSelfFace(store.state);
    const [name, setName] = useState(me?.name ?? "");
    const [picks, setPicks] = useState({
        color: face.color ?? "",
        skin: face.skin ?? "",
        eyes: face.eyes ?? "",
        shape: face.shape ?? "",
    });
    const [avatar, setAvatar] = useState(face.avatar ? { ...face.avatar } : undefined);
    const [avatarEdited, setAvatarEdited] = useState(false);
    const [lookOpen, setLookOpen] = useState(false);
    const [saved, setSaved] = useState({ name, picks, avatar });
    // A page of Settings: nothing to cancel, and saving keeps the page.
    const embedded = useContext(SheetEmbed) !== null;
    const faceChanged = JSON.stringify(picks) !== JSON.stringify(saved.picks) || avatarEdited;
    const changed = name.trim() !== saved.name.trim() || faceChanged;
    const shown = {
        color: picks.color || undefined,
        skin: picks.skin || undefined,
        eyes: picks.eyes || undefined,
        shape: picks.shape || undefined,
        avatar: avatar ?? undefined,
    };

    const openAppearance = () => {
        if (!changed) {
            openLookPanel({ kind: "me" });
        } else {
            setLookOpen(true);
        }
    };

    const applyLookDraft = (draft) => {
        setPicks({
            color: draft.color,
            skin: draft.skin,
            eyes: draft.eyes,
            shape: draft.shape,
        });

        if (draft.avatarEdited) {
            setAvatar(draft.avatar);
            setAvatarEdited(true);
        }
    };

    const save = () =>
        attempt(async () => {
            const payload = { name };

            if (faceChanged) {
                payload.face = {
                    ...picks,
                    ...(avatarEdited ? { avatar } : {}),
                };
            }

            await api("me", payload);
            const hello = await api("me");
            const nextAvatar = hello.user?.face?.avatar ? { ...hello.user.face.avatar } : undefined;

            store.set({ me: hello.user, users: hello.users });

            if (embedded) {
                setAvatar(nextAvatar);
                setAvatarEdited(false);
                setSaved({ name, picks, avatar: nextAvatar });
                notify("info", "Saved.");
            } else {
                closeSheet();
            }
        });

    return html`<${Sheet} title="You" onClose=${closeSheet} className="bot-sheet me-sheet">
        <div class="bot-preview">
            <button
                type="button"
                class="bot-face-trigger"
                aria-label="Change your appearance"
                title="Change appearance"
                onClick=${openAppearance}
            >
                <${Avatar} person=${{ id: me?.id ?? "", name: name || "You", face: shown }} size=${88} />
            </button>
            <div class="bot-appearance-meta">
                <div class="label">Appearance</div>
                <div class="bot-appearance-summary">
                    ${appearanceSummary({
                        id: me?.id ?? "",
                        color: picks.color || undefined,
                        avatar: avatar ?? undefined,
                    })}
                </div>
                <button type="button" class="button small" onClick=${openAppearance}>
                    Appearance
                </button>
            </div>
        </div>
        <div class="field">
            <div class="label">Your name, shown on your messages to others</div>
            <input
                autofocus
                aria-label="Your name"
                value=${name}
                maxlength="40"
                onInput=${(event) => setName(event.currentTarget.value)}
                onKeyDown=${(event) => event.key === "Enter" && !composing(event) && save()}
            />
        </div>
        <div class="sheet-actions">
            ${!embedded && html`<button class="button" onClick=${closeSheet}>Cancel</button>`}
            <button
                class="button primary"
                disabled=${name.trim() === "" || (embedded && !changed)}
                onClick=${save}
            >
                Save
            </button>
        </div>
        <button class="button ghost wide sheet-footer signout" onClick=${signOut}>
            <${Icon} name="logout" size=${16} /> Sign out
        </button>
        ${
            lookOpen &&
            html`<${LookOverlay}
                title="Your appearance"
                id=${me?.id ?? ""}
                label=${name || "You"}
                isPerson=${true}
                initial=${{ ...picks, avatar, avatarEdited }}
                onApply=${applyLookDraft}
                onClose=${() => setLookOpen(false)}
            />`
        }
    <//>`;
}
