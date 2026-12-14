// Canvas2D fallback (WebGL2 unavailable, atlas allocation failure, or lost context):
// projects robot boxes, dizzy eyes, and Om's mane/fireflies/aura with model-space 3-tone matte shading.

import { DOT, GLOW, liveBoxes, MATTE, omBoxes, robotBoxes, VISOR } from "./boxes.js";
import { BASE_VIEW, frameOf, writeViewMatrix } from "./mesh.js";

const FLAT_FACES = [
    [[1, 0, 0], [4, 5, 7, 6], 0.73, 0],
    [[-1, 0, 0], [0, 2, 3, 1], 0.73, 0],
    [[0, 1, 0], [2, 3, 7, 6], 1, 0.26],
    [[0, -1, 0], [0, 4, 5, 1], 0.52, 0],
    [[0, 0, 1], [1, 5, 7, 3], 1, 0],
    [[0, 0, -1], [0, 2, 6, 4], 0.84, 0],
];

const SCRATCH_M = new Float32Array(16);

const toRgb = (rgb, scale, mixWhite, dim) => {
    const out = [0, 0, 0];

    for (let i = 0; i < 3; i++) {
        const v = Math.min(1, rgb[i] * scale + (1 - rgb[i] * scale) * mixWhite);

        out[i] = Math.round(Math.max(0, v * (1 - dim * 0.35)) * 255);
    }

    return `rgb(${out[0]} ${out[1]} ${out[2]})`;
};

const xform = (m, x, y, z) => [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
];

function fallbackBoxes(face, pose, clock, tone, omEyes) {
    const effPose = omEyes ? { ...pose, open: omEyes.open, smile: omEyes.smile } : pose;

    return [
        ...robotBoxes(
            {
                id: face.id,
                color: face.color,
                shell: face.shell,
                accessory: face.accessory,
                style: face.style,
            },
            face.displaySize >= 28,
        ),
        ...liveBoxes(face.style, effPose, {
            state: face.motion.state,
            gesture: face.motion.gesture,
            clock,
            palette: face.palette,
            tone,
            accessory: face.accessory,
            detail: face.displaySize >= 28,
            dizzy: face.dizzy,
            eyesMode: face.eyesMode,
            calmEyes: omEyes?.calmEyes ?? "",
        }),
        ...(face.accessory === "om" && face.om
            ? omBoxes(face.style, face.om, clock, face.displaySize, face.still)
            : []),
    ];
}

