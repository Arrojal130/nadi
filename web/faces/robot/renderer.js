// Single-flush batched WebGL2 4x MSAA chamfered-box atlas renderer for isometric voxel robots.
// Runs in its own WebGL2 context alongside web/faces/renderer.js, driven by web/faces/motion.js.
// Falls back cleanly to Canvas2D (fallback.js) on WebGL2 init failure, atlas allocation failure, or context loss.

import { createMotion, DONE_SECONDS } from "../motion.js";
import { traitsOf } from "../params.js";
import {
    DOT,
    GLOW,
    liveBoxes,
    omBoxes,
    paletteOf,
    robotBoxes,
    SCREEN,
    styleOf,
    VISOR,
} from "./boxes.js";
import { resolveAvatar } from "./catalog.js";
import { drawFallback } from "./fallback.js";
import { chamferBoxMesh, frameOf, writeViewMatrix } from "./mesh.js";
import { BOX_FS, BOX_VS, MAX_SLOTS, SHADOW_FS, SHADOW_VS } from "./shader.js";

const MOVING_FPS = 30;
const RESTING_FPS = 8;
const DROWSY_FPS = 4;
const DROWSY_AFTER_MS = 20_000;
const ASLEEP_AFTER_MS = 120_000;
const SETTLE_MS = 3000;
const RESTORE_WAIT_MS = 5000;
const POINTER_SETTLE_MS = 1500;
const MAX_SCALE = 3;
const DETAIL_MIN = 28;
const TILE_GUTTER = 2;
const MAX_INSTANCES = 2048;
const BOX_FLOATS = 13;
const SHADOW_FLOATS = 12;
const SLOT_FLOATS = 60;
const HEAD_VISOR_KIND = 5;
const NECK_FOLLOWS = 0.35;
const FRAME_BUDGET_MS = 28;

const AT_REST = new Set(["idle", "asleep", "error"]);
const FOLLOWS_POINTER = new Set(["idle", "waiting", "done"]);
const EYE_MODES = { bars: 0, wide: 1, dots: 2 };
const GLOW_TONES = [undefined, [1, 0.72, 0.25], [1, 0.38, 0.36]];
const DEG = Math.PI / 180;
const TURN = { left: 50 * DEG, right: 26 * DEG, up: 18 * DEG, down: 14 * DEG };
const DIZZY_TURN = 4 * Math.PI;
const DIZZY_MANUAL_MS = 2600;
const DIZZY_SPIN_MS = 1600;
const DIZZY_SPIN_CHANCE = 0.18;
const DIZZY_SPIN_COOLDOWN_MS = 45_000;
const QUIRK_BOT_COOLDOWN_MS = 60_000;
const QUIRK_GLOBAL_STAGGER_MS = 18_000;
const QUIRKS = ["yawn", "doze", "fidget"];
const QUIRK_DUR = { yawn: 1.85, doze: 1.75, fidget: 1.55 };
const NO_BOXES = [];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const ease = (from, to, rate, dt) => from + (to - from) * (1 - Math.exp(-rate * dt));

const put4 = (a, o, x, y, z, w) => {
    a[o] = x;
    a[o + 1] = y;
    a[o + 2] = z;
    a[o + 3] = w;
};

const qs =
    typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
const REQ_MSAA = qs.has("msaa") ? Number(qs.get("msaa")) : 4;
const URL_REDUCED = qs.get("motion") === "reduced";
const URL_NOGL = qs.get("nogl") === "1";
// Single copy of the dirty atlas rect into a 2D scratch canvas avoids Firefox's full WebGL readback per tile.
const COPY_ONCE = qs.get("copy") !== "0";

/** Pixels the robot's canvas needs for a CSS size on this screen. */
export const backingSize = (size) =>
    Math.max(8, Math.round(size * Math.min(MAX_SCALE, globalThis.devicePixelRatio || 1)));

/** Evaluates active idle quirk overlays: [pitch, roll, yaw, stretchY, openMul, smileAdd, triggerBoop]. */
function evalQuirk(kind, t) {
    const dur = QUIRK_DUR[kind] ?? 1.6;
    const k = clamp(t / dur, 0, 1);

    if (kind === "yawn") {
        const bell = Math.sin(k * Math.PI);
        const hold = Math.pow(bell, 0.75);

        return [
            0.26 * hold,
            0.04 * Math.sin(k * Math.PI * 2),
            0,
            1 + 0.09 * hold,
            1 - 0.76 * hold,
            0.42 * hold,
            false,
        ];
    }

    if (kind === "doze") {
        if (k < 0.72) {
            const p = k / 0.72;
            const droop = p * p;

            return [-0.27 * droop, 0.07 * droop, 0, 1 - 0.04 * droop, 1 - 0.85 * droop, 0, false];
        }

        const p = (k - 0.72) / 0.28;
        const snap = Math.sin(p * Math.PI);

        return [0.12 * snap, -0.05 * snap, 0, 1 + 0.07 * snap, 1.15, 0, true];
    }

    const tilt = Math.sin(k * Math.PI * 2) * 0.24 * Math.sin(k * Math.PI);
    const blink1 = k > 0.22 && k < 0.34 ? 0.12 : 1;
    const blink2 = k > 0.4 && k < 0.52 ? 0.12 : 1;
    const stretch = 1 + 0.06 * Math.sin(k * Math.PI);

    return [
        0.06 * Math.sin(k * Math.PI),
        tilt,
        0.16 * Math.sin(k * Math.PI),
        stretch,
        Math.min(blink1, blink2),
        0,
        false,
    ];
}

function startProgram(gl, vsSrc, fsSrc) {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const prog = gl.createProgram();

    if (!vs || !fs || !prog) {
        return undefined;
    }

    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);

    return { prog, vs, fs };
}

function finishProgram(gl, item) {
    const ok = gl.getProgramParameter(item.prog, gl.LINK_STATUS);

    if (!ok) {
        if (!gl.getShaderParameter(item.vs, gl.COMPILE_STATUS)) {
            console.error("[faces/robot] vs:", gl.getShaderInfoLog(item.vs));
        }

        if (!gl.getShaderParameter(item.fs, gl.COMPILE_STATUS)) {
            console.error("[faces/robot] fs:", gl.getShaderInfoLog(item.fs));
        }

        console.error("[faces/robot] program:", gl.getProgramInfoLog(item.prog));
        gl.deleteShader(item.vs);
        gl.deleteShader(item.fs);
        gl.deleteProgram(item.prog);

        return undefined;
    }

    gl.deleteShader(item.vs);
    gl.deleteShader(item.fs);

    return item.prog;
}

/** Checks parallel shader compilation without stalling the main thread; returns 1 ready, 0 compiling, -1 failed. */
function finalizePrograms(gl, res) {
    if (res.ready) {
        return 1;
    }

    const { boxPending, shadowPending, parallel } = res.pending;

    if (
        parallel &&
        (!gl.getProgramParameter(boxPending.prog, parallel.COMPLETION_STATUS_KHR) ||
            !gl.getProgramParameter(shadowPending.prog, parallel.COMPLETION_STATUS_KHR))
    ) {
        return 0;
    }

    const boxProg = finishProgram(gl, boxPending);
    const shadowProg = finishProgram(gl, shadowPending);

    res.pending = null;

    if (!boxProg || !shadowProg) {
        return -1;
    }

    gl.uniformBlockBinding(boxProg, gl.getUniformBlockIndex(boxProg, "RobotSlots"), 0);
    res.boxProg = boxProg;
    res.shadowProg = shadowProg;
    res.ready = true;

    return 1;
}

function buildGl(gl) {
    const parallel = gl.getExtension("KHR_parallel_shader_compile");
    const maxSurface = Math.min(1536, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 1536);
    const samples = REQ_MSAA > 0 ? Math.min(REQ_MSAA, gl.getParameter(gl.MAX_SAMPLES) || 0) : 0;
    const mesh = chamferBoxMesh();
    const boxVao = gl.createVertexArray();

    gl.bindVertexArray(boxVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);

    const instBuf = gl.createBuffer();

    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_INSTANCES * BOX_FLOATS * 4, gl.DYNAMIC_DRAW);

    for (const [loc, sz, off] of [
        [2, 4, 0],
        [3, 4, 16],
        [4, 4, 32],
        [5, 1, 48],
    ]) {
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, BOX_FLOATS * 4, off);
        gl.vertexAttribDivisor(loc, 1);
    }

    const shadowVao = gl.createVertexArray();
    const shadowBuf = gl.createBuffer();

    gl.bindVertexArray(shadowVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, shadowBuf);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_SLOTS * 3 * SHADOW_FLOATS * 4, gl.DYNAMIC_DRAW);

    for (const [loc, sz, off] of [
        [0, 4, 0],
        [1, 4, 16],
        [2, 4, 32],
    ]) {
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, SHADOW_FLOATS * 4, off);
        gl.vertexAttribDivisor(loc, 1);
    }

    gl.bindVertexArray(null);

    const ubo = gl.createBuffer();

    gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
    gl.bufferData(gl.UNIFORM_BUFFER, MAX_SLOTS * SLOT_FLOATS * 4, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);

    // Kick off shader compile/link last with zero trailing synchronous gl.get* calls so the GPU
    // thread compiles asynchronously before the next animation frame finalizes the programs.
    const boxPending = startProgram(gl, BOX_VS, BOX_FS);
    const shadowPending = startProgram(gl, SHADOW_VS, SHADOW_FS);

    if (!boxPending || !shadowPending) {
        return undefined;
    }

    return {
        boxProg: null,
        shadowProg: null,
        ready: false,
        pending: { boxPending, shadowPending, parallel },
        boxVao,
        shadowVao,
        instBuf,
        shadowBuf,
        ubo,
        indexCount: mesh.indices.length,
        maxSurface,
        samples,
        fbo: null,
        colRb: null,
        depRb: null,
    };
}

