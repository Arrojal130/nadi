// Shared robot avatar catalog and tolerant read normalization.
// Pure data and deterministic derivation (no DOM, no WebGL), so the browser, server (AV-2), and tests share one contract.

import { DEFAULT_COLORS, hashOf, parseHex, randomFrom } from "../params.js";

/** Supported isometric robot styles (hero is intentionally excluded for now). */
export const ROBOT_STYLES = ["classic", "terminal", "buddy"];

/** Every supported avatar style, including today's SDF Nadi face. */
export const AVATAR_STYLES = ["noid", ...ROBOT_STYLES];

/** Supported shell finishes for robot avatars. */
export const ROBOT_SHELLS = ["color", "white"];

/** Eye shapes drawn by the Classic robot. Other styles retain the pick without drawing it. */
export const ROBOT_EYES = ["bars", "wide", "dots"];

export function pickRobotEyes(value) {
    return ROBOT_EYES.find((eyes) => eyes === value);
}

/** Pickable robot accessories (om is main-bot only; cape is excluded for now). */
export const PICKABLE_ACCESSORIES = [
    "none",
    "crown",
    "headset",
    "cap",
    "glasses",
    "wizard",
    "beanie",
    "antenna",
];

/** All robot accessories the renderer understands. */
export const ROBOT_ACCESSORIES = [...PICKABLE_ACCESSORIES, "om"];

/** Signature accessories reserved for their own bot (never derived or offered to others). */
export const EXCLUSIVE_ACCESSORIES = new Set(["om"]);

const SUBTLE_ACCESSORIES = ["glasses", "headset", "antenna"];
const HEADWEAR_ACCESSORIES = ["beanie", "cap", "wizard"];

/** Normalized `#rrggbb` hex color: uses `color` when valid, else derives a steady color from `id`. */
export function resolveColor(color, id = "") {
    const parsed = parseHex(color);

    if (parsed !== undefined) {
        return `#${parsed
            .map((channel) =>
                Math.round(channel * 255)
                    .toString(16)
                    .padStart(2, "0"),
            )
            .join("")}`;
    }

    return DEFAULT_COLORS[hashOf(String(id ?? "")) % DEFAULT_COLORS.length];
}

/**
 * Deterministically derives a robot's style, shell, and accessory from its id.
 * Distribution (settled in av1-debate.md):
 * - Styles: 48% classic, 40% buddy, 12% terminal (keeps Om's terminal silhouette distinctive).
 * - Shells: 78% color, 22% white.
 * - Accessories: 60% none, 30% subtle (glasses/headset/antenna), 10% headwear (beanie/cap/wizard).
 * Never derives `om`, `crown`, `hero`, or `cape`.
 */
export function deriveRobot(id = "") {
    const random = randomFrom(hashOf(`robot:${String(id ?? "")}`));
    const styleRoll = random();
    const style = styleRoll < 0.48 ? "classic" : styleRoll < 0.88 ? "buddy" : "terminal";
    const shell = random() < 0.78 ? "color" : "white";
    const accRoll = random();
    let accessory = "none";

    if (accRoll >= 0.6 && accRoll < 0.9) {
        accessory = SUBTLE_ACCESSORIES[Math.floor(random() * SUBTLE_ACCESSORIES.length)];
    } else if (accRoll >= 0.9) {
        accessory = HEADWEAR_ACCESSORIES[Math.floor(random() * HEADWEAR_ACCESSORIES.length)];
    }

    return { style, shell, accessory, animated: true };
}

function resolveAccessory(value, isMain, fallback = "none") {
    if (value === "om") {
        return isMain ? "om" : "none";
    }

    return PICKABLE_ACCESSORIES.includes(value) ? value : fallback;
}

/**
 * Resolves a profile's avatar configuration tolerantly without mutating stored data.
 * - Missing/unknown `color` falls back to a steady id-derived hex color.
 * - `avatar.style === "noid"` selects the SDF Nadi face.
 * - Valid robot styles resolve with unknown parts falling back to safe defaults; stale non-main `om` is suppressed.
 * - Missing or unknown `avatar` defaults to `terminal + om` for `main === true`, else `deriveRobot(id)`.
 */
export function resolveAvatar({ id = "", color, avatar, main = false } = {}) {
    const resolvedColor = resolveColor(color, id);
    const isMain = main === true;

    if (avatar !== null && typeof avatar === "object") {
        const animated = typeof avatar.animated === "boolean" ? avatar.animated : true;

        if (avatar.style === "noid") {
            return { kind: "noid", style: "noid", color: resolvedColor, animated };
        }

        if (ROBOT_STYLES.includes(avatar.style)) {
            const shell = ROBOT_SHELLS.includes(avatar.shell) ? avatar.shell : "color";

            return {
                kind: "robot",
                style: avatar.style,
                shell,
                accessory: resolveAccessory(avatar.accessory, isMain),
                eyes: pickRobotEyes(avatar.eyes) ?? "bars",
                animated,
                color: resolvedColor,
            };
        }
    }

    if (isMain) {
        return {
            kind: "robot",
            style: "terminal",
            shell: "color",
            accessory: "om",
            eyes: "bars",
            animated: true,
            color: resolvedColor,
        };
    }

    const derived = deriveRobot(id);

    return {
        kind: "robot",
        style: derived.style,
        shell: derived.shell,
        accessory: derived.accessory,
        eyes: "bars",
        animated: derived.animated,
        color: resolvedColor,
    };
}

/**
 * Builds a complete, validator-ready stored avatar payload from a resolved avatar and a partial edit.
 * Never returns a partial object: toggling a single field (such as `animated: false` on Om) preserves
 * `style`, `shell`, `accessory` and a saved Classic eyes pick.
 */
export function buildAvatarPayload(profile, patch = {}) {
    const base = resolveAvatar(profile);
    const isMain = profile?.main === true;
    const nextStyle = AVATAR_STYLES.includes(patch.style) ? patch.style : base.style;
    const nextAnimated = typeof patch.animated === "boolean" ? patch.animated : base.animated;
    const eyes = pickRobotEyes(patch.eyes) ?? pickRobotEyes(profile?.avatar?.eyes);
    // Keep eyes dormant even if the avatar is switched to Nadi face for a while.
    const traits = { animated: nextAnimated, ...(eyes === undefined ? {} : { eyes }) };

    if (nextStyle === "noid") {
        return { style: "noid", ...traits };
    }

    const fallback =
        base.kind === "robot"
            ? base
            : isMain
              ? { shell: "color", accessory: "om" }
              : deriveRobot(profile?.id);
    const nextShell = ROBOT_SHELLS.includes(patch.shell) ? patch.shell : fallback.shell;

    return {
        style: nextStyle,
        shell: nextShell,
        accessory: resolveAccessory(patch.accessory, isMain, fallback.accessory),
        ...traits,
    };
}
