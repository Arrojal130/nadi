// Thinking Effort Pill & Ultra-Slim 22px Halftone Starfield Lens (`h2-xs-22` + `c3-spectrum` + `m3-rings` + VFX).
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { html, Icon } from "../shell/ui.js";

const DISPLAY_LABELS = {
    off: "Off",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
};

const SPECTRUM_TOKENS = {
    off: { tone: "off", primaryVar: "--muted", secondaryVar: "--o-cyan", intensity: 0 },
    minimal: { tone: "minimal", primaryVar: "--o-cyan", secondaryVar: "--accent", intensity: 0.2 },
    low: { tone: "low", primaryVar: "--o-cyan", secondaryVar: "--accent", intensity: 0.3 },
    medium: { tone: "medium", primaryVar: "--accent", secondaryVar: "--o-cyan", intensity: 0.55 },
    high: { tone: "high", primaryVar: "--o-orange", secondaryVar: "--spark", intensity: 0.78 },
    xhigh: {
        tone: "xhigh",
        primaryVar: "--o-magenta",
        secondaryVar: "--o-orange",
        intensity: 0.92,
    },
    max: { tone: "max", primaryVar: "--o-red", secondaryVar: "--spark", intensity: 1 },
};

const FALLBACK_SPECTRUM = [
    SPECTRUM_TOKENS.off,
    SPECTRUM_TOKENS.low,
    SPECTRUM_TOKENS.medium,
    SPECTRUM_TOKENS.high,
    SPECTRUM_TOKENS.xhigh,
    SPECTRUM_TOKENS.max,
];

const VAR_FALLBACKS = {
    "--muted": "#9592a2",
    "--o-cyan": "#6fb3b0",
    "--accent": "#a48bf6",
    "--o-orange": "#eb9a6e",
    "--o-magenta": "#c895e8",
    "--spark": "#b48ead",
    "--o-red": "#ec7a8a",
};

const DRAG_THRESHOLD_PX = 4;

/** Short compact label used on stop markers. */
export function thinkingShortLabel(level) {
    if (level === "minimal") {
        return "min";
    }

    if (level === "medium") {
        return "med";
    }

    return level;
}

/** Readable display label shown inside the Effort Pill and summaries. */
export function thinkingDisplayLabel(level) {
    if (level === null || level === undefined) {
        return "Default";
    }

    if (Object.hasOwn(DISPLAY_LABELS, level)) {
        return DISPLAY_LABELS[level];
    }

    return level.length > 0 ? level[0].toUpperCase() + level.slice(1) : "Default";
}

/** Dynamic Effort Temperature (`c3-spectrum`): maps each effort level to active Nadi theme CSS variables. */
export function effortColorTokens(level, index = -1, total = 1) {
    if (level === null || level === undefined) {
        return { tone: "default", primaryVar: "--muted", secondaryVar: "--accent", intensity: 0 };
    }

    if (Object.hasOwn(SPECTRUM_TOKENS, level)) {
        return SPECTRUM_TOKENS[level];
    }

    const ratio = total > 1 && index >= 0 ? Math.max(0, Math.min(1, index / (total - 1))) : 0.5;
    const slot = Math.min(
        FALLBACK_SPECTRUM.length - 1,
        Math.round(ratio * (FALLBACK_SPECTRUM.length - 1)),
    );

    return { ...FALLBACK_SPECTRUM[slot], intensity: ratio };
}

/** Center percentage of stop `index` within a `count`-stop track. */
export function effortPercent(index, count) {
    if (count <= 0 || index < 0) {
        return 0;
    }

    return ((index + 0.5) / count) * 100;
}

/** Map a normalized `[0, 1]` horizontal pointer ratio to a stop index. */
export function effortIndexFromRatio(ratio, count) {
    if (count <= 0) {
        return -1;
    }

    const clamped = Math.max(0, Math.min(0.9999, ratio));

    return Math.floor(clamped * count);
}

