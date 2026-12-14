// A bot's or person's face as a Preact component: dispatches by resolved style between the lazily-loaded isometric
// robot renderer (robot/renderer.js) and today's SDF WebGL renderer (renderer.js), falling back to SVG when SDF WebGL2
// is unavailable or when the robot module fails to load. Each face owns its wrapper (`.nadi-face`) for status rings,
// `<24 px` status dots, and Om's aura.

import { h } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { traitsOf } from "./params.js";
import { attach as attachSdf, backingSize } from "./renderer.js";
import { resolveAvatar } from "./robot/catalog.js";
import { faceSvg } from "./svg.js";

let uids = 0;
let robotModulePromise;

/** Lazily imports the robot renderer once; retries on a later mount if a previous import failed. */
function loadRobotRenderer() {
    if (robotModulePromise === undefined) {
        robotModulePromise = import("./robot/renderer.js").catch((failure) => {
            robotModulePromise = undefined;

            throw failure;
        });
    }

    return robotModulePromise;
}

/** Debug switch for AV-1: `?face=noid`, `localStorage["nadi.debugFace"] = "noid"`, or `globalThis.__nadiFaceStyle`. */
export function debugFaceStyle() {
    if (typeof globalThis !== "undefined" && globalThis.__nadiFaceStyle === "noid") {
        return "noid";
    }

    try {
        if (typeof location !== "undefined") {
            const param = new URLSearchParams(location.search).get("face");

            if (param === "noid") {
                return "noid";
            }
        }

        if (
            typeof localStorage !== "undefined" &&
            localStorage.getItem("nadi.debugFace") === "noid"
        ) {
            return "noid";
        }
    } catch {
        // Storage unavailable.
    }

    return undefined;
}

/** Bundles the face-relevant fields of a bot or person profile so call sites spread one object. */
export function faceOf(profile) {
    if (!profile || typeof profile !== "object") {
        return {};
    }

    return {
        id: profile.id,
        color: profile.color,
        skin: profile.skin,
        eyes: profile.eyes,
        shape: profile.shape,
        avatar: profile.avatar,
        main: profile.main === true,
    };
}

/** By-value cache key for a profile's face fields (including stored avatar and main flag). */
export function faceKey(profile) {
    if (!profile || typeof profile !== "object") {
        return "";
    }

    return `${profile.id ?? ""}|${profile.color ?? ""}|${profile.skin ?? ""}|${profile.eyes ?? ""}|${profile.shape ?? ""}|${profile.main === true ? 1 : 0}|${avatarKey(profile.avatar)}`;
}

function avatarKey(avatar) {
    if (!avatar || typeof avatar !== "object") {
        return "";
    }

    return `${avatar.style ?? ""}/${avatar.shell ?? ""}/${avatar.accessory ?? ""}/${avatar.animated ?? ""}/${avatar.eyes ?? ""}`;
}

/**
 * `id` seeds the face, `color` its color (else derived from `id`), `skin`/`eyes`/`shape` are SDF overrides,
 * `avatar` is the future stored avatar config (read tolerantly), `main` marks Om (defaulting to terminal + om),
 * `state` is one of STATES, `size` is the canvas CSS size, `displaySize` is the displayed box size (used for `<24 px`
 * dot/aura cutoffs when a caller scales the canvas, as `Avatar` does), and `label` is the accessible name.
 */
