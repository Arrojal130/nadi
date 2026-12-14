// Isometric voxel robot geometry: boxes in head units (head is 1.0 wide; y up, +z front).
// Pure data (no DOM, no WebGL): shared by the WebGL2 atlas renderer, Canvas2D fallback, and tests.
//
// Three styles share accessories and web/faces/motion.js:
// - classic: chamfered head, analytic SDF visor/bars, stacked side pods, top nub, neck.
// - terminal: retro CRT monitor on a stand, LED pixel-matrix eyes by state, subtle power LED.
// - buddy: soft floating companion with light face plate, round dot eyes, warm cheeks, mouth, and glowing sprout.

import { parseHex } from "../params.js";
import { resolveColor } from "./catalog.js";

/** Material kinds shaded differently by the renderer. */
export const MATTE = 0;
export const VISOR = 1;
export const GLOW = 2;
export const SCREEN = 3;
export const DOT = 4;

/** Transform groups added to kind: neck turns 0.35x, pods & hats lag on hops, WORLD stays grounded in tile space. */
export const NECK = 10;
export const POD = 20;
export const HAT = 30;
export const WORLD = 40;

const VISOR_COLOR = rgb("#15131d");
const WHITE_SHELL = rgb("#eeeaf6");
const DARK = rgb("#2a2833");
const INK = rgb("#23212d");
const GOLD = rgb("#f2c14e");

// Thunder-beast (Raijū folklore) & calm aura colour family for Om's signature accessory.
const OM_BLUE = rgb("#1e4b94");
const OM_BLUE_HI = rgb("#2d68c4");
const OM_CREAM = rgb("#f4efe0");
const OM_CREAM_SHADE = rgb("#e2dac2");
const OM_AMBER = rgb("#d89632");
const OM_AMBER_TIP = rgb("#f0bd52");
const OM_FIREFLY = rgb("#c4ff4d");
const OM_CHARGE = rgb("#9cecff");
const OM_FLASH = rgb("#eefcff");
const OM_PEACE = rgb("#ffe082");

/** Per-style face geometry, ground height, and status-ring policy. */
const GEOMETRY = {
    classic: {
        eyes: { x: 0.112, y: -0.045, z: 0.475 },
        visor: { at: [0, -0.045, 0.455], size: [0.72, 0.46] },
        ground: -0.68,
        ring: true,
        hasPods: true,
    },
    terminal: {
        eyes: { x: 0.14, y: -0.02, z: 0.47 },
        visor: { at: [0, -0.02, 0.455], size: [0.8, 0.56] },
        ground: -0.66,
        ring: true,
        hasPods: false,
    },
    buddy: {
        eyes: { x: 0.16, y: -0.02, z: 0.47 },
        visor: undefined,
        ground: -0.74,
        ring: true,
        hasPods: true,
    },
};

export const styleOf = (name) => GEOMETRY[name] ?? GEOMETRY.classic;

/** Parses `#rgb` or `#rrggbb` into `[r, g, b]` in 0..1, falling back to a steady default color. */
export function rgb(hex, id = "") {
    return parseHex(hex) ?? parseHex(resolveColor(hex, id));
}

const darker = (color, amount) => color.map((c) => c * (1 - amount));
const toward = (color, other, amount) => color.map((c, i) => c + (other[i] - c) * amount);
const lumaOf = (c) => c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114;

function box(list, size, at, color, kind = MATTE, roll = 0) {
    list.push({ size, at, color, kind, roll });
}

/** Voxel ball: two crossed boxes reading as round from any angle. */
function ball(list, diameter, at, color, kind = MATTE) {
    box(list, [diameter, diameter * 0.66, diameter], at, color, kind);
    box(list, [diameter * 0.66, diameter, diameter * 0.66], at, color, kind);
}

/** Palette derived from bot colour and shell variant. */
export function paletteOf(color, shell = "color", id = "") {
    const bot = rgb(color, id);

    return {
        bot,
        shell: shell === "white" ? WHITE_SHELL : bot,
        parts: shell === "white" ? bot : darker(bot, 0.25),
        neck: darker(bot, 0.45),
        eyes: toward(bot, [1, 1, 1], 0.55),
        plate: (shell === "white" ? toward(bot, [1, 1, 1], 0.78) : rgb("#f3f0f8")).map(
            (c) => c * 1.18,
        ),
    };
}