function disposeFbo(gl, res) {
    if (res.fbo) {
        gl.deleteFramebuffer(res.fbo);
        gl.deleteRenderbuffer(res.colRb);
        gl.deleteRenderbuffer(res.depRb);
        res.fbo = null;
        res.colRb = null;
        res.depRb = null;
    }
}

/** Allocates or resizes the bounded atlas surface; returns false if GPU allocation fails. */
function ensureSurface(gl, canvas, res, w, h) {
    if (w > res.maxSurface || h > res.maxSurface) {
        return false;
    }

    if (canvas.width === w && canvas.height === h && (res.samples === 0 || res.fbo)) {
        return true;
    }

    canvas.width = w;
    canvas.height = h;

    if (canvas.width !== w || canvas.height !== h) {
        return false;
    }

    if (res.samples <= 0) {
        disposeFbo(gl, res);

        return true;
    }

    disposeFbo(gl, res);
    res.fbo = gl.createFramebuffer();
    res.colRb = gl.createRenderbuffer();
    res.depRb = gl.createRenderbuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, res.fbo);
    gl.bindRenderbuffer(gl.RENDERBUFFER, res.colRb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, res.samples, gl.RGBA8, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, res.colRb);
    gl.bindRenderbuffer(gl.RENDERBUFFER, res.depRb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, res.samples, gl.DEPTH_COMPONENT16, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, res.depRb);

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (status !== gl.FRAMEBUFFER_COMPLETE || gl.getError() !== gl.NO_ERROR) {
        disposeFbo(gl, res);
        // Retry once without MSAA before falling back to Canvas2D.
        res.samples = 0;

        return gl.getError() === gl.NO_ERROR;
    }

    return true;
}

/** Shelf-packs a bounded list of tiles (`<= MAX_SLOTS`) into a compact atlas rect. */
function packTiles(list, maxDim) {
    const sorted = [...list].sort((a, b) => b.canvas.height - a.canvas.height);
    let area = 0;
    let maxTile = 64;

    for (const f of sorted) {
        area += (f.canvas.width + TILE_GUTTER) * (f.canvas.height + TILE_GUTTER);
        maxTile = Math.max(maxTile, f.canvas.width);
    }

    const targetW = clamp(
        Math.ceil((Math.sqrt(area * 1.18) + TILE_GUTTER * 2) / 64) * 64,
        maxTile + TILE_GUTTER * 2,
        maxDim,
    );
    let x = TILE_GUTTER;
    let y = TILE_GUTTER;
    let rowH = 0;

    for (const f of sorted) {
        const tw = f.canvas.width;
        const th = f.canvas.height;

        if (x + tw + TILE_GUTTER > targetW && x > TILE_GUTTER) {
            x = TILE_GUTTER;
            y += rowH + TILE_GUTTER;
            rowH = 0;
        }

        f.tx = x;
        f.ty = y;
        f.tw = tw;
        f.th = th;
        x += tw + TILE_GUTTER;
        rowH = Math.max(rowH, th);
    }

    return { width: targetW, height: Math.max(64, y + rowH + TILE_GUTTER) };
}

let shared;
let scratch;
let scratchContext;

