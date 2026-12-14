import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Face } from "../faces/face.js";
import { STATES } from "../faces/params.js";
import { html, Icon } from "../shell/ui.js";

const GESTURES = ["Boop", "Dizzy", "Yawn", "Doze", "Fidget"];
const OM_GESTURES = ["Charge 1", "Charge 2", "Charge 3", "Burst"];
const CHARGE_PREVIEW_MS = 2000;
const forceStill = new URLSearchParams(location.search).get("motion") === "reduced";

/** Isometric grid floor SVG behind the turntable avatar. */
function TurntableFloor() {
    return html`<svg
        class="look-floor"
        viewBox="0 0 280 120"
        aria-hidden="true"
        preserveAspectRatio="xMidYMid meet"
    >
        <defs>
            <radialGradient id="look-floor-fade" cx="50%" cy="54%" r="50%">
                <stop offset="0%" stop-color="white" stop-opacity="1" />
                <stop offset="68%" stop-color="white" stop-opacity="0.55" />
                <stop offset="100%" stop-color="white" stop-opacity="0" />
            </radialGradient>
            <mask id="look-floor-mask">
                <rect width="280" height="120" fill="url(#look-floor-fade)" />
            </mask>
        </defs>
        <g class="look-floor-lines" mask="url(#look-floor-mask)">
            <path d="M140 16 L248 70 L140 124 L32 70 Z" />
            <path d="M104 34 L212 88 M68 52 L176 106 M176 34 L68 88 M212 52 L104 106" />
            <path d="M122 25 L230 79 M86 43 L194 97 M158 25 L50 79 M194 43 L86 97" />
        </g>
    </svg>`;
}

function useTurntable(faceControls, isRobot) {
    const dragRef = useRef(null);
    const angleRef = useRef({ yaw: 0, pitch: 0 });
    const [dragging, setDragging] = useState(false);

    const resetAngle = () => {
        angleRef.current = { yaw: 0, pitch: 0 };
        faceControls.current?.setAngle?.(0, 0, false, true);
    };

    const stepYaw = (delta) => {
        angleRef.current.yaw += delta;
        faceControls.current?.setAngle?.(angleRef.current.yaw, angleRef.current.pitch, false);
    };

    const onStageDown = (event) => {
        if (!isRobot || event.target.closest("button")) {
            return;
        }

        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            startYaw: angleRef.current.yaw,
            startPitch: angleRef.current.pitch,
            moved: false,
        };
        event.currentTarget.setPointerCapture?.(event.pointerId);
    };

    const onStageMove = (event) => {
        const drag = dragRef.current;

        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }

        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;

        if (!drag.moved && Math.hypot(dx, dy) > 4) {
            drag.moved = true;
            setDragging(true);
        }

        if (!drag.moved) {
            return;
        }

        const yaw = drag.startYaw + dx * 0.014;
        const pitch = Math.max(-0.45, Math.min(0.45, drag.startPitch - dy * 0.008));

        angleRef.current = { yaw, pitch };
        faceControls.current?.setAngle?.(yaw, pitch, true);
    };

    const endStageDrag = (event) => {
        const drag = dragRef.current;

        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }

        if (drag.moved) {
            faceControls.current?.setAngle?.(angleRef.current.yaw, angleRef.current.pitch, false);
        }

        dragRef.current = null;
        setDragging(false);
    };

    return { dragging, onStageDown, onStageMove, endStageDrag, stepYaw, resetAngle };
}

function RotateButtons({ stepYaw, resetAngle }) {
    return html`<div class="look-rotate-bar">
        <button
            type="button"
            class="icon-button look-rotate-btn"
            aria-label="Rotate left"
            title="Rotate left"
            onClick=${() => stepYaw(-Math.PI / 4)}
        >
            <${Icon} name="rotate-left" size=${15} />
        </button>
        <button
            type="button"
            class="button small look-angle-reset"
            onClick=${resetAngle}
        >
            Reset angle
        </button>
        <button
            type="button"
            class="icon-button look-rotate-btn"
            aria-label="Rotate right"
            title="Rotate right"
            onClick=${() => stepYaw(Math.PI / 4)}
        >
            <${Icon} name="rotate-right" size=${15} />
        </button>
    </div>`;
}

function previewMotion() {
    const { motion, specialMotion } = document.documentElement.dataset;

    if (forceStill || motion === "reduced") {
        return "still";
    }

    return specialMotion === "off" ? "basic" : "full";
}

function usePreviewMotion() {
    const [motion, setMotion] = useState(previewMotion);

    useEffect(() => {
        const observer = new MutationObserver(() => setMotion(previewMotion()));

        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-motion", "data-special-motion"],
        });
        setMotion(previewMotion());

        return () => observer.disconnect();
    }, []);

    return motion;
}