// Accessories that replace top protrusions (classic nub, buddy sprout/bulb) or side parts (pods/knobs).
// Om is COVERS_TOP only so terminal's right knob, left vents, CRT back, and stand stay intact.
const COVERS_TOP = new Set(["cap", "wizard", "beanie", "antenna", "crown", "headset", "om"]);
const COVERS_SIDES = new Set(["headset"]);

/** Static boxes (head, body, neck, accessory) for a style + accessory combination. */
export function robotBoxes(
    { color, shell = "color", accessory = "none", style = "classic", id = "" },
    detail = true,
) {
    const colors = paletteOf(color, shell, id);
    const list = [];
    const covered = COVERS_TOP.has(accessory);
    const sides = !COVERS_SIDES.has(accessory);
    const styleName = Object.hasOwn(BODIES, style) ? style : "classic";

    BODIES[styleName](list, colors, covered, detail, sides);

    if (Object.hasOwn(ACCESSORY_BOXES, accessory)) {
        ACCESSORY_BOXES[accessory](list, colors, detail, styleOf(styleName), shell);
    }

    return list;
}

const BODIES = {
    classic(list, colors, covered, _detail, sides) {
        const visor = GEOMETRY.classic.visor;

        box(list, [1, 0.9, 0.9], [0, 0, 0], colors.shell);
        box(list, [...visor.size, 0.02], visor.at, VISOR_COLOR, VISOR);

        if (sides) {
            for (const side of [-1, 1]) {
                box(list, [0.22, 0.21, 0.5], [side * 0.61, 0.105, 0], colors.parts, MATTE + POD);
                box(list, [0.2, 0.21, 0.44], [side * 0.6, -0.105, 0.03], colors.parts, MATTE + POD);
            }
        }

        if (!covered) {
            box(list, [0.24, 0.24, 0.24], [0, 0.57, 0], colors.parts, MATTE + HAT);
        }

        box(list, [0.5, 0.32, 0.5], [0, -0.5, 0], colors.neck, MATTE + NECK);
    },
    terminal(list, colors, _covered, detail, sides) {
        const visor = GEOMETRY.terminal.visor;

        box(list, [1, 0.88, 0.84], [0, 0.01, 0.03], colors.shell);
        box(list, [0.8, 0.68, 0.3], [0, 0.02, -0.5], colors.parts);
        box(list, [...visor.size, 0.02], visor.at, VISOR_COLOR, SCREEN);

        if (detail) {
            box(list, [0.86, 0.62, 0.012], [0, visor.at[1], 0.452], colors.neck);

            if (sides) {
                box(list, [0.07, 0.13, 0.13], [0.535, -0.18, 0.18], colors.parts, MATTE + POD);

                for (const y of [0.14, 0.04, -0.06]) {
                    box(list, [0.02, 0.035, 0.42], [-0.505, y, 0.02], colors.neck);
                }
            }
        }

        box(list, [0.28, 0.3, 0.26], [0, -0.5, -0.06], colors.neck, MATTE + NECK);
        box(list, [0.62, 0.06, 0.48], [0, -0.63, -0.04], colors.neck, MATTE + NECK);
    },
    buddy(list, colors, covered, _detail, sides) {
        box(list, [1, 0.9, 0.9], [0, 0, 0], colors.shell);
        box(list, [0.8, 0.6, 0.02], [0, -0.04, 0.455], colors.plate);

        if (sides) {
            for (const side of [-1, 1]) {
                box(list, [0.14, 0.36, 0.42], [side * 0.57, 0.02, 0], colors.parts, MATTE + POD);
            }
        }

        if (!covered) {
            box(list, [0.05, 0.22, 0.05], [0, 0.56, 0], colors.neck, MATTE + HAT);
        }
    },
};