function createRenderer() {
    let flatOnly = URL_NOGL;
    let glInitialized = flatOnly;
    let canvas;
    let gl;
    let res;

    function initGl() {
        if (glInitialized) {
            return;
        }

        glInitialized = true;
        canvas = document.createElement("canvas");
        gl = canvas.getContext("webgl2", {
            alpha: true,
            premultipliedAlpha: true,
            antialias: false,
            preserveDrawingBuffer: true,
            powerPreference: "low-power",
        });
        res = gl ? buildGl(gl) : undefined;

        if (!gl || !res) {
            flatOnly = true;

            for (const cb of fallbacks) {
                cb();
            }

            return;
        }

        canvas.addEventListener("webglcontextlost", (e) => {
            e.preventDefault();
            lost = true;
            cancelAnimationFrame(frame);
            clearTimeout(timer);
            frame = 0;
            timer = 0;
            clearTimeout(restoring);
            restoring = setTimeout(activateFallback, RESTORE_WAIT_MS);
        });
        canvas.addEventListener("webglcontextrestored", () => {
            clearTimeout(restoring);
            res = buildGl(gl);

            if (!res) {
                activateFallback();

                return;
            }

            lost = false;
            flatOnly = false;
            atlasDirty = true;

            for (const f of faces) {
                f.dirty = true;
            }

            wakeNow();
        });
    }

    const uboData = new Float32Array(MAX_SLOTS * SLOT_FLOATS);
    const boxData = new Float32Array(MAX_INSTANCES * BOX_FLOATS);
    const shadowData = new Float32Array(MAX_SLOTS * 3 * SHADOW_FLOATS);
    const faces = new Set();
    const fallbacks = new Set();
    const due = [];
    const pointer = { x: 0, y: 0, known: false, at: performance.now() };
    const sysReduced = matchMedia("(prefers-reduced-motion: reduce)");

    const reduced = () => {
        if (URL_REDUCED) {
            return true;
        }

        const m = document.documentElement.dataset.motion;

        return m === undefined ? sysReduced.matches : m === "reduced";
    };

    const specialEnabled = () =>
        !reduced() && document.documentElement.dataset.specialMotion !== "off";

    const isLightTheme = () => document.documentElement.dataset.mode === "light";

    let atlasDirty = true;
    let atlasW = 64;
    let atlasH = 64;
    let rectsStale = true;
    let pointerDirty = false;
    let frame = 0;
    let timer = 0;
    let lastDraw = 0;
    let restSince = performance.now();
    let globalQuirkUntil = performance.now() + 22_000;
    let lost = false;
    let restoring = 0;
    let wasReduced = reduced();
    let wasSpecial = specialEnabled();
    let wasLight = isLightTheme();

    new MutationObserver(() => {
        const still = reduced();
        const special = specialEnabled();
        const light = isLightTheme();

        if (still === wasReduced && special === wasSpecial && light === wasLight) {
            return;
        }

        const motionChanged = still !== wasReduced;

        wasReduced = still;
        wasSpecial = special;
        wasLight = light;

        const now = performance.now() / 1000;

        for (const f of faces) {
            const st = f.motion.state;

            if (motionChanged) {
                f.still = still || !f.animated;
                f.motion = createMotion(f.traits, { reducedMotion: f.still });
                f.motion.setState(st, now);
            }

            if (!special) {
                f.dizzy = false;
                f.dizzyUntil = -1e9;
                f.quirkKind = "";
                f.qPitch = f.qRoll = f.qYaw = f.qSmile = 0;
                f.qStretch = f.qOpen = 1;
                f.om.burstT = -1;
                f.om.burstAt = -1e9;
            }

            f.dirty = true;
        }

        wakeNow();
    }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-motion", "data-special-motion", "data-mode"],
    });

    const visibility = new IntersectionObserver((entries) => {
        let changed = false;

        for (const e of entries) {
            const f = e.target.robotFace;

            if (f) {
                if (f.visible !== e.isIntersecting) {
                    f.visible = e.isIntersecting;
                    changed = true;
                }

                if (e.isIntersecting) {
                    f.dirty = true;
                    rectsStale = true;
                }
            }
        }

        if (changed) {
            atlasDirty = true;
        }

        wakeNow();
    });

    const stale = () => {
        rectsStale = true;
    };

    addEventListener("scroll", stale, { passive: true, capture: true });
    addEventListener("resize", stale, { passive: true });
    addEventListener(
        "pointermove",
        (e) => {
            pointer.x = e.clientX;
            pointer.y = e.clientY;
            pointer.known = true;
            pointer.at = performance.now();
            pointerDirty = true;
            wakeNow();
        },
        { passive: true },
    );

    for (const type of ["keydown", "pointerdown", "wheel"]) {
        addEventListener(
            type,
            () => {
                pointer.at = performance.now();
                wakeNow();
            },
            { passive: true, capture: true },
        );
    }

    document.addEventListener("pointerleave", () => {
        pointer.known = false;
        pointerDirty = true;
        wakeNow();
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
            frame = 0;
            timer = 0;

            return;
        }

        restSince = performance.now();
        wakeNow();
    });

    const activateFallback = () => {
        clearTimeout(restoring);
        lost = false;
        flatOnly = true;

        for (const cb of fallbacks) {
            cb();
        }

        for (const f of faces) {
            f.dirty = true;
        }

        wakeNow();
    };

    function hasVisible() {
        for (const f of faces) {
            if (f.visible) {
                return true;
            }
        }

        return false;
    }

    function wakeNow() {
        if (lost || document.visibilityState === "hidden" || !hasVisible()) {
            return;
        }

        if (timer) {
            clearTimeout(timer);
            timer = 0;
        }

        if (frame === 0) {
            frame = requestAnimationFrame(tick);
        }
    }

    function scheduleAfter(ms) {
        if (frame !== 0 || timer !== 0 || lost || document.visibilityState === "hidden") {
            return;
        }

        if (ms <= 4) {
            frame = requestAnimationFrame(tick);

            return;
        }

        timer = setTimeout(() => {
            timer = 0;

            if (frame === 0 && !lost && document.visibilityState !== "hidden" && hasVisible()) {
                frame = requestAnimationFrame(tick);
            }
        }, ms);
    }

    function visibleList() {
        const list = [];

        for (const f of faces) {
            if (f.visible) {
                list.push(f);
            }
        }

        return list;
    }

    function packVisibleAtlas() {
        const list = visibleList();

        if (list.length === 0) {
            atlasDirty = false;

            return;
        }

        // Only cache static packing when all visible faces fit inside one MAX_SLOTS batch.
        if (list.length <= MAX_SLOTS) {
            const packed = packTiles(list, res ? res.maxSurface : 1536);

            atlasW = packed.width;
            atlasH = packed.height;
        }

        atlasDirty = false;
    }

    function refreshRects() {
        for (const f of faces) {
            if (!f.visible) {
                continue;
            }

            const r = f.canvas.getBoundingClientRect();

            f.cx = r.left + r.width * 0.5;
            f.cy = r.top + r.height * 0.5;
            f.rw = r.width;
        }

        rectsStale = false;
    }

    function pointerFor(f) {
        if (!pointer.known || f.rw <= 0) {
            return undefined;
        }

        const dx = pointer.x - f.cx;
        const dy = pointer.y - f.cy;
        const dist = Math.hypot(dx, dy);
        const reach = clamp(f.displaySize * 6.5, 280, 440);

        if (dist > reach) {
            return undefined;
        }

        const t = clamp((dist - f.displaySize * 1.1) / (reach - f.displaySize * 1.1), 0, 1);

        return { vec: [dx / f.rw, dy / f.rw], care: (1 - t) * (1 - t) };
    }

    function follow(f, pInfo, dt, now, drowsy, special) {
        const pose = f.motion.pose;
        const state = f.motion.state;
        let targetCare =
            state === "working" ? 1 : state === "error" || state === "asleep" ? 0.25 : 0.42;
        let ex = pose.look[0];
        let ey = pose.look[1];

        if (pInfo !== undefined && FOLLOWS_POINTER.has(state)) {
            targetCare = pInfo.care;

            if (now - pointer.at <= POINTER_SETTLE_MS) {
                f.pointerUntil = now + 900;
            }

            const d = Math.hypot(pInfo.vec[0], pInfo.vec[1]);

            if (d > 0.001) {
                const reach = Math.min(1, d * 1.5);

                ex = (pInfo.vec[0] / d) * reach;
                ey = (-pInfo.vec[1] / d) * reach;
            }
        }

        f.care = ease(f.care, targetCare, 10, dt);

        if (f.still) {
            f.eye[0] = pose.look[0];
            f.eye[1] = pose.look[1];
            f.head[0] = f.head[1] = f.lean = f.sway = f.hatLift = 0;
            f.extraYaw = f.yawTarget;
            f.extraPitch = f.pitchTarget;
            f.dizzy = false;
            f.wobble = f.wobbleYaw = 0;
            f.qPitch = f.qRoll = f.qYaw = f.qSmile = 0;
            f.qStretch = f.qOpen = 1;

            if (f.accessory === "om") {
                stepOm(f, undefined, dt, now, drowsy, true, false);
            }

            return;
        }

        f.eye[0] = ease(f.eye[0], ex, 20, dt);
        f.eye[1] = ease(f.eye[1], ey, 20, dt);
        const hs = f.displaySize < 24 && targetCare < 0.85 ? 0.72 : 1;

        f.head[0] = ease(f.head[0], clamp(f.eye[0], -1, 1) * f.care * hs, 11.5, dt);
        f.head[1] = ease(f.head[1], clamp(f.eye[1], -1, 1) * f.care * hs, 11.5, dt);
        f.lean = ease(f.lean, f.head[0] * 0.07, 7, dt);
        f.sway = Math.sin(pose.time * 0.5) * 0.045;
        const rising = (pose.offset[1] - f.lastOffset) / Math.max(dt, 1 / 120);

        f.lastOffset = pose.offset[1];
        f.hatLift = ease(
            f.hatLift,
            clamp((1 - pose.squash[1]) * 0.22 - rising * 0.01, -0.025, 0.035),
            14,
            dt,
        );

        const turnRate = f.held ? 48 : 10;

        f.extraYaw = ease(f.extraYaw, f.yawTarget, turnRate, dt);
        f.extraPitch = ease(f.extraPitch, f.pitchTarget, turnRate, dt);
        details(f, dt, now, drowsy, pInfo, special);
    }

    /** Om's signature choreography ("the storm and the calm"). */
    function stepOm(f, pInfo, dt, now, drowsy, still, special) {
        const om = f.om;
        const st = f.motion.state;
        const clock = now / 1000;
        const detail = f.displaySize >= 24;
        const full = f.displaySize >= 56;
        const large = f.displaySize >= 120;

        if (still) {
            om.meditate = st === "idle" ? 1 : 0;
            om.calmMode = st === "idle" ? "closed" : st === "waiting" ? "half" : "";
            om.eyeOpen =
                om.calmMode === "closed"
                    ? 0.08
                    : om.calmMode === "half"
                      ? 0.48
                      : f.motion.pose.open;
            om.floatY = 0;
            om.charge = 0;
            om.flare = 0;
            om.droop = st === "error" ? 1 : 0;
            om.superCharge = 0;
            om.waiting = false;
            om.burstT = -1;
            om.burstPulse = 0;
            om.haloWave = 0;
            om.haloAlpha =
                !detail || st === "error" ? 0 : st === "asleep" ? 0.24 : full ? 0.62 : 0.44;
            om.haloWarm = st === "working" ? 0.2 : 1;
            om.haloScale = 1;

            return;
        }

        if (om.prevState !== st) {
            if (st === "working") {
                om.workSince = now;
            } else if (st === "done" && special) {
                om.burstAt = now;
            } else if (om.prevState === "" && st === "idle" && special) {
                // Start serene on initial mount in idle rather than flashing open eyes.
                om.meditate = 1;
                om.eyeOpen = 0.08;
            }

            om.prevState = st;
        }

        const bt = special ? (now - om.burstAt) / 1000 : -1;
        const bursting = special && bt >= 0 && bt < 1.8;
        const looking = pInfo !== undefined && pInfo.care >= 0.14;
        const medTarget = !special
            ? 0
            : st === "idle" && !looking
              ? 1
              : bursting && bt > 0.82
                ? 1
                : 0;
        const prevMed = om.meditate;

        om.meditate = ease(
            om.meditate,
            medTarget,
            medTarget < om.meditate ? 9 : bursting ? 8 : 4,
            dt,
        );
        om.calmMode = !special
            ? ""
            : st === "idle"
              ? looking
                  ? "half"
                  : "closed"
              : st === "waiting"
                ? "half"
                : bursting && bt > 0.82
                  ? "closed"
                  : "";

        const eyeTarget =
            om.calmMode === "closed"
                ? 0.08
                : om.calmMode === "half"
                  ? f.motion.pose.open < 0.35
                      ? 0.08
                      : 0.48
                  : f.motion.pose.open;

        om.eyeOpen = ease(om.eyeOpen, eyeTarget, om.calmMode ? 5.5 : 14, dt);

        if (Math.abs(om.meditate - prevMed) > 0.015 && st === "idle" && looking) {
            f.busyUntil = now + 90;
        }

        // Rare meditative breath-bloom replaces yawn/doze/fidget on Om (>= 56 px, active idle).
        if (
            special &&
            st === "idle" &&
            !drowsy &&
            full &&
            om.meditate > 0.85 &&
            om.breathAt < now - 2200 &&
            now >= f.nextQuirkAt &&
            now >= globalQuirkUntil
        ) {
            om.breathAt = now;
            f.nextQuirkAt = now + QUIRK_BOT_COOLDOWN_MS + ((f.traits.seed * 73) % 25_000);
            globalQuirkUntil = now + QUIRK_GLOBAL_STAGGER_MS;
        }

        const bSec = (now - om.breathAt) / 1000;
        const breathK =
            special && st === "idle" && bSec >= 0 && bSec < 2.2
                ? Math.sin((bSec / 2.2) * Math.PI)
                : 0;

        // 3-stage working charge progression.
        const workSec = (now - om.workSince) / 1000;
        const stageTarget =
            st === "working"
                ? om.chargeOverride > 0
                    ? om.chargeOverride
                    : workSec < 2.5
                      ? 0.85
                      : workSec < 5.5
                        ? 1.85
                        : 3
                : 0;

        om.charge = ease(om.charge, stageTarget, st === "working" ? 3.5 : 8, dt);

        let flareTarget = st === "working" ? clamp((om.charge - 1.05) / 1.4, 0, 1) : 0;
        let superTarget = st === "working" ? clamp((om.charge - 2) / 0.8, 0, 1) : 0;
        let haloAlpha = 0;
        let haloWarm = 1;
        let haloScale = 1;
        let burstPulse = 0;
        const restA = large ? 0.68 : full ? 0.58 : 0.44;

        if (bursting) {
            // Da-Da-Da triple pulse (0.00, 0.22, 0.44 s): three luminous swells (storm -> peace).
            const beats = [
                [0, 1, 0],
                [0.22, 0.84, 0.45],
                [0.44, 0.72, 0.9],
            ];
            let waveA = 0;
            let waveWarm = 1;
            let swell = 0;

            for (const [t0, amp, warm] of beats) {
                const dtB = bt - t0;

                if (dtB >= 0 && dtB < 0.3) {
                    const w = dtB / 0.3;
                    const env = Math.sin(w * Math.PI);

                    waveA = Math.max(waveA, amp * env);
                    swell = Math.max(swell, amp * env * 0.22);
                    burstPulse = Math.max(burstPulse, amp * env);
                    waveWarm = warm;
                }
            }

            flareTarget = bt < 0.14 ? bt / 0.14 : bt < 0.4 ? 1 : clamp(1 - (bt - 0.4) / 0.75, 0, 1);
            superTarget = bt < 0.48 ? clamp(1 - bt / 0.48, 0, 1) : 0;

            const calmBloom = bt > 0.44 ? Math.sin(Math.min(1, (bt - 0.44) / 1.1) * Math.PI) : 0;
            const settle = clamp((bt - 0.36) / 0.64, 0, 1);

            haloAlpha = detail
                ? Math.min(1, Math.max(restA * settle + calmBloom * 0.26, waveA))
                : 0;
            haloWarm = bt < 0.65 ? Math.max(waveWarm * (1 - settle * 0.25), settle) : 1;
            haloScale = 1 + Math.max(swell, calmBloom * 0.26);
            om.burstT = bt;

            if (bt < 1.65) {
                f.busyUntil = now + 90;
            }
        } else {
            om.burstT = -1;

            if (detail) {
                if (st === "working") {
                    haloAlpha = (0.56 + 0.15 * om.charge) * (0.88 + 0.12 * Math.sin(clock * 8));
                    haloWarm = clamp(1 - om.charge * 0.48, 0, 1);
                    haloScale =
                        0.86 - Math.min(0.12, om.charge * 0.04) + 0.04 * Math.sin(clock * 7.5);
                } else if (st === "idle") {
                    if (special) {
                        const breath = Math.sin(clock * 1.15);

                        haloAlpha =
                            (restA + breathK * 0.2) *
                            (0.9 + 0.1 * breath) *
                            (0.8 + 0.2 * om.meditate);
                        haloScale = 1 + 0.1 * breath + breathK * 0.16;
                    } else {
                        haloAlpha = restA * 0.6;
                        haloScale = 0.96;
                    }

                    haloWarm = 1;
                } else if (st === "waiting") {
                    haloAlpha =
                        (large ? 0.54 : full ? 0.46 : 0.36) * (0.92 + 0.08 * Math.sin(clock * 1.8));
                    haloWarm = 0.92;
                    haloScale = 0.94;
                } else if (st === "asleep") {
                    haloAlpha = large ? 0.32 : full ? 0.26 : 0.18;
                    haloWarm = 0.96;
                    haloScale = 0.86;
                }
            }
        }

        om.flare = ease(om.flare, flareTarget, flareTarget > om.flare ? 14 : 5, dt);
        om.superCharge = ease(om.superCharge, superTarget, 10, dt);
        om.droop = ease(om.droop, st === "error" ? 1 : 0, 7, dt);
        om.waiting = st === "waiting";
        om.burstPulse = burstPulse;
        om.haloAlpha = haloAlpha;
        om.haloWarm = haloWarm;
        om.haloScale = haloScale;
        om.haloWave = special ? clock : 0;

        const baseFloat = special ? (full ? 0.085 : detail ? 0.032 : 0) : 0;
        const floatTarget =
            st === "idle"
                ? om.meditate *
                  (baseFloat + (full ? 0.028 * Math.sin(clock * 1.15) + breathK * 0.045 : 0))
                : bursting && bt > 0.45
                  ? clamp((bt - 0.45) / 0.9, 0, 1) * baseFloat
                  : st === "working" && full
                    ? 0.045 * om.superCharge
                    : 0;

        om.floatY = ease(om.floatY, floatTarget, 5, dt);
    }

    /** Details layered atop motion.js: dizzy (manual + working spin), rare idle quirks, and Om choreography. */
    function details(f, dt, now, drowsy, pInfo, special) {
        const st = f.motion.state;
        const gest = f.motion.gesture;
        const clock = now / 1000;

        // 1. Dizzy triggers: hard manual drag-spin (4pi) or ~18% after working spin gesture (gated by specialAnimations).
        if (
            special &&
            f.prevGesture === "spin" &&
            gest !== "spin" &&
            f.displaySize >= 24 &&
            now > f.spinDizzyCooldown
        ) {
            f.spinCount = (f.spinCount ?? 0) + 1;
            const hash =
                Math.abs(Math.sin((f.traits.seed + f.spinCount * 17.3) * 12.9898) * 43758.5453) % 1;

            if (hash < DIZZY_SPIN_CHANCE) {
                f.dizzyUntil = Math.max(f.dizzyUntil, now + DIZZY_SPIN_MS);
                f.spinDizzyCooldown = now + DIZZY_SPIN_COOLDOWN_MS;
            }
        }

        f.prevGesture = gest;
        f.spin = Math.max(0, f.spin - dt * 4);

        if (special && f.spin > DIZZY_TURN && now > f.dizzyUntil + 4000) {
            f.dizzyUntil = now + DIZZY_MANUAL_MS;
            f.spin = 0;
        }

        const dizzy = special ? clamp((f.dizzyUntil - now) / 700, 0, 1) : 0;

        f.dizzy = dizzy > 0;
        f.wobble = dizzy * Math.sin(clock * 9) * 0.14;
        f.wobbleYaw = dizzy * Math.sin(clock * 4.6) * 0.24;

        // 2. Rare idle quirks (yawn, micro-doze & startle, boredom fidget); gated by specialAnimations, skipped on Om.
        if (
            special &&
            f.accessory !== "om" &&
            st === "idle" &&
            !drowsy &&
            !f.dizzy &&
            f.displaySize >= DETAIL_MIN &&
            f.quirkKind === "" &&
            now >= f.nextQuirkAt &&
            now >= globalQuirkUntil
        ) {
            f.quirkPick = ((f.quirkPick ?? f.traits.seed & 3) + 1) % QUIRKS.length;
            f.quirkKind = QUIRKS[f.quirkPick];
            f.quirkAt = now;
            f.quirkBooped = false;
            f.nextQuirkAt = now + QUIRK_BOT_COOLDOWN_MS + ((f.traits.seed * 73) % 25_000);
            globalQuirkUntil = now + QUIRK_GLOBAL_STAGGER_MS;
        }

        let quirking = false;

        if (special && f.quirkKind !== "") {
            const qt = (now - f.quirkAt) / 1000;
            const dur = QUIRK_DUR[f.quirkKind] ?? 1.6;

            if (st !== "idle" || f.dizzy || qt >= dur) {
                f.quirkKind = "";
                f.qPitch = f.qRoll = f.qYaw = f.qSmile = 0;
                f.qStretch = f.qOpen = 1;
            } else {
                const [qp, qr, qy, qs, qo, qsm, shouldBoop] = evalQuirk(f.quirkKind, qt);

                f.qPitch = qp;
                f.qRoll = qr;
                f.qYaw = qy;
                f.qStretch = qs;
                f.qOpen = qo;
                f.qSmile = qsm;
                quirking = true;

                if (shouldBoop && !f.quirkBooped) {
                    f.quirkBooped = true;
                    f.motion.boop(0.38);
                }
            }
        } else {
            f.quirkKind = "";
            f.qPitch = f.qRoll = f.qYaw = f.qSmile = 0;
            f.qStretch = f.qOpen = 1;
        }

        if (f.dizzy || quirking) {
            f.busyUntil = now + 90;
        }

        if (f.accessory === "om") {
            stepOm(f, pInfo, dt, now, drowsy, false, special);
        }
    }

    function removeOmAura(f) {
        if (f.omAura) {
            f.omAura.el.remove();
            f.omAura = null;
        }
    }

    /** Picks tighter aura dimensions where containers intentionally clip (folded rail, sidebar, topbar). */
    function auraReachFor(f) {
        const sz = f.displaySize;

        if (f.wrap?.closest(".ws-bot")) {
            return [1.34, 1.34];
        }

        if (f.wrap?.closest(".bot-items")) {
            return [1.44, 1.4];
        }

        if (f.wrap?.closest(".topbar-face")) {
            return [1.32, 1.24];
        }

        if (sz >= 120) {
            return [2.18, 1.88];
        }

        if (sz >= 56) {
            return [1.78, 1.66];
        }

        return [1.48, 1.42];
    }

    /** Compositor-driven outer aura inside the face-owned wrapper (`.nadi-face`). */
    function updateOmAura(f) {
        if (f.accessory !== "om" || f.displaySize < 24 || !f.wrap) {
            removeOmAura(f);

            return;
        }

        if (!f.omAura) {
            const el = document.createElement("span");
            const calm = document.createElement("i");
            const storm = document.createElement("i");

            el.className = "om-aura";
            el.setAttribute("aria-hidden", "true");
            calm.className = "om-aura-calm";
            storm.className = "om-aura-storm";
            el.append(calm, storm);
            f.wrap.insertBefore(el, f.canvas);

            const [mulW, mulH] = auraReachFor(f);

            el.style.width = `${Math.round(f.displaySize * mulW)}px`;
            el.style.height = `${Math.round(f.displaySize * mulH)}px`;
            f.omAura = { el, calm, storm, alpha: -1, warm: -1, scale: -1, size: f.displaySize };
        } else if (f.omAura.size !== f.displaySize) {
            const [mulW, mulH] = auraReachFor(f);

            f.omAura.el.style.width = `${Math.round(f.displaySize * mulW)}px`;
            f.omAura.el.style.height = `${Math.round(f.displaySize * mulH)}px`;
            f.omAura.size = f.displaySize;
        }

        const a = f.omAura;
        const alpha = Math.round(clamp(f.om.haloAlpha, 0, 1) * 50) / 50;
        const warm = Math.round(clamp(f.om.haloWarm, 0, 1) * 50) / 50;
        const scale = Math.round(clamp(f.om.haloScale ?? 1, 0.72, 1.38) * 50) / 50;

        if (Math.abs(alpha - a.alpha) >= 0.02) {
            a.el.style.opacity = alpha > 0.01 ? String(alpha) : "0";
            a.alpha = alpha;
        }

        if (Math.abs(scale - a.scale) >= 0.02) {
            a.el.style.transform = `translate3d(-50%,-50%,0) scale(${scale})`;
            a.scale = scale;
        }

        if (Math.abs(warm - a.warm) >= 0.02) {
            a.calm.style.opacity = String(warm);
            a.storm.style.opacity = String(Math.round((1 - warm) * 50) / 50);
            a.warm = warm;
        }
    }

    function updateRing(f, pose) {
        const wrap = f.wrap;

        if (!wrap) {
            return;
        }

        const quiet =
            f.motion.state === "idle" ||
            f.motion.state === "asleep" ||
            (!styleOf(f.style).ring && f.displaySize >= 24);
        const tone = GLOW_TONES[pose.glowTone];
        const color = tone
            ? `rgb(${Math.round(tone[0] * 255)},${Math.round(tone[1] * 255)},${Math.round(tone[2] * 255)})`
            : f.color;
        const alpha = quiet ? "0" : Math.min(1, 0.38 + pose.glow).toFixed(2);

        if (f.lastRingColor !== color) {
            wrap.style.setProperty("--ring", color);
            f.lastRingColor = color;
        }

        if (f.lastRingAlpha !== alpha) {
            wrap.style.setProperty("--ring-alpha", alpha);
            f.lastRingAlpha = alpha;
        }
    }

    function omEyeState(f, pose) {
        if (f.accessory !== "om") {
            return {
                open: clamp(pose.open * f.qOpen, 0.04, 1.2),
                smile: clamp(pose.smile + f.qSmile, 0, 1),
                calmEyes: "",
            };
        }

        const smileFade = f.om.burstT > 1.05 ? clamp(1 - (f.om.burstT - 1.05) / 0.25, 0, 1) : 1;
        const smile = clamp((pose.smile + f.qSmile) * smileFade, 0, 1);
        const calmEyes = f.om.calmMode ?? "";
        const open = calmEyes
            ? clamp(f.om.eyeOpen, 0.08, 0.52)
            : clamp(pose.open * f.qOpen, 0.04, 1.2);

        return { open, smile, calmEyes };
    }

    function poseChanged(f, thresh) {
        const p = f.motion.pose;
        const s = f.snap;

        return (
            Math.abs(p.offset[1] - s[0]) +
                Math.abs(p.squash[0] - s[1]) +
                (Math.abs(p.open - s[2]) + Math.abs(p.smile - s[3]) + Math.abs(p.sad - s[4])) * 2 +
                Math.abs(p.glow - s[5]) +
                Math.abs(p.dim - s[6]) +
                Math.abs(f.head[0] - s[7]) +
                Math.abs(f.head[1] - s[8]) +
                Math.abs(f.eye[0] - s[9]) +
                Math.abs(f.eye[1] - s[10]) +
                Math.abs(f.extraYaw - s[11]) +
                Math.abs(f.sway - s[12]) +
                Math.abs(f.om.meditate - s[13]) * 2 +
                Math.abs(f.om.floatY - s[14]) * 3 +
                Math.abs(f.om.eyeOpen - s[15]) * 2 >
            thresh
        );
    }

    function recordSnap(f) {
        const p = f.motion.pose;
        const s = f.snap;

        s[0] = p.offset[1];
        s[1] = p.squash[0];
        s[2] = p.open;
        s[3] = p.smile;
        s[4] = p.sad;
        s[5] = p.glow;
        s[6] = p.dim;
        s[7] = f.head[0];
        s[8] = f.head[1];
        s[9] = f.eye[0];
        s[10] = f.eye[1];
        s[11] = f.extraYaw;
        s[12] = f.sway;
        s[13] = f.om.meditate;
        s[14] = f.om.floatY;
        s[15] = f.om.eyeOpen;
    }

    function pushShadow(count, cx, cy, rx, ry, alpha, mode, warm, wave, c0, c1, c2, c3) {
        const o = count * SHADOW_FLOATS;

        put4(shadowData, o, cx, cy, rx, ry);
        put4(shadowData, o + 4, alpha, mode, warm, wave);
        put4(shadowData, o + 8, c0, c1, c2, c3);

        return count + 1;
    }

    function drawBatchGl(batch, clock, dynamicPack) {
        if (dynamicPack) {
            const packed = packTiles(batch, res.maxSurface);

            atlasW = Math.max(atlasW, packed.width);
            atlasH = Math.max(atlasH, packed.height);
        } else if (atlasDirty) {
            packVisibleAtlas();
        }

        if (!ensureSurface(gl, canvas, res, atlasW, atlasH)) {
            activateFallback();
            drawFlatBatch(batch, clock);

            return;
        }

        const light = isLightTheme();
        let minX = atlasW;
        let minY = atlasH;
        let maxX = 0;
        let maxY = 0;
        let tileArea = 0;
        let boxCount = 0;
        let shadowCount = 0;
        const invW = 2 / atlasW;
        const invH = 2 / atlasH;

        for (let slot = 0; slot < batch.length; slot++) {
            const f = batch[slot];
            const pose = f.motion.pose;
            const frame = frameOf(f.style);
            const tone = GLOW_TONES[pose.glowTone];

            minX = Math.min(minX, f.tx);
            minY = Math.min(minY, f.ty);
            maxX = Math.max(maxX, f.tx + f.tw);
            maxY = Math.max(maxY, f.ty + f.th);
            tileArea += f.tw * f.th;

            const roll = clamp(pose.tilt, -0.3, 0.3) + f.lean + f.wobble + f.qRoll;
            const spin = pose.tilt - clamp(pose.tilt, -0.3, 0.3);
            const hx = f.head[0];
            const hy = f.head[1];
            const yaw = hx * (hx > 0 ? TURN.right : TURN.left) + f.sway + f.wobbleYaw + f.qYaw;
            const pitch = hy * (hy > 0 ? TURN.up : TURN.down) + f.extraPitch + f.qPitch;
            const base = slot * SLOT_FLOATS;
            const sx = pose.squash[0] * (1 - (f.qStretch - 1) * 0.5);
            const sy = pose.squash[1] * f.qStretch;
            const omFloat = f.accessory === "om" ? f.om.floatY : 0;
            const ty = pose.offset[1] * 1.4 + omFloat;

            writeViewMatrix(uboData, base, ty, roll, pitch, yaw + spin + f.extraYaw, sx, sy, 0);
            writeViewMatrix(
                uboData,
                base + 16,
                ty,
                roll * NECK_FOLLOWS,
                pitch * NECK_FOLLOWS,
                yaw * NECK_FOLLOWS + spin + f.extraYaw,
                sx,
                sy,
                0,
            );

            const tcx = (f.tx + f.tw * 0.5) * invW - 1;
            const tcy = (f.ty + f.th * 0.5) * invH - 1;
            const thx = f.tw * 0.5 * invW;
            const thy = f.th * 0.5 * invH;
            const clipX0 = tcx - thx;
            const clipY0 = tcy - thy;
            const clipX1 = tcx + thx;
            const clipY1 = tcy + thy;
            const ec = tone ?? f.palette.eyes;
            const omRimBit =
                f.accessory === "om" && f.displaySize >= 24 && f.om.haloAlpha > 0.12
                    ? f.om.haloWarm < 0.55
                        ? 8
                        : 4
                    : 0;
            const flags =
                (f.displaySize >= 44 ? 1 : 0) |
                (f.shell === "white" ? 2 : 0) |
                omRimBit |
                (light ? 16 : 0);

            put4(
                uboData,
                base + 32,
                frame.scale * thx,
                frame.scale * thy,
                tcx + frame.offX * thx,
                tcy + frame.offY * thy,
            );
            put4(uboData, base + 36, (1 - sy) * 0.32, f.hatLift, pose.glow, pose.dim);

            const omEyes = omEyeState(f, pose);

            put4(uboData, base + 40, omEyes.open, omEyes.smile, pose.sad, f.displaySize);
            put4(
                uboData,
                base + 44,
                f.eye[0],
                f.eye[1],
                f.dizzy ? 3 : (EYE_MODES[f.eyesMode] ?? 0),
                f.displaySize < DETAIL_MIN ? 1.38 : 1,
            );
            put4(uboData, base + 48, ec[0], ec[1], ec[2], clock);
            put4(uboData, base + 52, ec[0], ec[1], ec[2], flags);
            put4(uboData, base + 56, clipX0, clipY0, clipX1, clipY1);

            if (f.displaySize >= 24) {
                const sx0 = tcx + frame.shadowX * thx;
                const sy0 = tcy + frame.shadowY * thy;
                const rise = clamp((pose.offset[1] + omFloat / 1.4) * 2.2, -0.2, 0.88);
                const rad = 0.44 * frame.scale * (1 - rise * 0.55);

                shadowCount = pushShadow(
                    shadowCount,
                    sx0,
                    sy0,
                    rad * thx,
                    rad * 0.4 * thy,
                    0.36 * (1 - rise),
                    0,
                    0,
                    0,
                    clipX0,
                    clipY0,
                    clipX1,
                    clipY1,
                );

                if (f.accessory === "om" && f.om.haloAlpha > 0.01) {
                    const hRad = 0.94 * Math.min(1.06, f.om.haloScale ?? 1) * frame.scale;
                    const hCx = tcx + frame.offX * thx;
                    const hCy = tcy + (frame.offY + (ty + 0.08) * 0.906 * frame.scale) * thy;
                    const animatedAura = f.displaySize >= 56 && !f.still && f.om.haloWave > 0;
                    const auraMode = light ? (animatedAura ? 5 : 4) : animatedAura ? 3 : 2;

                    // The disc fades out by its edge, so keep that edge inside the tile: a tile edge must not cut the glow.
                    const haloRx = Math.min(hRad * thx, hCx - clipX0, clipX1 - hCx);
                    const haloRy = Math.min(hRad * thy, hCy - clipY0, clipY1 - hCy);

                    shadowCount = pushShadow(
                        shadowCount,
                        hCx,
                        hCy,
                        haloRx,
                        haloRy,
                        f.om.haloAlpha * (light ? 0.36 : 0.56),
                        auraMode,
                        f.om.haloWarm,
                        f.om.haloWave,
                        clipX0,
                        clipY0,
                        clipX1,
                        clipY1,
                    );
                }
            }

            const sf = f.staticFloats;
            const nStatic = Math.min(sf.length / BOX_FLOATS, MAX_INSTANCES - boxCount);

            if (nStatic > 0) {
                const off = boxCount * BOX_FLOATS;

                boxData.set(sf.subarray(0, nStatic * BOX_FLOATS), off);

                for (let i = 0; i < nStatic; i++) {
                    boxData[off + i * BOX_FLOATS + 7] = slot;
                }

                boxCount += nStatic;
            }

            const effPose =
                omEyes.open !== pose.open || omEyes.smile !== pose.smile
                    ? { ...pose, open: omEyes.open, smile: omEyes.smile }
                    : pose;
            const faceBoxes =
                f.style === "classic"
                    ? NO_BOXES
                    : liveBoxes(f.style, effPose, {
                          state: f.motion.state,
                          gesture: f.motion.gesture,
                          clock,
                          palette: f.palette,
                          tone,
                          accessory: f.accessory,
                          detail: f.displaySize >= DETAIL_MIN,
                          dizzy: f.dizzy,
                          calmEyes: omEyes.calmEyes,
                      });
            const omLive =
                f.accessory === "om"
                    ? omBoxes(f.style, f.om, clock, f.displaySize, f.still)
                    : NO_BOXES;

            for (const live of [faceBoxes, omLive]) {
                for (let i = 0; i < live.length && boxCount < MAX_INSTANCES; i++) {
                    const p = live[i];
                    const bk = p.kind % 10;
                    const o = boxCount++ * BOX_FLOATS;

                    put4(
                        boxData,
                        o,
                        p.at[0],
                        p.at[1],
                        p.at[2],
                        bk === DOT || bk === GLOW ? 0 : 0.02,
                    );
                    put4(boxData, o + 4, p.size[0], p.size[1], p.size[2], slot);
                    put4(boxData, o + 8, p.color[0], p.color[1], p.color[2], p.roll ?? 0);
                    boxData[o + 12] = p.kind;
                }
            }
        }

        const dirtyW = maxX - minX;
        const dirtyH = maxY - minY;

        if (dirtyW <= 0 || dirtyH <= 0) {
            return;
        }

        const perTile = tileArea < dirtyW * dirtyH * 0.72;

        gl.bindFramebuffer(gl.FRAMEBUFFER, res.samples > 0 ? res.fbo : null);
        gl.viewport(0, 0, atlasW, atlasH);
        gl.enable(gl.SCISSOR_TEST);
        gl.clearColor(0, 0, 0, 0);
        gl.clearDepth(1);

        if (perTile) {
            for (const f of batch) {
                gl.scissor(f.tx, f.ty, f.tw, f.th);
                gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            }
        }

        gl.scissor(minX, minY, dirtyW, dirtyH);

        if (!perTile) {
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        }

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        if (shadowCount > 0) {
            gl.disable(gl.DEPTH_TEST);
            gl.depthMask(false);
            gl.disable(gl.CULL_FACE);
            gl.useProgram(res.shadowProg);
            gl.bindVertexArray(res.shadowVao);
            gl.bindBuffer(gl.ARRAY_BUFFER, res.shadowBuf);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, shadowData, 0, shadowCount * SHADOW_FLOATS);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, shadowCount);
        }

        if (boxCount > 0) {
            gl.bindBuffer(gl.UNIFORM_BUFFER, res.ubo);
            gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uboData, 0, batch.length * SLOT_FLOATS);
            gl.enable(gl.DEPTH_TEST);
            gl.depthMask(true);
            gl.enable(gl.CULL_FACE);
            gl.useProgram(res.boxProg);
            gl.bindVertexArray(res.boxVao);
            gl.bindBuffer(gl.ARRAY_BUFFER, res.instBuf);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, boxData, 0, boxCount * BOX_FLOATS);
            gl.drawElementsInstanced(gl.TRIANGLES, res.indexCount, gl.UNSIGNED_SHORT, 0, boxCount);
        }

        if (res.samples > 0) {
            gl.disable(gl.SCISSOR_TEST);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, res.fbo);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);

            if (perTile) {
                for (const f of batch) {
                    gl.blitFramebuffer(
                        f.tx,
                        f.ty,
                        f.tx + f.tw,
                        f.ty + f.th,
                        f.tx,
                        f.ty,
                        f.tx + f.tw,
                        f.ty + f.th,
                        gl.COLOR_BUFFER_BIT,
                        gl.NEAREST,
                    );
                }
            } else {
                gl.blitFramebuffer(
                    minX,
                    minY,
                    maxX,
                    maxY,
                    minX,
                    minY,
                    maxX,
                    maxY,
                    gl.COLOR_BUFFER_BIT,
                    gl.NEAREST,
                );
            }

            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }

        let source = canvas;

        if (COPY_ONCE) {
            if (!scratch) {
                scratch = document.createElement("canvas");
                scratchContext = scratch.getContext("2d", { alpha: true });
            }

            if (scratch.width !== atlasW || scratch.height !== atlasH) {
                scratch.width = atlasW;
                scratch.height = atlasH;
                scratchContext.globalCompositeOperation = "copy";
                scratchContext.imageSmoothingEnabled = false;
            }

            const top = atlasH - maxY;

            scratchContext.drawImage(canvas, minX, top, dirtyW, dirtyH, minX, top, dirtyW, dirtyH);
            source = scratch;
        }

        for (const f of batch) {
            f.context.globalCompositeOperation = "copy";
            f.context.imageSmoothingEnabled = false;
            f.context.drawImage(source, f.tx, atlasH - f.ty - f.th, f.tw, f.th, 0, 0, f.tw, f.th);

            if (typeof globalThis.labFrames === "number") {
                globalThis.labFrames += 1;
            }

            updateRing(f, f.motion.pose);
            updateOmAura(f);
            recordSnap(f);
        }
    }

    function drawFlatBatch(batch, clock) {
        const light = isLightTheme();

        for (const f of batch) {
            const pose = f.motion.pose;
            const roll = clamp(pose.tilt, -0.3, 0.3) + f.lean + f.wobble + f.qRoll;
            const spin = pose.tilt - clamp(pose.tilt, -0.3, 0.3);
            const yaw =
                f.head[0] * (f.head[0] > 0 ? TURN.right : TURN.left) +
                f.sway +
                f.wobbleYaw +
                f.qYaw +
                spin +
                f.extraYaw;
            const pitch =
                f.head[1] * (f.head[1] > 0 ? TURN.up : TURN.down) + f.extraPitch + f.qPitch;

            drawFallback(
                f,
                clock,
                yaw,
                pitch,
                roll,
                GLOW_TONES[pose.glowTone],
                omEyeState(f, pose),
                light,
            );

            if (typeof globalThis.labFrames === "number") {
                globalThis.labFrames += 1;
            }

            updateRing(f, pose);
            updateOmAura(f);
            recordSnap(f);
        }
    }

    function tick() {
        frame = 0;

        if (lost || document.visibilityState === "hidden") {
            return;
        }

        const now = performance.now();

        if (!glInitialized) {
            initGl();

            if (!flatOnly && res && !res.ready) {
                // Yield one frame so shader compilation finishes on the GPU thread without blocking this tick.
                wakeNow();

                return;
            }
        } else if (!flatOnly && res && !res.ready) {
            const status = finalizePrograms(gl, res);

            if (status === 0) {
                wakeNow();

                return;
            }

            if (status < 0) {
                activateFallback();
            }
        }

        const stillGlobal = reduced();
        const special = specialEnabled();
        const pointerActive = now - pointer.at <= POINTER_SETTLE_MS;
        const drowsy = now - pointer.at > DROWSY_AFTER_MS;
        let anyDirty = false;
        let calm = !pointerActive;
        let blinking = false;
        let visibleCount = 0;

        for (const f of faces) {
            if (!f.visible) {
                continue;
            }

            visibleCount += 1;

            const st = f.motion.state;
            const active = !f.still;
            const turning =
                Math.abs(f.extraYaw - f.yawTarget) > 0.002 ||
                Math.abs(f.extraPitch - f.pitchTarget) > 0.002 ||
                now < f.busyUntil;

            anyDirty ||= f.dirty;

            if (active) {
                calm &&= AT_REST.has(st) && !turning;
                blinking ||= st === "idle" && f.motion.pose.open < 0.9;
            }

            if (f.dirty || (active && (!AT_REST.has(st) || turning))) {
                restSince = now;
            }
        }

        const targetFps = pointerActive || !calm ? MOVING_FPS : drowsy ? DROWSY_FPS : RESTING_FPS;
        const interval = 1000 / targetFps;
        const elapsed = now - lastDraw;
        let pendingChunks = false;

        if (
            elapsed >= (pointerActive ? 27 : interval - 3) ||
            anyDirty ||
            (pointerDirty && elapsed >= 25)
        ) {
            if (rectsStale) {
                refreshRects();
            }

            const clock = now / 1000;
            const frameStart = performance.now();

            lastDraw = now;
            pointerDirty = false;
            due.length = 0;

            for (const f of faces) {
                if (!f.visible || (f.still && !f.dirty)) {
                    continue;
                }

                const st = f.motion.state;
                const turning =
                    Math.abs(f.extraYaw - f.yawTarget) > 0.002 ||
                    Math.abs(f.extraPitch - f.pitchTarget) > 0.002 ||
                    now < f.pointerUntil ||
                    now < f.busyUntil;
                const isResting = AT_REST.has(st) && !pointerActive && !turning;

                if (isResting && !f.dirty) {
                    const botFps =
                        st === "idle" ? (drowsy ? DROWSY_FPS : RESTING_FPS) : drowsy ? 1.2 : 2.5;

                    if (now - f.lastStep < 1000 / botFps - 6) {
                        continue;
                    }
                }

                const dt = Math.min(0.1, Math.max(0.001, (now - f.lastStep) / 1000));

                f.lastStep = now;
                const pInfo = f.still ? undefined : pointerFor(f);

                f.motion.step(clock, dt, pInfo?.vec);
                follow(f, pInfo, dt, now, drowsy, special);

                if (isResting && !f.dirty && !poseChanged(f, drowsy ? 0.016 : 0.011)) {
                    continue;
                }

                f.dirty = false;
                due.push(f);
            }

            if (due.length > 0) {
                const dynamicPack = visibleCount > MAX_SLOTS;

                if (dynamicPack) {
                    // Recompute atlas bounds from the current batch chunks, never unboundedly.
                    atlasW = 64;
                    atlasH = 64;
                }

                for (let o = 0; o < due.length; o += MAX_SLOTS) {
                    // Yield remaining chunks to the next rAF if a software-GL frame nears 50 ms.
                    if (o > 0 && performance.now() - frameStart > FRAME_BUDGET_MS) {
                        for (let j = o; j < due.length; j++) {
                            due[j].dirty = true;
                        }

                        pendingChunks = true;
                        break;
                    }

                    const chunk =
                        o === 0 && due.length <= MAX_SLOTS ? due : due.slice(o, o + MAX_SLOTS);

                    if (flatOnly) {
                        drawFlatBatch(chunk, clock);
                    } else {
                        drawBatchGl(chunk, clock, dynamicPack);
                    }
                }
            }
        }

        if (pendingChunks) {
            wakeNow();

            return;
        }

        const asleep =
            calm && now - pointer.at > ASLEEP_AFTER_MS && now - restSince > SETTLE_MS && !blinking;

        if ((stillGlobal && !anyDirty) || asleep) {
            return;
        }

        if (pointerActive) {
            wakeNow();
        } else {
            scheduleAfter(Math.max(4, interval - (performance.now() - lastDraw) - 6));
        }
    }

    return {
        add(f) {
            faces.add(f);
            f.canvas.robotFace = f;
            atlasDirty = true;
            rectsStale = true;
            visibility.observe(f.canvas);
            wakeNow();
        },
        remove(f) {
            removeOmAura(f);

            if (f.wrap) {
                f.wrap.style.removeProperty("--ring");
                f.wrap.style.removeProperty("--ring-alpha");
            }

            faces.delete(f);
            visibility.unobserve(f.canvas);
            delete f.canvas.robotFace;
            atlasDirty = true;
        },
        markAtlasDirty() {
            atlasDirty = true;
        },
        schedule: wakeNow,
        stir() {
            pointer.at = performance.now();
            wakeNow();
        },
        reducedMotion: reduced,
        isFallback: () => flatOnly,
        onFallback(cb) {
            fallbacks.add(cb);

            return () => fallbacks.delete(cb);
        },
        stats() {
            return {
                attached: faces.size,
                visible: visibleList().length,
                atlasW,
                atlasH,
                fallback: flatOnly,
                maxSlots: MAX_SLOTS,
            };
        },
    };
}

