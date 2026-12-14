// Constant-radius chamfered box mesh (24 vertices, 44 triangles) and allocation-free 4x4 matrix math.

import { robotBoxes, styleOf } from "./boxes.js";

const DEG = Math.PI / 180;

export const BASE_YAW = 30 * DEG;
export const BASE_PITCH = 25 * DEG;

/** Watertight 24-vertex, 44-triangle chamfered box with verified CCW outward winding. */
export function chamferBoxMesh() {
    const verts = new Float32Array(144);
    const ref = [];

    for (let o = 0; o < 8; o++) {
        const s = [o & 1 ? 1 : -1, o & 2 ? 1 : -1, o & 4 ? 1 : -1];

        for (let a = 0; a < 3; a++) {
            const v = o * 3 + a;
            const n = [0, 0, 0];

            n[a] = s[a];
            verts.set([s[0], s[1], s[2], n[0], n[1], n[2]], v * 6);
            ref[v] = [s[0] * 0.4 + n[0] * 0.1, s[1] * 0.4 + n[1] * 0.1, s[2] * 0.4 + n[2] * 0.1];
        }
    }

    const idx = [];

    const tri = (a, b, c, out) => {
        const [ax, ay, az] = ref[a];
        const [bx, by, bz] = ref[b];
        const [cx, cy, cz] = ref[c];
        const ux = bx - ax;
        const uy = by - ay;
        const uz = bz - az;
        const vx = cx - ax;
        const vy = cy - ay;
        const vz = cz - az;
        const dot =
            (uy * vz - uz * vy) * out[0] +
            (uz * vx - ux * vz) * out[1] +
            (ux * vy - uy * vx) * out[2];

        idx.push(...(dot >= 0 ? [a, b, c] : [a, c, b]));
    };

    const oct = (x, y, z) => (x > 0 ? 1 : 0) | (y > 0 ? 2 : 0) | (z > 0 ? 4 : 0);

    for (let a = 0; a < 3; a++) {
        const u = (a + 1) % 3;
        const v = (a + 2) % 3;

        for (const s of [-1, 1]) {
            const out = [0, 0, 0];

            out[a] = s;
            const q = [
                [-1, -1],
                [1, -1],
                [1, 1],
                [-1, 1],
            ].map(([su, sv]) => {
                const c = [0, 0, 0];

                c[a] = s;
                c[u] = su;
                c[v] = sv;

                return oct(c[0], c[1], c[2]) * 3 + a;
            });

            tri(q[0], q[1], q[2], out);
            tri(q[0], q[2], q[3], out);
        }
    }

    for (const [a, b, c] of [
        [0, 1, 2],
        [0, 2, 1],
        [1, 2, 0],
    ]) {
        for (const sa of [-1, 1]) {
            for (const sb of [-1, 1]) {
                const out = [0, 0, 0];
                const p0 = [0, 0, 0];
                const p1 = [0, 0, 0];

                out[a] = p0[a] = p1[a] = sa;
                out[b] = p0[b] = p1[b] = sb;
                p0[c] = -1;
                p1[c] = 1;
                const o0 = oct(...p0);
                const o1 = oct(...p1);

                tri(o0 * 3 + a, o1 * 3 + a, o1 * 3 + b, out);
                tri(o0 * 3 + a, o1 * 3 + b, o0 * 3 + b, out);
            }
        }
    }

    for (let o = 0; o < 8; o++) {
        tri(o * 3, o * 3 + 1, o * 3 + 2, [o & 1 ? 1 : -1, o & 2 ? 1 : -1, o & 4 ? 1 : -1]);
    }

    return { vertices: verts, indices: new Uint16Array(idx) };
}

const CX = Math.cos(BASE_PITCH);
const SX = Math.sin(BASE_PITCH);
const CY = Math.cos(BASE_YAW);
const SY = Math.sin(BASE_YAW);

export const BASE_VIEW = new Float32Array([
    CY,
    SX * SY,
    -CX * SY,
    0,
    0,
    CX,
    SX,
    0,
    SY,
    -SX * CY,
    CX * CY,
    0,
    0,
    0,
    0,
    1,
]);