const ACCESSORY_BOXES = {
    crown(list, _colors, detail) {
        box(list, [0.84, 0.15, 0.08], [0, 0.515, 0.36], GOLD, MATTE + HAT);
        box(list, [0.84, 0.15, 0.08], [0, 0.515, -0.34], GOLD, MATTE + HAT);
        box(list, [0.08, 0.15, 0.78], [-0.38, 0.515, 0.01], GOLD, MATTE + HAT);
        box(list, [0.08, 0.15, 0.78], [0.38, 0.515, 0.01], GOLD, MATTE + HAT);

        for (const [x, z, tall] of [
            [-0.31, 0.36, 0.16],
            [0, 0.36, 0.24],
            [0.31, 0.36, 0.16],
            [-0.31, -0.34, 0.16],
            [0.31, -0.34, 0.16],
        ]) {
            box(list, [0.2, tall, 0.08], [x, 0.59 + tall / 2, z], GOLD, MATTE + HAT);
        }

        if (detail) {
            box(list, [0.1, 0.1, 0.03], [0, 0.525, 0.41], rgb("#e0473f"), MATTE + HAT);
        }
    },
    headset(list, colors) {
        const pad = toward(colors.eyes, [1, 1, 1], 0.12);

        box(list, [1.18, 0.1, 0.24], [0, 0.5, 0], DARK);

        for (const side of [-1, 1]) {
            box(list, [0.09, 0.36, 0.22], [side * 0.555, 0.31, 0], DARK);
            box(list, [0.16, 0.46, 0.52], [side * 0.58, -0.02, 0], DARK);
            box(list, [0.045, 0.34, 0.4], [side * 0.67, -0.02, 0], pad);
        }

        box(list, [0.05, 0.05, 0.46], [-0.6, -0.2, 0.28], DARK);
        box(list, [0.32, 0.05, 0.05], [-0.46, -0.2, 0.49], DARK);
        box(list, [0.09, 0.09, 0.09], [-0.31, -0.2, 0.49], pad, GLOW);
    },
    cap(list, _colors, detail) {
        const blue = rgb("#3d6fe0");

        box(list, [1.06, 0.24, 0.98], [0, 0.53, 0.01], blue, MATTE + HAT);
        box(list, [0.94, 0.06, 0.42], [0, 0.445, 0.63], blue, MATTE + HAT);

        if (detail) {
            box(list, [0.16, 0.06, 0.16], [0, 0.67, 0.01], rgb("#2b55b8"), MATTE + HAT);
        }
    },
    glasses(list, colors, _detail, style, shell) {
        const frame = !style.visor
            ? rgb("#232030")
            : shell === "white"
              ? rgb("#ebb544")
              : lumaOf(colors.shell) > 0.72
                ? rgb("#eae6f7")
                : rgb("#ece8f8");
        const { x: eyeX, y } = style.eyes;
        const lx = Math.max(0.16, eyeX + 0.032);
        const lw = 0.25;
        const lh = 0.27;
        const bar = 0.045;
        const fz = 0.474;
        const innerEdge = lx - lw * 0.5;
        const outerEdge = lx + lw * 0.5;
        const templeY = y + lh * 0.34;
        const templeX = 0.518;

        box(
            list,
            [Math.max(0.08, innerEdge * 2 + bar * 1.4), bar, 0.036],
            [0, y + 0.038, fz],
            frame,
        );

        for (const side of [-1, 1]) {
            const cx = side * lx;

            box(list, [lw, bar, 0.036], [cx, y + lh * 0.5, fz], frame);
            box(list, [lw, bar, 0.036], [cx, y - lh * 0.5, fz], frame);
            box(list, [bar, lh + bar, 0.036], [side * outerEdge, y, fz], frame);
            box(list, [bar, lh + bar, 0.036], [side * innerEdge, y, fz], frame);

            const lugW = templeX - outerEdge + bar * 0.5;
            const lugX = (outerEdge + templeX) * 0.5;

            box(list, [lugW, bar, 0.036], [side * lugX, templeY, fz], frame);

            if (style.hasPods) {
                const endZ = 0.2;
                const len = fz - endZ;

                box(list, [0.042, bar, len], [side * templeX, templeY, endZ + len * 0.5], frame);
            } else {
                const endZ = -0.22;
                const len = fz - endZ;

                box(list, [0.042, bar, len], [side * templeX, templeY, endZ + len * 0.5], frame);
                box(list, [0.042, 0.13, 0.042], [side * templeX, templeY - 0.045, endZ], frame);
            }
        }
    },
    wizard(list, _colors, detail) {
        const purple = rgb("#6d4bd1");

        box(list, [0.84, 0.08, 0.8], [0, 0.45, 0], purple, MATTE + HAT);
        box(list, [1.3, 0.06, 1.2], [0, 0.485, 0], purple, MATTE + HAT);
        box(list, [0.84, 0.055, 0.84], [0, 0.535, 0], GOLD, MATTE + HAT);
        box(list, [0.8, 0.2, 0.74], [0, 0.62, 0], purple, MATTE + HAT);
        box(list, [0.56, 0.16, 0.52], [0, 0.79, -0.03], purple, MATTE + HAT);
        box(list, [0.34, 0.14, 0.32], [0, 0.94, -0.08], purple, MATTE + HAT);
        box(list, [0.16, 0.1, 0.16], [0, 1.05, -0.13], purple, MATTE + HAT);

        if (detail) {
            box(list, [0.13, 0.13, 0.03], [0.18, 0.65, 0.385], GOLD, MATTE + HAT);
        }
    },
    beanie(list) {
        box(list, [1.07, 0.3, 0.98], [0, 0.52, 0], rgb("#e4843a"), MATTE + HAT);
        box(list, [1.11, 0.11, 1.02], [0, 0.4, 0], rgb("#c96a25"), MATTE + HAT);
        ball(list, 0.22, [0, 0.78, 0], rgb("#f6e7d2"), MATTE + HAT);
    },
    antenna(list) {
        box(list, [0.18, 0.06, 0.18], [0, 0.46, 0], rgb("#7a7988"), MATTE + HAT);
        box(list, [0.06, 0.38, 0.06], [0, 0.61, 0], rgb("#9a99a6"), MATTE + HAT);
        ball(list, 0.18, [0, 0.86, 0], rgb("#ff5a4f"), GLOW + HAT);
    },
    /** Om's Raijū crest & swept amber wolf-ear horns (terminal-first, clean on all styles). */
    om(list, _colors, detail) {
        box(list, [0.58, 0.085, 0.62], [0, 0.465, -0.05], OM_BLUE);

        if (detail) {
            box(list, [0.17, 0.075, 0.52], [0, 0.53, -0.08], OM_BLUE_HI);
        }

        for (const side of [-1, 1]) {
            box(list, [0.2, 0.1, 0.26], [side * 0.34, 0.47, 0], OM_BLUE, MATTE, -side * 0.14);
            box(
                list,
                [0.14, 0.14, 0.26],
                [side * 0.35, 0.55, -0.04],
                OM_AMBER,
                MATTE,
                -side * 0.18,
            );
            box(
                list,
                [0.11, 0.13, 0.25],
                [side * 0.4, 0.635, -0.15],
                OM_AMBER,
                MATTE,
                -side * 0.24,
            );

            if (detail) {
                box(
                    list,
                    [0.078, 0.105, 0.21],
                    [side * 0.44, 0.715, -0.26],
                    OM_AMBER_TIP,
                    MATTE,
                    -side * 0.28,
                );
            }
        }
    },
};