/** Next stop index for WAI-ARIA radiogroup keyboard navigation. */
export function nextEffortIndex(levels, activeIndex, key) {
    if (!Array.isArray(levels) || levels.length === 0) {
        return -1;
    }

    if (key === "ArrowRight" || key === "ArrowDown") {
        return activeIndex >= 0 ? (activeIndex + 1) % levels.length : 0;
    }

    if (key === "ArrowLeft" || key === "ArrowUp") {
        return activeIndex >= 0
            ? (activeIndex - 1 + levels.length) % levels.length
            : levels.length - 1;
    }

    if (key === "Home") {
        return 0;
    }

    if (key === "End") {
        return levels.length - 1;
    }

    return -1;
}

/** Whether outside star VFX may animate: honors Nadi reduced-motion, special-animations, and OS preferences. */
export function shouldAnimateEffortVfx(doc = typeof document !== "undefined" ? document : null) {
    const dataset = doc?.documentElement?.dataset;

    if (dataset?.motion === "reduced" || dataset?.specialMotion === "off") {
        return false;
    }

    if (
        typeof matchMedia === "function" &&
        matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
        return false;
    }

    return true;
}

function readThemeVar(style, name) {
    const raw = style?.getPropertyValue(name)?.trim();

    return raw || VAR_FALLBACKS[name] || "#a48bf6";
}

function readEffortPalette(level, index, total) {
    const tokens = effortColorTokens(level, index, total);
    const style =
        typeof document !== "undefined" && typeof getComputedStyle === "function"
            ? getComputedStyle(document.documentElement)
            : null;

    return {
        ...tokens,
        primary: readThemeVar(style, tokens.primaryVar),
        secondary: readThemeVar(style, tokens.secondaryVar),
    };
}

function drawFourPointStar(ctx, x, y, radius, alpha, color) {
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.fillStyle = color;
    ctx.beginPath();
    const inner = radius * 0.28;

    for (let i = 0; i < 8; i++) {
        const angle = (i * Math.PI) / 4;
        const dist = i % 2 === 0 ? radius : inner;
        const px = x + Math.cos(angle) * dist;
        const py = y + Math.sin(angle) * dist;

        if (i === 0) {
            ctx.moveTo(px, py);
        } else {
            ctx.lineTo(px, py);
        }
    }

    ctx.closePath();
    ctx.fill();
    ctx.restore();
}

function spawnStarburst(particles, x, y, intensity, delta, palette) {
    const increase = delta > 0;
    const count = increase ? Math.round(4 + intensity * 18) : Math.round(4 + (1 - intensity) * 6);

    for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = increase
            ? 0.9 + Math.random() * (1.5 + intensity * 2.5)
            : 0.6 + Math.random() * 1.2;
        const dist = increase ? 6 + Math.random() * 8 : 22 + Math.random() * 30;

        particles.push({
            x: x + Math.cos(angle) * dist,
            y: y + Math.sin(angle) * dist,
            vx: (increase ? 1 : -0.8) * Math.cos(angle) * speed,
            vy: (increase ? 1 : -0.8) * Math.sin(angle) * speed - (increase ? 0.25 : 0),
            r: 1.9 + Math.random() * (1.9 + intensity * 3.4),
            life: 1,
            decay: 0.022 + Math.random() * 0.015,
            color: i % 3 === 0 ? palette.secondary : palette.primary,
        });
    }
}

export function ConstellationGlyph({ className = "" }) {
    return html`<svg
        class=${`bot-thinking-constellation ${className}`.trim()}
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
    >
        <path
            class="constellation-link"
            d="M3 11.5L7.6 5.2L13 8.8"
            stroke="currentColor"
            stroke-width="1.1"
            stroke-linecap="round"
            stroke-linejoin="round"
        />
        <circle class="constellation-star star-a" cx="3" cy="11.5" r="1.4" fill="currentColor" />
        <circle class="constellation-star star-b" cx="7.6" cy="5.2" r="1.7" fill="currentColor" />
        <circle class="constellation-star star-c" cx="13" cy="8.8" r="1.35" fill="currentColor" />
        <circle class="constellation-star star-d" cx="11.8" cy="3.2" r="0.85" fill="currentColor" />
    </svg>`;
}