export function Face({
    id,
    color,
    skin,
    eyes,
    shape,
    avatar,
    main = false,
    state = "idle",
    size = 32,
    displaySize,
    label,
    turnYaw,
    turnPitch,
    controlsRef,
    class: className = "",
}) {
    const wrap = useRef(null);
    const canvas = useRef(null);
    const controls = useRef(undefined);
    const [sdfFallback, setSdfFallback] = useState(false);
    const [robotImportFailed, setRobotImportFailed] = useState(false);
    const uid = useMemo(() => `f${(uids += 1).toString(36)}`, []);

    const effectiveAvatar =
        avatar === undefined && debugFaceStyle() === "noid" ? { style: "noid" } : avatar;
    const resolved = resolveAvatar({ id, color, avatar: effectiveAvatar, main });
    const kind = resolved.kind;
    const shownSize = displaySize ?? size;
    const pixels = backingSize(size);
    const showSvg = (kind === "noid" && sdfFallback) || (kind === "robot" && robotImportFailed);

    const options = {
        id,
        color: resolved.color,
        skin,
        eyes,
        shape,
        avatar: effectiveAvatar,
        animated: resolved.animated,
        main,
        state,
        size,
        displaySize: shownSize,
        turnYaw,
        turnPitch,
    };
    const optionsRef = useRef(options);

    optionsRef.current = options;

    useEffect(() => {
        if (showSvg || canvas.current === null) {
            return undefined;
        }

        let cancelled = false;

        if (kind === "noid") {
            const attached = attachSdf(canvas.current, optionsRef.current, () =>
                setSdfFallback(true),
            );

            if (attached === undefined) {
                setSdfFallback(true);

                return undefined;
            }

            controls.current = attached;

            if (controlsRef) {
                controlsRef.current = attached;
            }

            return () => {
                cancelled = true;
                controls.current?.detach();
                controls.current = undefined;

                if (controlsRef) {
                    controlsRef.current = undefined;
                }
            };
        }

        // Robot path: lazily import and ignore resolution if switched or unmounted in flight.
        loadRobotRenderer()
            .then((mod) => {
                if (cancelled || canvas.current === null) {
                    return;
                }

                const attached = mod.attach(canvas.current, {
                    ...optionsRef.current,
                    wrap: wrap.current,
                });

                controls.current = attached;

                if (controlsRef) {
                    controlsRef.current = attached;
                }
            })
            .catch((failure) => {
                if (!cancelled) {
                    console.error("[faces] robot module failed to load:", failure);
                    setRobotImportFailed(true);
                }
            });

        return () => {
            cancelled = true;
            controls.current?.detach();
            controls.current = undefined;

            if (controlsRef) {
                controlsRef.current = undefined;
            }
        };
    }, [kind, showSvg]);

    const avatarPrefs = avatarKey(effectiveAvatar);

    // A new size clears the canvas: it is drawn again then too.
    useEffect(() => {
        controls.current?.update({ ...optionsRef.current, wrap: wrap.current });
    }, [
        id,
        color,
        skin,
        eyes,
        shape,
        avatarPrefs,
        main,
        state,
        size,
        shownSize,
        pixels,
        turnYaw,
        turnPitch,
    ]);

    const wrapStyle = `width:${shownSize}px;height:${shownSize}px`;
    const innerStyle = `width:${size}px;height:${size}px`;
    const sizeTier = shownSize < 24 ? "tiny" : shownSize >= 56 ? "large" : "normal";
    const wrapClass =
        `nadi-face ${kind === "robot" && !showSvg ? "nadi-face-robot" : "nadi-face-sdf"} ${className}`.trim();

    const common = {
        ref: wrap,
        class: wrapClass,
        style: wrapStyle,
        role: "img",
        "aria-label": label ?? "bot",
        "data-state": state,
        "data-avatar-kind": showSvg ? "svg" : kind,
        "data-robot-style": kind === "robot" ? resolved.style : undefined,
        "data-om": kind === "robot" && resolved.accessory === "om" ? "true" : undefined,
        "data-animated": resolved.animated ? "true" : "false",
        "data-size-tier": sizeTier,
        onPointerEnter: () => controls.current?.boop(0.35),
        onClick: () => controls.current?.boop(0.9),
    };

    if (showSvg) {
        const markup = faceSvg(
            traitsOf(id ?? "", { color: resolved.color, skin, eyes, shape }),
            state,
            uid,
        );

        return h(
            "span",
            common,
            h("span", {
                class: "nadi-face-vector",
                style: innerStyle,
                dangerouslySetInnerHTML: { __html: markup },
            }),
        );
    }

    return h(
        "span",
        common,
        h("canvas", {
            key: kind,
            ref: canvas,
            class: "nadi-face-canvas",
            width: pixels,
            height: pixels,
            style: innerStyle,
        }),
    );
}