/** Dynamic face boxes per frame (used by terminal, buddy, and Canvas2D fallback for classic). */
export function liveBoxes(style, pose, live) {
    const list = [];
    const drawer = Object.hasOwn(FACES, style) ? FACES[style] : FACES.classic;

    drawer(list, pose, live);

    return list;
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

// Full widths and heights of the Classic shader's eye shapes, in model units.
const CLASSIC_EYE_SIZES = {
    bars: [0.072, 0.204],
    wide: [0.104, 0.184],
    dots: [0.092, 0.092],
};

const FACES = {
    classic(list, pose, { palette, tone, clock, dizzy, eyesMode = "bars" }) {
        const { x: eyeX, y: eyeY, z } = GEOMETRY.classic.eyes;
        const color = tone ?? palette.eyes;

        if (dizzy) {
            for (const side of [-1, 1]) {
                for (const turn of [0, Math.PI / 2]) {
                    box(
                        list,
                        [0.04, 0.16, 0.02],
                        [side * eyeX, eyeY, z],
                        color,
                        GLOW,
                        clock * 7 * side + turn,
                    );
                }
            }

            return;
        }

        const shift = [clamp(pose.look[0], -1.2, 1.2) * 0.07, clamp(pose.look[1], -1, 1) * 0.05];
        const y = eyeY + shift[1];
        const sad = Math.min(1, pose.sad);
        const [eyeWidth, eyeHeight] = CLASSIC_EYE_SIZES[eyesMode] ?? CLASSIC_EYE_SIZES.bars;
        const height = Math.max(0.02, eyeHeight * pose.open * (1 - pose.dim * 0.5));
        const width = pose.open < 0.15 && eyesMode === "bars" ? 0.13 : eyeWidth;

        for (const side of [-1, 1]) {
            const x = side * eyeX + shift[0];

            if (pose.smile > 0.5) {
                for (const lean of [-1, 1]) {
                    box(
                        list,
                        [0.05, 0.13, 0.02],
                        [x + lean * 0.035, y + 0.02, z],
                        color,
                        GLOW,
                        -lean * 0.75,
                    );
                }

                continue;
            }

            box(
                list,
                [width, height, 0.02],
                [x, y - sad * 0.03, z],
                color,
                GLOW,
                side * sad * 0.45,
            );
        }
    },
    terminal(list, pose, { state, gesture, clock, palette, tone, detail, dizzy, calmEyes = "" }) {
        const { x: eyeX, y: eyeY, z } = GEOMETRY.terminal.eyes;
        const color = tone ?? palette.eyes;
        const pitch = 0.058;
        const pixel = detail ? 0.05 : 0.06;
        const light = (x, y, shade = 1) =>
            box(
                list,
                [pixel, pixel, 0.02],
                [x, y, z],
                shade === 1 ? color : color.map((c) => c * shade),
                GLOW,
            );

        led(list, state, clock, palette, tone);

        if (gesture === "scan") {
            const column = Math.round(Math.sin(clock * 2.4) * 5);
            const trail = column - Math.sign(Math.cos(clock * 2.4)) || column - 1;

            for (let row = 0; row < 4; row++) {
                const y = eyeY + (row - 1.5) * pitch;

                light(column * pitch, y);
                light(trail * pitch, y, 0.4);
            }

            return;
        }

        if (gesture === "think") {
            const lit = Math.floor(clock * 2.5) % 4;

            for (let dot = 0; dot < 3; dot++) {
                for (const [dx, dy] of [
                    [0, 0],
                    [1, 0],
                    [0, 1],
                    [1, 1],
                ]) {
                    light(
                        (dot - 1) * 0.16 + (dx - 0.5) * pitch,
                        eyeY + (dy - 0.5) * pitch,
                        dot < lit ? 1 : 0.25,
                    );
                }
            }

            return;
        }

        if (dizzy) {
            for (const side of [-1, 1]) {
                RING.forEach(([r, c], i) => {
                    const lead =
                        (((Math.floor(clock * 14) * side - i) % RING.length) + RING.length) %
                        RING.length;

                    light(
                        side * eyeX + (c - 1) * pitch,
                        eyeY + (1.5 - r) * pitch,
                        lead < 3 ? 1 - lead * 0.2 : 0.42,
                    );
                });
            }

            return;
        }

        const glyph = glyphOf(pose, state, calmEyes);
        const closedCalm = glyph === GLYPHS.calmClosed;
        const stepX = closedCalm ? 0 : clamp(Math.round(pose.look[0] * 1.4), -1, 1) * pitch;
        const stepY = closedCalm ? 0 : clamp(Math.round(pose.look[1] * 1.2), -1, 1) * pitch;
        const dim = state === "asleep" ? 0.5 : closedCalm ? 0.88 : 1;

        for (const side of [-1, 1]) {
            if (!detail) {
                const height =
                    glyph === GLYPHS.open
                        ? 0.22
                        : glyph === GLYPHS.calmGaze
                          ? 0.13
                          : closedCalm
                            ? 0.085
                            : 0.07;

                box(
                    list,
                    [0.16, height, 0.02],
                    [side * eyeX + stepX, eyeY + stepY, z],
                    color,
                    GLOW,
                );
                continue;
            }

            glyph.forEach((row, r) =>
                [...row].forEach((cell, c) => {
                    if (cell === "#") {
                        const x = side * eyeX + stepX + (c - (row.length - 1) / 2) * pitch;

                        light(x, eyeY + stepY + (1.5 - r) * pitch, dim);
                    }
                }),
            );
        }
    },
    buddy(list, pose, { palette, tone, accessory, detail, dizzy }) {
        const { x: eyeX, y: eyeY, z } = GEOMETRY.buddy.eyes;
        const shift = [clamp(pose.look[0], -1.2, 1.2) * 0.06, clamp(pose.look[1], -1, 1) * 0.045];
        const y = eyeY + shift[1];
        const sad = Math.min(1, pose.sad);
        const blush = toward(rgb("#f6eef4"), rgb("#ff7fa8"), 0.3 + Math.min(1, pose.smile) * 0.45);

        for (const side of [-1, 1]) {
            const x = side * eyeX + shift[0];

            if (dizzy) {
                for (const lean of [-1, 1]) {
                    box(list, [0.035, 0.15, 0.02], [x, y, z], INK, DOT, lean * 0.785);
                }
            } else if (pose.smile > 0.5) {
                for (const lean of [-1, 1]) {
                    box(
                        list,
                        [0.04, 0.12, 0.02],
                        [x + lean * 0.03, y + 0.01, z],
                        INK,
                        DOT,
                        -lean * 0.8,
                    );
                }
            } else if (pose.open < 0.3 || pose.dim > 0.3) {
                box(list, [0.12, 0.028, 0.02], [x, y - 0.03, z], INK, DOT);
            } else {
                box(
                    list,
                    [0.11, 0.15 * Math.min(1.15, pose.open), 0.02],
                    [x, y - sad * 0.02, z],
                    INK,
                    DOT,
                );

                if (detail) {
                    box(
                        list,
                        [0.035, 0.035, 0.02],
                        [x - 0.022, y + 0.035, z + 0.005],
                        [1, 1, 1],
                        DOT,
                    );
                }
            }

            if (sad > 0.3) {
                box(list, [0.11, 0.025, 0.02], [x, y + 0.13, z], INK, DOT, -side * 0.45 * sad);
            }

            box(list, [0.11, 0.06, 0.02], [side * 0.28, -0.17, z - 0.005], blush, DOT);
        }

        const mouth = pose.smile > 0.5 ? [0.12, 0.06] : sad > 0.3 ? [0.08, 0.02] : [0.06, 0.025];

        box(list, [...mouth, 0.02], [shift[0] * 0.5, -0.19 - sad * 0.02, z], rgb("#4a2333"), DOT);

        if (!COVERS_TOP.has(accessory)) {
            const bulb = tone ?? palette.eyes;

            ball(
                list,
                0.2,
                [0, 0.74, 0],
                bulb.map((c) => c * (0.85 + pose.glow * 0.3)),
                GLOW + HAT,
            );
        }
    },
};

/**
 * Dynamic boxes for Om's signature accessory ("the storm and the calm"):
 * - Layered cream fur mane tufts tucked cleanly behind terminal's vents & knob (and classic/buddy pods),
 *   bristling in working Stage 2–3, flaring on Done burst, and drooping on Error.
 * - Emissive yellow-green fireflies orbiting during working/waiting, electric blue-white arcs at Stage 3,
 *   radial gold-fading scatter on Done, and subtle calm motes at idle (>= 56 px).
 */
export function omBoxes(style, om, clock, size, still) {
    const list = [];
    const detail = size >= 24;
    const full = size >= 56;
    const flare = om.flare;
    const droop = om.droop;
    const superC = om.superCharge;
    const furMain =
        superC > 0.02
            ? toward(OM_CREAM, OM_CHARGE, superC * 0.58)
            : droop > 0.1
              ? toward(OM_CREAM, OM_CREAM_SHADE, 0.5)
              : OM_CREAM;
    const furTip = superC > 0.3 ? toward(OM_CREAM, OM_FLASH, superC * 0.85) : OM_CREAM;
    const furSub = superC > 0.05 ? toward(OM_CREAM_SHADE, OM_CHARGE, superC * 0.4) : OM_CREAM_SHADE;
    const tipKind = superC > 0.6 ? GLOW : MATTE;
    const backZ = style === "terminal" ? -0.34 : -0.38;

    box(
        list,
        [0.4 + flare * 0.08, 0.2 + flare * 0.11, 0.25],
        [0, 0.54 + flare * 0.08 - droop * 0.04, backZ + 0.03 - flare * 0.04],
        furTip,
        tipKind,
    );

    for (const side of [-1, 1]) {
        box(
            list,
            [0.24 + flare * 0.05, 0.23 + flare * 0.09, 0.25],
            [
                side * (0.31 + flare * 0.06),
                0.48 + flare * 0.08 - droop * 0.05,
                backZ + 0.03 - flare * 0.03,
            ],
            furMain,
            MATTE,
            -side * (0.34 + flare * 0.2 - droop * 0.16),
        );

        if (detail) {
            box(
                list,
                [0.21 + flare * 0.05, 0.28 + flare * 0.08, 0.23],
                [
                    side * (0.47 + flare * 0.09),
                    0.26 + flare * 0.06 - droop * 0.06,
                    backZ + 0.01 - flare * 0.02,
                ],
                furMain,
                MATTE,
                -side * (0.26 + flare * 0.24 - droop * 0.18),
            );
            box(
                list,
                [0.18 + flare * 0.05, 0.25 + flare * 0.05, 0.21],
                [
                    side * (0.48 + flare * 0.08),
                    0.01 + flare * 0.03 - droop * 0.07,
                    backZ - 0.01 - flare * 0.02,
                ],
                furSub,
                MATTE,
                -side * (0.16 + flare * 0.22 - droop * 0.18),
            );
            box(
                list,
                [0.19 + flare * 0.04, 0.16, 0.2],
                [side * (0.41 + flare * 0.05), -0.21 - droop * 0.05, backZ - 0.02],
                furSub,
                MATTE,
                -side * (0.36 + flare * 0.16),
            );
        }
    }

    if (!detail || still) {
        return list;
    }

    if (om.burstT >= 0 && om.burstT < 1.1) {
        const k = om.burstT / 1.1;
        const easeOut = 1 - Math.pow(1 - k, 2.3);
        const count = full ? 8 : 4;
        const sz = (full ? 0.078 : 0.062) * (1 - k * 0.9);

        if (sz > 0.009) {
            const col = toward(k < 0.2 ? OM_FLASH : OM_FIREFLY, OM_PEACE, Math.min(1, k * 1.35));

            for (let i = 0; i < count; i++) {
                const a = (i / count) * Math.PI * 2 + 0.35 + k * 0.5;
                const r = 0.52 + easeOut * 0.64;
                const y = 0.14 + Math.sin(i * 1.9) * 0.36 + easeOut * 0.26;

                box(
                    list,
                    [sz, sz, sz],
                    [Math.cos(a) * r, y, Math.sin(a) * r * 0.68],
                    col,
                    GLOW + WORLD,
                    a,
                );
            }
        }

        if (full && om.burstPulse > 0.18) {
            const ps = 0.046 * om.burstPulse;

            for (const side of [-1, 1]) {
                box(
                    list,
                    [ps, 0.3 * om.burstPulse, ps],
                    [side * 0.48, 0.76, -0.24],
                    OM_FLASH,
                    GLOW,
                    -side * 0.38,
                );
                box(
                    list,
                    [ps * 0.9, 0.22 * om.burstPulse, ps * 0.9],
                    [side * 0.62, 0.32, backZ + 0.04],
                    OM_CHARGE,
                    GLOW,
                    -side * 0.55,
                );
            }
        }

        return list;
    }

    if (om.charge > 0.01) {
        const stage = om.charge;
        const maxBugs = full ? (stage > 2 ? 9 : stage > 1 ? 7 : 4) : stage > 1 ? 3 : 2;
        const speed = 1.65 + stage * 0.65;
        const radBase = 0.86 - Math.min(1, stage * 0.35) * 0.13;

        for (let i = 0; i < maxBugs; i++) {
            const ang = clock * speed * (i % 2 ? 1 : -0.85) + i * 1.37;
            const tiltY = Math.sin(ang + i * 0.9) * 0.36 + 0.18;
            const r = radBase + (i % 3) * 0.07;
            const pulse = 0.76 + 0.24 * Math.sin(clock * 7 + i * 2.1);
            const sz = (full ? 0.066 : 0.056) * pulse;
            const col = stage > 2.05 && i % 3 === 0 ? OM_CHARGE : OM_FIREFLY;

            box(
                list,
                [sz, sz, sz],
                [Math.cos(ang) * r, tiltY, Math.sin(ang) * r * 0.65],
                col,
                GLOW + WORLD,
                ang,
            );
        }

        if (full && stage > 2.05) {
            const phase = Math.floor(clock * 14);
            const arcCol = phase % 2 ? OM_FLASH : OM_CHARGE;

            for (let i = 0; i < 3; i++) {
                const slot = (phase + i) % 4;
                const side = slot % 2 ? 1 : -1;

                if (slot < 2) {
                    box(
                        list,
                        [0.036, 0.28, 0.036],
                        [side * 0.42, 0.72 + (i % 2) * 0.05, -0.18],
                        arcCol,
                        GLOW,
                        side * (0.58 + (phase % 3) * 0.12),
                    );
                } else {
                    box(
                        list,
                        [0.034, 0.24, 0.034],
                        [side * 0.62, 0.3 - (i % 2) * 0.14, backZ + 0.04],
                        arcCol,
                        GLOW,
                        -side * (0.42 + (phase % 3) * 0.14),
                    );
                }
            }
        } else if (full && Math.sin(clock * 5.2) > 0.84) {
            const side = Math.sin(clock * 2.7) > 0 ? 1 : -1;

            box(
                list,
                [0.044, 0.16, 0.044],
                [side * 0.45, 0.76, -0.25],
                OM_CHARGE,
                GLOW,
                -side * 0.3,
            );
        }

        return list;
    }

    if (om.waiting) {
        const count = full ? 3 : 2;

        for (let i = 0; i < count; i++) {
            const a = -0.88 + i * 0.88;
            const bob = Math.sin(clock * 1.4 + i * 2.1) * 0.04;
            const sz = 0.06;

            box(
                list,
                [sz, sz, sz],
                [
                    Math.sin(a) * 0.76,
                    0.44 + (i === 1 ? 0.26 : 0.06) + bob,
                    -0.12 - Math.cos(a) * 0.18,
                ],
                OM_FIREFLY,
                GLOW + WORLD,
            );
        }

        return list;
    }

    if (droop > 0.3 && full) {
        for (let i = 0; i < 3; i++) {
            const cyc = (clock * 1.9 + i * 0.37) % 1;

            if (cyc > 0.55) {
                continue;
            }

            const side = i % 2 ? 1 : -1;
            const sz = 0.05 * (1 - cyc / 0.55);

            box(
                list,
                [sz, sz, sz],
                [side * (0.48 + cyc * 0.22), 0.52 - cyc * 0.65, -0.15 + (i - 1) * 0.12],
                toward(OM_CHARGE, OM_AMBER, 0.45),
                GLOW + WORLD,
                cyc * 4,
            );
        }

        return list;
    }

    if (full && om.meditate > 0.5) {
        for (let i = 0; i < 3; i++) {
            const life = (clock * 0.24 + i * 0.333) % 1;
            const env = Math.sin(life * Math.PI);
            const sz = 0.04 * env;

            if (sz > 0.006) {
                const x = (i - 1) * 0.44 + Math.sin(clock * 0.8 + i * 2.1) * 0.08;
                const y = -0.05 + life * 0.98;
                const z = -0.22 - (i % 2) * 0.12;

                box(
                    list,
                    [sz, sz, sz],
                    [x, y, z],
                    toward(OM_PEACE, OM_FIREFLY, 0.22),
                    GLOW + WORLD,
                );
            }
        }
    }

    return list;
}

const RING = [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 2],
    [2, 2],
    [3, 2],
    [3, 1],
    [3, 0],
    [2, 0],
    [1, 0],
];