function packStaticFloats(id, color, shell, accessory, style, detail) {
    const raw = robotBoxes({ id, color, shell, accessory, style }, detail);
    const kept = [];
    const analyticVisor = style === "classic";

    for (let i = 0; i < raw.length; i++) {
        const p = raw[i];
        const bk = p.kind % 10;

        if (analyticVisor && bk === VISOR) {
            continue;
        }

        const isHead = i === 0;
        const kind = isHead && analyticVisor ? HEAD_VISOR_KIND : p.kind;
        const bevel =
            isHead && analyticVisor
                ? 0.06
                : isHead
                  ? style === "buddy"
                      ? 0.08
                      : 0.045
                  : bk === DOT || bk === SCREEN || bk === VISOR
                    ? 0
                    : p.size[0] >= 0.45 && p.size[1] >= 0.25
                      ? 0.032
                      : 0.022;

        kept.push(
            p.at[0],
            p.at[1],
            p.at[2],
            bevel,
            p.size[0],
            p.size[1],
            p.size[2],
            0,
            p.color[0],
            p.color[1],
            p.color[2],
            p.roll ?? 0,
            kind,
        );
    }

    return new Float32Array(kept);
}

/** Whether the robot WebGL2 atlas is currently active (false when running on Canvas2D fallback). */
export function isFallback() {
    return shared?.isFallback() ?? URL_NOGL;
}