/**
 * Ultra-Slim 22px Halftone Starfield Lens (`h2-xs-22`) with Dynamic Effort Temperature (`c3-spectrum`),
 * Hollow Rings -> Filled Glowing Orbs (`m3-rings`), pointer drag + keyboard radiogroup navigation,
 * and outside Starburst/Implosion + subtle idle orbiting stardust canvas VFX.
 */
export function ThinkingEffortTrack({
    levels,
    value,
    disabled = false,
    onChange,
    activeRef,
    compact = false,
    vfx = true,
}) {
    const arenaRef = useRef(null);
    const trackRef = useRef(null);
    const canvasRef = useRef(null);
    const drag = useEffortDrag({ trackRef, levels, value, disabled, onChange });
    const shown = drag.preview ?? value;
    const activeIndex = levels.indexOf(shown);
    const pct = effortPercent(activeIndex, levels.length);
    const tokens = effortColorTokens(activeIndex >= 0 ? shown : null, activeIndex, levels.length);
    const prevIndexRef = useRef(activeIndex);
    const stateRef = useRef({
        activeIndex,
        count: levels.length,
        value: activeIndex >= 0 ? shown : null,
        intensity: tokens.intensity,
        particles: [],
        palette: null,
        metrics: { width: 0, height: 0, trackLeft: 0, trackTop: 0, trackWidth: 0, trackHeight: 0 },
        measure: null,
        rafId: 0,
        startLoop: null,
    });

    stateRef.current.activeIndex = activeIndex;
    stateRef.current.count = levels.length;
    stateRef.current.value = activeIndex >= 0 ? shown : null;
    stateRef.current.intensity = tokens.intensity;

    // Manage starburst/implosion rAF loop; stops completely at rest and caches bounds via ResizeObserver.
    useEffect(() => {
        const state = stateRef.current;
        const canvas = canvasRef.current;
        const arena = arenaRef.current;

        if (!vfx || !canvas || !arena) {
            return;
        }

        let disposed = false;

        const clearCanvas = () => {
            const ctx = canvas.getContext("2d");

            if (ctx) {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, canvas.width, canvas.height);
            }
        };

        const stopLoop = () => {
            if (state.rafId) {
                cancelAnimationFrame(state.rafId);
                state.rafId = 0;
            }
        };

        const syncPalette = () => {
            state.palette = readEffortPalette(state.value, state.activeIndex, state.count);
        };

        const measure = () => {
            const track = trackRef.current;

            if (!arena.isConnected || !track) {
                return state.metrics;
            }

            const aRect = arena.getBoundingClientRect();
            const tRect = track.getBoundingClientRect();

            state.metrics = {
                width: Math.max(0, Math.floor(aRect.width)),
                height: Math.max(0, Math.floor(aRect.height)),
                trackLeft: tRect.left - aRect.left,
                trackTop: tRect.top - aRect.top,
                trackWidth: tRect.width,
                trackHeight: tRect.height,
            };

            return state.metrics;
        };

        const effortVfxFrame = () => {
            state.rafId = 0;

            if (
                disposed ||
                !canvas.isConnected ||
                !shouldAnimateEffortVfx() ||
                state.particles.length === 0
            ) {
                state.particles.length = 0;
                clearCanvas();

                return;
            }

            const { width, height } = state.metrics;

            if (width < 1 || height < 1) {
                state.particles.length = 0;
                clearCanvas();

                return;
            }

            const dpr = Math.min(2, window.devicePixelRatio || 1);

            if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
                canvas.width = width * dpr;
                canvas.height = height * dpr;
            }

            const ctx = canvas.getContext("2d");

            if (!ctx) {
                return;
            }

            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);

            // Starburst / Implosion particles (`vfx1-starburst`); stops cleanly once all particles fade out.
            for (let i = state.particles.length - 1; i >= 0; i--) {
                const particle = state.particles[i];

                particle.x += particle.vx;
                particle.y += particle.vy;
                particle.vx *= 0.95;
                particle.vy *= 0.95;
                particle.life -= particle.decay;

                if (particle.life <= 0) {
                    state.particles.splice(i, 1);
                    continue;
                }

                drawFourPointStar(
                    ctx,
                    particle.x,
                    particle.y,
                    particle.r * (0.5 + particle.life * 0.55),
                    particle.life,
                    particle.color,
                );
            }

            if (state.particles.length > 0) {
                state.rafId = requestAnimationFrame(effortVfxFrame);
            }
        };

        const startLoop = () => {
            if (disposed || !shouldAnimateEffortVfx()) {
                stopLoop();
                state.particles.length = 0;
                clearCanvas();

                return;
            }

            syncPalette();

            if (!state.rafId && state.particles.length > 0) {
                state.rafId = requestAnimationFrame(effortVfxFrame);
            }
        };

        state.measure = measure;
        state.startLoop = startLoop;
        measure();

        const resizeObserver =
            typeof ResizeObserver === "function" ? new ResizeObserver(() => measure()) : null;

        resizeObserver?.observe(arena);

        if (trackRef.current) {
            resizeObserver?.observe(trackRef.current);
        }

        const observer =
            typeof MutationObserver === "function"
                ? new MutationObserver(() => {
                      syncPalette();

                      if (!shouldAnimateEffortVfx()) {
                          stopLoop();
                          state.particles.length = 0;
                          clearCanvas();
                      }
                  })
                : null;

        observer?.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-motion", "data-special-motion", "data-colors", "data-mode"],
        });

        const media =
            typeof matchMedia === "function"
                ? matchMedia("(prefers-reduced-motion: reduce)")
                : null;

        const onMedia = () => {
            if (!shouldAnimateEffortVfx()) {
                stopLoop();
                state.particles.length = 0;
                clearCanvas();
            }
        };

        media?.addEventListener?.("change", onMedia);

        return () => {
            disposed = true;
            state.measure = null;
            state.startLoop = null;
            state.particles.length = 0;
            stopLoop();
            resizeObserver?.disconnect();
            observer?.disconnect();
            media?.removeEventListener?.("change", onMedia);
            clearCanvas();
        };
    }, [vfx]);

    // Trigger starburst (up) / implosion (down) whenever the selected effort level changes.
    useEffect(() => {
        const previous = prevIndexRef.current;

        prevIndexRef.current = activeIndex;
        const state = stateRef.current;

        state.palette = readEffortPalette(
            activeIndex >= 0 ? shown : null,
            activeIndex,
            levels.length,
        );

        if (!vfx || !shouldAnimateEffortVfx()) {
            return;
        }

        if (activeIndex >= 0 && previous !== activeIndex) {
            const metrics =
                state.metrics.width > 0 && state.metrics.trackWidth > 0
                    ? state.metrics
                    : state.measure?.();

            if (metrics && metrics.width > 0 && metrics.trackWidth > 0) {
                const x = metrics.trackLeft + (metrics.trackWidth * pct) / 100;
                const y = metrics.trackTop + metrics.trackHeight / 2;
                const delta = previous < 0 ? 1 : activeIndex - previous;

                spawnStarburst(state.particles, x, y, tokens.intensity, delta, state.palette);
            }
        }

        state.startLoop?.();
    }, [activeIndex, shown, levels.length, vfx]);

    const onKeyDown = (event) => {
        if (disabled || levels.length === 0) {
            return;
        }

        const nextIndex = nextEffortIndex(levels, activeIndex, event.key);

        if (nextIndex < 0) {
            return;
        }

        event.preventDefault();
        const nextLevel = levels[nextIndex];
        const group = event.currentTarget;

        onChange(nextLevel);
        requestAnimationFrame(() =>
            group.querySelector(`button[data-level="${CSS.escape(nextLevel)}"]`)?.focus(),
        );
    };

    return html`<div
        ref=${arenaRef}
        class=${`thinking-effort-arena ${compact ? "is-compact" : ""} ${activeIndex < 0 ? "is-default" : "is-active"} ${drag.preview !== null ? "is-dragging" : ""}`}
        data-effort=${tokens.tone}
        style=${`--stop-count: ${Math.max(1, levels.length)}; --pct: ${pct}%; --effort-primary: var(${tokens.primaryVar}); --effort-secondary: var(${tokens.secondaryVar});`}
    >
        ${vfx && html`<canvas ref=${canvasRef} class="thinking-effort-vfx" aria-hidden="true"></canvas>`}
        <div
            class="thinking-effort-shell"
            onPointerDown=${drag.onPointerDown}
            onPointerMove=${drag.onPointerMove}
            onPointerUp=${drag.onPointerUp}
            onPointerCancel=${drag.onPointerCancel}
            onLostPointerCapture=${drag.onLostPointerCapture}
        >
            <div ref=${trackRef} class="thinking-effort-track" aria-hidden="true">
                <span class="thinking-effort-fill"></span>
                ${
                    activeIndex >= 0 &&
                    html`<span class="thinking-effort-lens-rail">
                        <span class="thinking-effort-lens"></span>
                    </span>`
                }
            </div>
            <div
                class="thinking-effort-stops"
                role="radiogroup"
                aria-label="Thinking"
                onKeyDown=${onKeyDown}
            >
                ${levels.map((level, index) => {
                    const isSelected = shown === level;
                    const isPassed = activeIndex >= 0 && index <= activeIndex;
                    const isTabStop = activeIndex >= 0 ? isSelected : index === 0;

                    return html`<button
                        key=${level}
                        ref=${isTabStop ? activeRef : undefined}
                        type="button"
                        role="radio"
                        data-level=${level}
                        class=${`thinking-effort-stop ${isSelected ? "on" : ""} ${isPassed ? "passed" : ""}`}
                        aria-label=${level}
                        aria-checked=${isSelected ? "true" : "false"}
                        tabindex=${isTabStop ? 0 : -1}
                        disabled=${disabled}
                        onClick=${(event) => drag.pickStop(event, level)}
                    >
                        <span class="thinking-effort-stop-slot" aria-hidden="true">
                            <span class="thinking-effort-ring"></span>
                        </span>
                        <span class="thinking-effort-stop-label mono">
                            ${thinkingShortLabel(level)}
                        </span>
                    </button>`;
                })}
            </div>
        </div>
    </div>`;
}