/** Writes `BASE_VIEW * T(tx, ty, 0) * Rz(-roll) * Rx(-pitch) * Ry(yaw) * S(sx, sy, sx)` in-place. */
export function writeViewMatrix(out, off, ty, roll, pitch, yaw, sx, sy, tx = 0) {
    const cz = Math.cos(-roll);
    const sz = Math.sin(-roll);
    const cx = Math.cos(-pitch);
    const sxp = Math.sin(-pitch);
    const cy = Math.cos(yaw);
    const syw = Math.sin(yaw);
    const a10 = sxp * syw;
    const a12 = -sxp * cy;
    const m00 = (cz * cy - sz * a10) * sx;
    const m10 = (sz * cy + cz * a10) * sx;
    const m20 = -cx * syw * sx;
    const m01 = -sz * cx * sy;
    const m11 = cz * cx * sy;
    const m21 = sxp * sy;
    const m02 = (cz * syw - sz * a12) * sx;
    const m12 = (sz * syw + cz * a12) * sx;
    const m22 = cx * cy * sx;
    const b0 = BASE_VIEW[0];
    const b1 = BASE_VIEW[1];
    const b2 = BASE_VIEW[2];
    const b5 = BASE_VIEW[5];
    const b6 = BASE_VIEW[6];
    const b8 = BASE_VIEW[8];
    const b9 = BASE_VIEW[9];
    const b10 = BASE_VIEW[10];

    out[off] = b0 * m00 + b8 * m20;
    out[off + 1] = b1 * m00 + b5 * m10 + b9 * m20;
    out[off + 2] = b2 * m00 + b6 * m10 + b10 * m20;
    out[off + 3] = 0;
    out[off + 4] = b0 * m01 + b8 * m21;
    out[off + 5] = b1 * m01 + b5 * m11 + b9 * m21;
    out[off + 6] = b2 * m01 + b6 * m11 + b10 * m21;
    out[off + 7] = 0;
    out[off + 8] = b0 * m02 + b8 * m22;
    out[off + 9] = b1 * m02 + b5 * m12 + b9 * m22;
    out[off + 10] = b2 * m02 + b6 * m12 + b10 * m22;
    out[off + 11] = 0;
    out[off + 12] = b0 * tx;
    out[off + 13] = b1 * tx + b5 * ty;
    out[off + 14] = b2 * tx + b6 * ty;
    out[off + 15] = 1;
}

const FRAMES = new Map();

/** Orthographic framing for a style: keeps every robot centered with room for hops and hats. */
export function frameOf(style) {
    const key = style === "terminal" || style === "buddy" ? style : "classic";

    if (!FRAMES.has(key)) {
        const ground = styleOf(key).ground;
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;

        const inc = (x, y, z) => {
            const vx = BASE_VIEW[0] * x + BASE_VIEW[8] * z;
            const vy = BASE_VIEW[1] * x + BASE_VIEW[5] * y + BASE_VIEW[9] * z;

            if (vx < minX) {
                minX = vx;
            }

            if (vx > maxX) {
                maxX = vx;
            }

            if (vy < minY) {
                minY = vy;
            }

            if (vy > maxY) {
                maxY = vy;
            }
        };

        for (const p of robotBoxes({ color: "#888888", style: key })) {
            const [ax, ay, az] = p.at;
            const [hx, hy, hz] = [p.size[0] * 0.5, p.size[1] * 0.5, p.size[2] * 0.5];

            for (const sx of [-1, 1]) {
                for (const sy of [-1, 1]) {
                    for (const sz of [-1, 1]) {
                        inc(ax + sx * hx, ay + sy * hy, az + sz * hz);
                    }
                }
            }
        }

        for (const sx of [-0.4, 0.4]) {
            for (const sz of [-0.4, 0.4]) {
                inc(sx, ground, sz);
            }
        }

        const half = Math.max(maxX - minX, (maxY - minY) / 0.88) / 2 / 0.78;
        const scale = 1 / half;
        const offX = -((minX + maxX) / 2) * scale;
        const offY = -((minY + maxY) / 2 + half * 0.1) * scale;

        FRAMES.set(key, {
            scale,
            offX,
            offY,
            shadowX: offX,
            shadowY: BASE_VIEW[5] * ground * scale + offY,
        });
    }

    return FRAMES.get(key);
}