/** Diagnostic snapshot of the robot atlas (attached/visible counts, bounded dimensions, fallback state). */
export function atlasStats() {
    return (
        shared?.stats() ?? {
            attached: 0,
            visible: 0,
            atlasW: 0,
            atlasH: 0,
            fallback: URL_NOGL,
            maxSlots: MAX_SLOTS,
        }
    );
}

/**
 * Starts drawing an isometric robot on `canvas` (a 2D canvas the caller sized).
 * Same `attach`/`update`/`boop`/`detach` shape as `web/faces/renderer.js`.
 */
export function attach(canvas, options, onFallback) {
    if (shared === undefined) {
        shared = createRenderer();
    }

    const context = canvas.getContext("2d", { alpha: true });

    if (shared.isFallback()) {
        onFallback?.();
    }

    const cssSize = options.size ?? (parseFloat(canvas.style.width) || canvas.width);
    const displaySize = options.displaySize ?? cssSize;
    const nowInit = performance.now();
    const f = {
        canvas,
        context,
        wrap: options.wrap ?? null,
        size: cssSize,
        displaySize,
        visible: true,
        dirty: true,
        tx: 0,
        ty: 0,
        tw: canvas.width,
        th: canvas.height,
        cx: 0,
        cy: 0,
        rw: cssSize,
        lastStep: nowInit,
        pointerUntil: 0,
        busyUntil: 0,
        eye: [0, 0],
        head: [0, 0],
        care: 0.42,
        lean: 0,
        sway: 0,
        hatLift: 0,
        lastOffset: 0,
        extraYaw: 0,
        yawTarget: 0,
        extraPitch: 0,
        pitchTarget: 0,
        held: false,
        spin: 0,
        prevGesture: undefined,
        dizzy: false,
        dizzyUntil: -1e9,
        spinDizzyCooldown: 0,
        wobble: 0,
        wobbleYaw: 0,
        quirkKind: "",
        quirkAt: -1e9,
        quirkBooped: false,
        nextQuirkAt: nowInit + 22_000,
        qPitch: 0,
        qRoll: 0,
        qYaw: 0,
        qStretch: 1,
        qOpen: 1,
        qSmile: 0,
        om: {
            prevState: "",
            meditate: 0,
            calmMode: "",
            eyeOpen: 0.08,
            floatY: 0,
            charge: 0,
            flare: 0,
            droop: 0,
            superCharge: 0,
            waiting: false,
            burstT: -1,
            burstPulse: 0,
            haloAlpha: 0,
            haloWarm: 1,
            haloScale: 1,
            haloWave: 0,
            workSince: nowInit,
            burstAt: -1e9,
            chargeOverride: 0,
            breathAt: -1e9,
        },
        omAura: null,
        snap: new Float32Array(16),
        lastRingColor: "",
        lastRingAlpha: "",
        doneTimer: 0,
    };

    function configure(next) {
        const resolved = resolveAvatar({
            id: next.id,
            color: next.color,
            avatar: next.avatar,
            main: next.main === true,
        });
        const nextCss = next.size ?? f.size;
        const nextDisplay = next.displaySize ?? nextCss;
        const nextStyle = resolved.kind === "robot" ? resolved.style : "classic";
        const nextShell = resolved.kind === "robot" ? resolved.shell : "color";
        const nextAccessory = resolved.kind === "robot" ? resolved.accessory : "none";
        const animated = resolved.animated !== false;
        const still = shared.reducedMotion() || !animated;
        const fresh = f.motion === undefined || f.id !== next.id || f.still !== still;
        const sizeChanged = f.tw !== canvas.width || f.th !== canvas.height;
        const visualChanged =
            f.staticFloats === undefined ||
            f.id !== next.id ||
            f.color !== resolved.color ||
            f.style !== nextStyle ||
            f.shell !== nextShell ||
            f.accessory !== nextAccessory ||
            f.displaySize !== nextDisplay;

        f.wrap = next.wrap ?? f.wrap;
        f.size = nextCss;
        f.displaySize = nextDisplay;
        f.id = next.id;
        f.color = resolved.color;
        f.style = nextStyle;
        f.shell = nextShell;
        f.accessory = nextAccessory;
        f.eyesMode = resolved.eyes;
        f.animated = animated;
        f.still = still;

        if (visualChanged) {
            f.palette = paletteOf(f.color, f.shell, f.id);
            f.staticFloats = packStaticFloats(
                f.id,
                f.color,
                f.shell,
                f.accessory,
                f.style,
                f.displaySize >= DETAIL_MIN,
            );
        }

        if (sizeChanged) {
            f.tw = canvas.width;
            f.th = canvas.height;
            shared.markAtlasDirty();
        }

        if (fresh) {
            f.traits = traitsOf(next.id ?? "", { color: f.color });
            f.motion = createMotion(f.traits, { reducedMotion: still });
            f.nextQuirkAt = performance.now() + 22_000 + ((f.traits.seed * 197) % 45_000);
        }

        f.motion.setState(next.state ?? "idle", performance.now() / 1000);

        if (typeof next.turnYaw === "number") {
            f.yawTarget = next.turnYaw;
        }

        if (typeof next.turnPitch === "number") {
            f.pitchTarget = next.turnPitch;
        }
    }

    configure(options);
    shared.add(f);

    const stopFallback = shared.onFallback(() => onFallback?.());

    return createRobotControls(f, shared, configure, stopFallback);
}