function useEffortDrag({ trackRef, levels, value, disabled, onChange }) {
    const dragRef = useRef(null);
    const [preview, setPreview] = useState(null);

    const levelAt = (clientX) => {
        const rect = trackRef.current?.getBoundingClientRect();

        if (!rect || rect.width <= 0) {
            return null;
        }

        return (
            levels[effortIndexFromRatio((clientX - rect.left) / rect.width, levels.length)] ?? null
        );
    };

    const onPointerDown = (event) => {
        if (!disabled && event.button === 0 && event.isPrimary && levels.length > 0) {
            dragRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                moved: false,
            };
        }
    };

    const onPointerMove = (event) => {
        const drag = dragRef.current;

        if (disabled || drag?.pointerId !== event.pointerId) {
            return;
        }

        if (!drag.moved) {
            const dx = Math.abs(event.clientX - drag.startX);
            const dy = Math.abs(event.clientY - drag.startY);

            if (dy > dx && dy >= DRAG_THRESHOLD_PX) {
                drag.pointerId = null;

                return;
            }

            if (dx < DRAG_THRESHOLD_PX) {
                return;
            }

            drag.moved = true;
            event.currentTarget.setPointerCapture?.(event.pointerId);
        }

        setPreview(levelAt(event.clientX));
    };

    const finish = (event, commit) => {
        const drag = dragRef.current;

        if (drag?.pointerId !== event.pointerId) {
            return;
        }

        drag.pointerId = null;
        setPreview(null);

        if (commit && drag.moved && !disabled) {
            const level = levelAt(event.clientX);

            if (level !== null && level !== value) {
                onChange(level);
            }
        }
    };

    return {
        preview,
        onPointerDown,
        onPointerMove,
        onPointerUp: (event) => finish(event, true),
        onPointerCancel: (event) => finish(event, false),
        onLostPointerCapture: (event) => {
            // Touch can transfer implicit capture from a stop to the shell.
            if (event.target === event.currentTarget) {
                finish(event, false);
            }
        },
        pickStop: (event, level) => {
            // A click synthesized after dragging is not a second selection. Keyboard clicks still work.
            if (event.detail === 0 || !dragRef.current?.moved) {
                onChange(level);
            }
        },
    };
}