export function drawFallback(face, clock, yaw, pitch, roll, tone, omEyes, lightTheme = false) {
    const { canvas, context } = face;
    const pose = face.motion.pose;
    const frame = frameOf(face.style);
    const w = canvas.width;
    const h = canvas.height;
    const sx = pose.squash[0] * (1 - (face.qStretch - 1) * 0.5);
    const sy = pose.squash[1] * face.qStretch;
    const omFloat = face.accessory === "om" ? (face.om?.floatY ?? 0) : 0;
    const ty = pose.offset[1] * 1.4 + omFloat;

    writeViewMatrix(SCRATCH_M, 0, ty, roll, pitch, yaw, sx, sy, 0);

    const toScreen = (vx, vy) => [
        (vx * frame.scale + frame.offX + 1) * 0.5 * w,
        (1 - (vy * frame.scale + frame.offY)) * 0.5 * h,
    ];

    context.globalCompositeOperation = "source-over";
    context.clearRect(0, 0, w, h);

    if (face.displaySize >= 24) {
        const rise = Math.min(0.85, Math.max(-0.2, (pose.offset[1] + omFloat / 1.4) * 2.2));
        const sx0 = (frame.shadowX + 1) * 0.5 * w;
        const sy0 = (1 - frame.shadowY) * 0.5 * h;
        const rx = Math.max(2, 0.42 * frame.scale * w * 0.5 * (1 - rise * 0.55));

        context.fillStyle = `rgb(0 0 0 / ${(0.34 * Math.max(0.08, 1 - rise)).toFixed(2)})`;
        context.beginPath();
        context.ellipse(sx0, sy0, rx, rx * 0.4, 0, 0, Math.PI * 2);
        context.fill();
    }

    // Inner silhouette-hugging aura core for Canvas2D parity.
    if (face.accessory === "om" && face.displaySize >= 24 && (face.om?.haloAlpha ?? 0) > 0.01) {
        const om = face.om;
        const hCx = (frame.offX + 1) * 0.5 * w;
        const hCy = (1 - (frame.offY + (ty + 0.08) * 0.906 * frame.scale)) * 0.5 * h;
        const hr = 0.94 * Math.min(1.06, om.haloScale ?? 1) * frame.scale * w * 0.5;
        const warm = om.haloWarm;
        const alphaMul = lightTheme ? 0.58 : 1;
        const r = Math.round(
            ((lightTheme ? 0.08 : 0.28) +
                ((lightTheme ? 0.9 : 0.96) - (lightTheme ? 0.08 : 0.28)) * warm) *
                255,
        );
        const g = Math.round(
            ((lightTheme ? 0.56 : 0.78) +
                ((lightTheme ? 0.58 : 0.76) - (lightTheme ? 0.56 : 0.78)) * warm) *
                255,
        );
        const b = Math.round(
            ((lightTheme ? 0.92 : 1) +
                ((lightTheme ? 0.08 : 0.34) - (lightTheme ? 0.92 : 1)) * warm) *
                255,
        );
        const grad = context.createRadialGradient(hCx, hCy, hr * 0.05, hCx, hCy, hr);

        grad.addColorStop(
            0,
            lightTheme
                ? `rgb(${r} ${g} ${b} / ${(om.haloAlpha * 0.42 * alphaMul).toFixed(2)})`
                : `rgb(255 246 210 / ${(om.haloAlpha * 0.54).toFixed(2)})`,
        );
        grad.addColorStop(
            0.45,
            `rgb(${r} ${g} ${b} / ${(om.haloAlpha * 0.34 * alphaMul).toFixed(2)})`,
        );
        grad.addColorStop(
            0.76,
            `rgb(${r} ${g} ${b} / ${(om.haloAlpha * 0.09 * alphaMul).toFixed(2)})`,
        );
        grad.addColorStop(1, `rgb(${r} ${g} ${b} / 0)`);
        context.fillStyle = grad;
        context.beginPath();
        context.arc(hCx, hCy, hr, 0, Math.PI * 2);
        context.fill();
    }

    const dim = pose.dim;
    const boxes = fallbackBoxes(face, pose, clock, tone, omEyes);

    const drawList = [];

    for (const part of boxes) {
        const k = part.kind % 10;
        const grp = Math.floor(part.kind / 10);
        const mat = grp === 4 ? BASE_VIEW : SCRATCH_M;
        const bias =
            k === MATTE && grp === 0 && part.at[2] > 0.46
                ? 0.32
                : (k === GLOW || k === DOT) && part.at[2] > 0.3
                  ? 0.25
                  : k === VISOR && part.at[2] > 0.3
                    ? 0.1
                    : 0;

        drawList.push({
            part,
            mat,
            depth: xform(mat, part.at[0], part.at[1], part.at[2])[2] + bias,
        });
    }

    drawList.sort((a, b) => a.depth - b.depth);

    for (const item of drawList) {
        const part = item.part;
        const mat = item.mat;
        const kind = part.kind % 10;
        const [ax, ay, az] = part.at;
        const [hx, hy, hz] = [part.size[0] * 0.5, part.size[1] * 0.5, part.size[2] * 0.5];
        const cr = part.roll ? Math.cos(part.roll) : 1;
        const sr = part.roll ? Math.sin(part.roll) : 0;
        const pts = [];

        for (const sx0 of [-1, 1]) {
            for (const sy0 of [-1, 1]) {
                for (const sz0 of [-1, 1]) {
                    const lx = sx0 * hx;
                    const ly = sy0 * hy;
                    const rx = cr * lx - sr * ly;
                    const ry = sr * lx + cr * ly;
                    const [vx, vy] = xform(mat, ax + rx, ay + ry, az + sz0 * hz);

                    pts.push(toScreen(vx, vy));
                }
            }
        }

        for (const [normal, idx, scale, mixWhite] of FLAT_FACES) {
            const nz = mat[2] * normal[0] + mat[6] * normal[1] + mat[10] * normal[2];

            if (nz <= 0.01) {
                continue;
            }

            const unlit = kind === GLOW || kind === DOT || kind === VISOR;

            context.fillStyle = unlit
                ? toRgb(part.color, 1, 0, kind === GLOW ? dim * 0.4 : dim)
                : toRgb(part.color, scale, mixWhite, dim);
            context.beginPath();
            context.moveTo(pts[idx[0]][0], pts[idx[0]][1]);
            context.lineTo(pts[idx[1]][0], pts[idx[1]][1]);
            context.lineTo(pts[idx[2]][0], pts[idx[2]][1]);
            context.lineTo(pts[idx[3]][0], pts[idx[3]][1]);
            context.closePath();
            context.fill();

            if (!unlit && face.displaySize >= 28) {
                context.strokeStyle = toRgb(part.color, scale, Math.min(1, mixWhite + 0.14), dim);
                context.lineWidth = Math.max(0.7, w * 0.008);
                context.lineJoin = "round";
                context.stroke();
            }
        }
    }
}