const GLYPHS = {
    open: ["###", "###", "###", "###"],
    blink: ["...", "...", "###", "..."],
    calmClosed: ["...", "#.#", ".#.", "..."],
    calmGaze: ["...", "...", "###", "###"],
    happy: ["...", ".#.", "#.#", "..."],
    cross: ["#.#", ".#.", "#.#", "..."],
    asleep: ["...", "...", "...", "###"],
};

function glyphOf(pose, state, calmEyes = "") {
    if (state === "asleep" || pose.dim > 0.3) {
        return GLYPHS.asleep;
    }

    if (pose.sad > 0.5) {
        return GLYPHS.cross;
    }

    if (pose.smile > 0.5) {
        return GLYPHS.happy;
    }

    if (calmEyes === "closed") {
        return GLYPHS.calmClosed;
    }

    if (calmEyes === "half") {
        return pose.open < 0.26 ? GLYPHS.calmClosed : GLYPHS.calmGaze;
    }

    return pose.open < 0.35 ? GLYPHS.blink : GLYPHS.open;
}

function led(list, state, clock, palette, tone) {
    const colors = {
        working: palette.eyes.map((c) => c * (0.65 + 0.35 * Math.sin(clock * 6))),
        waiting: Math.floor(clock * 2) % 2 ? tone : tone?.map((c) => c * 0.3),
        done: rgb("#6ee07a"),
        error: tone,
        asleep: palette.eyes.map((c) => c * 0.2),
    };

    box(
        list,
        [0.08, 0.045, 0.02],
        [0.36, -0.36, 0.46],
        colors[state] ?? palette.eyes.map((c) => c * 0.55),
        GLOW,
    );
}