/**
 * Compact interactive mini-pill trigger showing `Thinking · <level>` plus constellation & effort rings.
 */
export function ThinkingEffortPill({
    value,
    levels,
    supported = true,
    disabled = false,
    open = false,
    onOpen,
    pillRef,
    compact = false,
    hasPopup = true,
}) {
    const activeIndex = value === null || value === undefined ? -1 : levels.indexOf(value);
    const hasLevels = levels.length > 1 || (levels.length === 1 && levels[0] !== "off");
    const toneClass = !supported
        ? "is-unsupported"
        : value === null || value === undefined
          ? "is-default"
          : "is-active";
    const tokens = effortColorTokens(activeIndex >= 0 ? value : null, activeIndex, levels.length);

    return html`<button
        type="button"
        ref=${pillRef}
        class=${`bot-thinking-pill ${toneClass} ${open ? "is-open" : ""} ${compact ? "is-compact" : ""} ${!hasLevels ? "is-empty" : ""}`}
        style=${`--effort-primary: var(${tokens.primaryVar}); --effort-secondary: var(${tokens.secondaryVar});`}
        data-part="thinking-pill"
        data-level=${value ?? "default"}
        data-effort=${tokens.tone}
        aria-label="Thinking"
        aria-haspopup=${hasPopup ? "dialog" : undefined}
        aria-expanded=${open ? "true" : "false"}
        aria-valuetext=${value ?? "Use default"}
        disabled=${disabled}
        onClick=${onOpen}
    >
        <span class="bot-thinking-pill-galaxy" aria-hidden="true"></span>
        <span class="bot-thinking-pill-main">
            <${ConstellationGlyph} />
            <span class="bot-thinking-pill-kicker">Thinking</span>
            <span class="bot-thinking-pill-sep" aria-hidden="true">·</span>
            <span class="bot-thinking-pill-value">${thinkingDisplayLabel(value)}</span>
            ${!supported && html`<span class="bot-thinking-pill-warn mono">Unsupported</span>`}
        </span>
        <span class="bot-thinking-pill-meta">
            ${
                hasLevels &&
                html`<span class="bot-thinking-pill-dots" aria-hidden="true">
                    ${levels.map(
                        (level, index) => html`<span
                            key=${level}
                            class=${`bot-thinking-pill-dot ${activeIndex >= 0 && index <= activeIndex ? "lit" : ""} ${activeIndex === index ? "current" : ""}`}
                        ></span>`,
                    )}
                </span>`
            }
            <${Icon} name="chevron" size=${14} class="bot-thinking-pill-caret" />
        </span>
    </button>`;
}