function createRobotControls(f, shared, configure, stopFallback) {
    const redraw = () => {
        f.dirty = true;
        shared.schedule();
    };

    return {
        update(next) {
            configure(next);
            redraw();

            if (f.still) {
                clearTimeout(f.doneTimer);
                f.doneTimer = setTimeout(redraw, DONE_SECONDS * 1000 + 50);
            }
        },
        boop(strength) {
            shared.stir();
            f.motion.boop(strength);
            redraw();
        },
        burst() {
            if (f.still || document.documentElement.dataset.specialMotion === "off") {
                return;
            }

            f.motion.setState("done", performance.now() / 1000);
            f.om.burstAt = performance.now();
            f.om.prevState = "done";
            shared.stir();
            redraw();
        },
        setCharge(stage = 0) {
            f.om.chargeOverride = stage;

            if (stage > 0) {
                f.om.charge = stage;
                f.motion.setState("working", performance.now() / 1000);
                f.om.prevState = "working";
            }

            shared.stir();
            redraw();
        },
        dizzy(ms = DIZZY_MANUAL_MS) {
            if (f.still || document.documentElement.dataset.specialMotion === "off") {
                return;
            }

            f.dizzyUntil = performance.now() + ms;
            shared.stir();
            redraw();
        },
        quirk: (kind) => playIdleQuirk(f, shared, redraw, kind),
        /** `quiet` turns this face alone: a scripted turn is nobody at the screen, who would wake every face. */
        setAngle(yaw, pitch, held = false, quiet = false) {
            if (held) {
                f.spin += Math.abs(yaw - f.yawTarget) + Math.abs(pitch - f.pitchTarget);
            }

            f.yawTarget = yaw;
            f.pitchTarget = pitch;
            f.held = held;

            if (!quiet) {
                shared.stir();
            }

            redraw();
        },
        detach() {
            clearTimeout(f.doneTimer);
            stopFallback();
            shared.remove(f);
        },
    };
}

function playIdleQuirk(f, shared, redraw, kind) {
    if (
        f.still ||
        shared.reducedMotion() ||
        document.documentElement.dataset.specialMotion === "off" ||
        !Object.hasOwn(QUIRK_DUR, kind)
    ) {
        return;
    }

    // Enter idle directly instead of celebrating the end of real work.
    if (f.motion.state !== "idle") {
        f.motion = createMotion(f.traits);
    }

    f.dizzy = false;
    f.dizzyUntil = -1e9;
    f.spin = 0;
    f.quirkKind = kind;
    f.quirkAt = performance.now();
    f.quirkBooped = false;
    shared.stir();
    redraw();
}