function usePreviewGestures({ faceControls, animated, om, setState }) {
    const motion = usePreviewMotion();
    const timer = useRef(undefined);
    const canBoop = animated && motion !== "still";
    const canSpecial = animated && motion === "full";
    const clearCharge = useCallback(() => {
        if (timer.current !== undefined) {
            clearTimeout(timer.current);
            timer.current = undefined;
            faceControls.current?.setCharge(0);
        }
    }, [faceControls]);

    useEffect(() => () => clearTimeout(timer.current), []);
    useEffect(() => {
        if (!canSpecial || !om) {
            clearCharge();
        }
    }, [canSpecial, om, clearCharge]);

    function play(gesture, charge = 0) {
        const controls = faceControls.current;
        const currentMotion = previewMotion();

        if (!controls || !animated || currentMotion === "still") {
            return;
        }

        if (gesture === "Boop") {
            controls.boop(0.9);
        } else if (currentMotion !== "full") {
            return;
        } else if (gesture === "Dizzy") {
            controls.dizzy();
        } else {
            clearCharge();

            if (om && charge > 0) {
                controls.setCharge(charge);
                setState("working");
                timer.current = setTimeout(clearCharge, CHARGE_PREVIEW_MS);
            } else if (om && gesture === "Burst") {
                controls.burst();
                setState("done");
            } else {
                controls.quirk(gesture.toLowerCase());
                setState("idle");
            }
        }
    }

    return { canBoop, canSpecial, clearCharge, play };
}

function GestureButtons({ labels, group, disabled, onPlay }) {
    return html`<div class="look-preview-actions" role="group" aria-label=${group}>
        ${labels.map(
            (label, index) => html`
                <button
                    key=${label}
                    type="button"
                    class="button small"
                    disabled=${disabled(label)}
                    onClick=${() => onPlay(label, index)}
                >
                    ${label}
                </button>
            `,
        )}
    </div>`;
}

function PosePreview({ faceControls, animated, om, state, setState }) {
    const [open, setOpen] = useState(false);
    const { canBoop, canSpecial, clearCharge, play } = usePreviewGestures({
        faceControls,
        animated,
        om,
        setState,
    });

    const pickState = (event) => {
        clearCharge();
        setState(event.currentTarget.value);
    };

    return html`<div class="look-section">
        <div class="chip-set-cat-head">
            <button
                class="chip-set-cat-toggle"
                type="button"
                aria-expanded=${String(open)}
                onClick=${() => setOpen(!open)}
            >
                <${Icon} name="chevron" size=${14} />
                Preview poses and gestures
            </button>
        </div>
        ${
            open &&
            html`
            <label class="field">
                <span class="label">Pose</span>
                <select value=${state} onChange=${pickState}>
                    ${STATES.map(
                        (pose) => html`
                        <option value=${pose}>${pose[0].toUpperCase() + pose.slice(1)}</option>
                    `,
                    )}
                </select>
            </label>
            <${GestureButtons}
                labels=${GESTURES}
                group="Gestures"
                disabled=${(label) => !(label === "Boop" ? canBoop : canSpecial)}
                onPlay=${(label) => play(label)}
            />
            ${
                om &&
                html`
                <${GestureButtons}
                    labels=${OM_GESTURES}
                    group="Om gestures"
                    disabled=${() => !canSpecial}
                    onPlay=${(label, index) => play(label, label === "Burst" ? 0 : index + 1)}
                />
            `
            }
        `
        }
    </div>`;
}

/** A keyed, transient preview: changing style or closing the editor discards it. */
export function LookStage({ face, resolved }) {
    const [state, setState] = useState("idle");
    const faceControls = useRef(undefined);
    const isRobot = resolved.kind === "robot";
    const { dragging, onStageDown, onStageMove, endStageDrag, stepYaw, resetAngle } = useTurntable(
        faceControls,
        isRobot,
    );
    const stageClass = `look-stage${isRobot ? " turntable" : ""}${dragging ? " dragging" : ""}`;

    return html`
        <div
            class=${stageClass}
            onPointerDown=${onStageDown}
            onPointerMove=${onStageMove}
            onPointerUp=${endStageDrag}
            onPointerCancel=${endStageDrag}
        >
            <${TurntableFloor} />
            <div class="look-shadow" aria-hidden="true"></div>
            <div class="look-stage-face">
                <${Face} ...${face} state=${state} controlsRef=${faceControls} />
            </div>
            ${isRobot && html`<${RotateButtons} stepYaw=${stepYaw} resetAngle=${resetAngle} />`}
        </div>
        ${
            isRobot &&
            html`
            <${PosePreview}
                faceControls=${faceControls}
                animated=${resolved.animated}
                om=${resolved.accessory === "om"}
                state=${state}
                setState=${setState}
            />
        `
        }
    `;
}