/**
 * Unified folded-by-default Thinking Effort control: compact mini-pill that unfolds inline
 * to the Ultra-Slim 22px Halftone Starfield Lens (plus optional `Use default` reset for bot settings).
 */
export function ThinkingEffort({
    levels = ["off"],
    value = null,
    supported = true,
    disabled = false,
    saving = false,
    allowDefault = false,
    defaultOpen = false,
    compact = false,
    onChange,
    onReset,
    onOpenModelPicker,
    pillRef,
    pillAction = null,
}) {
    const [open, setOpen] = useState(defaultOpen);
    const wrapRef = useRef(null);
    const localPillRef = useRef(null);
    const activeStopRef = useRef(null);
    const hasLevels = levels.length > 1 || (levels.length === 1 && levels[0] !== "off");
    const controlsDisabled = disabled || saving;

    const bindPillRef = (node) => {
        localPillRef.current = node;

        if (typeof pillRef === "function") {
            pillRef(node);
        } else if (pillRef && typeof pillRef === "object") {
            pillRef.current = node;
        }
    };

    // Collapse cleanly only when truly disabled (keep open during transient saves).
    useEffect(() => {
        if (disabled && !saving && open) {
            setOpen(false);
        }
    }, [disabled, saving, open]);

    // Escape folds the inline panel first (even when focus is on a parent sheet backdrop) without closing parent sheets/popovers.
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const onEscape = (event) => {
            if (
                event.key !== "Escape" ||
                event.isComposing ||
                event.keyCode === 229 ||
                event.defaultPrevented
            ) {
                return;
            }

            const wrap = wrapRef.current;

            if (!wrap || !wrap.isConnected) {
                return;
            }

            const hostDialog = wrap.closest('[role="dialog"]');
            const dialogs = [...document.querySelectorAll('[role="dialog"]')];
            const topDialog = dialogs.at(-1) ?? null;

            if (topDialog && topDialog !== hostDialog && !wrap.contains(topDialog)) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            setOpen(false);
            requestAnimationFrame(() => localPillRef.current?.focus({ preventScroll: true }));
        };

        addEventListener("keydown", onEscape, true);

        return () => removeEventListener("keydown", onEscape, true);
    }, [open]);

    return html`<div
        ref=${wrapRef}
        class=${`thinking-effort ${open ? "is-open" : ""} ${compact ? "is-compact" : ""}`}
        data-part="thinking-effort"
    >
        <${ThinkingEffortPill}
            value=${value}
            levels=${levels}
            supported=${supported}
            disabled=${disabled}
            open=${open}
            compact=${compact}
            hasPopup=${false}
            pillRef=${bindPillRef}
            onOpen=${() => setOpen((was) => !was)}
        />
        ${pillAction}
        ${
            open &&
            html`<div class="thinking-effort-panel" data-part="thinking-effort-panel">
                ${
                    !supported &&
                    value !== null &&
                    html`<div class="thinking-effort-warn-row">
                        <div class="bot-model-unavailable warn small" role="alert">
                            “${value}” is not supported by this model.
                        </div>
                        ${
                            onOpenModelPicker &&
                            html`<button
                                type="button"
                                class="button small bot-thinking-model-link"
                                disabled=${controlsDisabled}
                                onClick=${() => {
                                    setOpen(false);
                                    onOpenModelPicker();
                                }}
                            >
                                Change model
                            </button>`
                        }
                    </div>`
                }
                ${
                    hasLevels
                        ? html`<${ThinkingEffortTrack}
                              levels=${levels}
                              value=${value}
                              disabled=${controlsDisabled}
                              compact=${compact}
                              onChange=${onChange}
                              activeRef=${activeStopRef}
                          />`
                        : html`<div class="bot-thinking-empty-card">
                              <p class="muted small">
                                  This model has no configurable thinking levels.
                              </p>
                          </div>`
                }
                ${
                    allowDefault &&
                    onReset &&
                    html`<${ThinkingDefaultActions}
                        value=${value}
                        supported=${supported}
                        disabled=${controlsDisabled}
                        onReset=${onReset}
                        onOpenModelPicker=${onOpenModelPicker}
                        onClose=${() => setOpen(false)}
                    />`
                }
            </div>`
        }
    </div>`;
}

function ThinkingDefaultActions({
    value,
    supported,
    disabled,
    onReset,
    onOpenModelPicker,
    onClose,
}) {
    const canReset = value !== null;
    const canPick = onOpenModelPicker && (supported || !canReset);

    if (!canReset && !canPick) {
        return null;
    }

    return html`<div class="thinking-effort-default-row">
        ${
            canReset &&
            html`<button
                type="button"
                class="button small bot-thinking-reset-btn"
                disabled=${disabled}
                onClick=${onReset}
            >
                <${Icon} name="undo" size=${13} />
                <span>Use default</span>
            </button>`
        }
        ${
            canPick &&
            html`<button
                type="button"
                class="button small bot-thinking-model-link"
                disabled=${disabled}
                onClick=${() => {
                    onClose();
                    onOpenModelPicker();
                }}
            >
                Change model
            </button>`
        }
    </div>`;
}
