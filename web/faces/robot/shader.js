// WebGL2 GLSL ES 3.00 shaders for isometric voxel robots:
// 1. SHADOW_VS/FS: soft ground shadows + Om's silhouette-hugging inner aura (tile-clipped, light/dark theme aware).
// 2. BOX_VS/FS: instanced 44-tri chamfered boxes + analytic SDF classic visor/eyes/spirals (tile-clipped).

export const MAX_SLOTS = 32;

const SLOT_BLOCK = `
struct Slot {
    mat4 view;
    mat4 neckView;
    vec4 tile;      // (scaleX, scaleY, offX, offY) composed with ortho frame
    vec4 liftPose;  // (podLift, hatLift, glow, dim)
    vec4 eyePose;   // (open, smile, sad, cssSize)
    vec4 eyeLook;   // (lookX, lookY, eyeMode, bevelScale)
    vec4 eyeColor;  // (r, g, b, clock)
    vec4 glowColor; // (r, g, b, flags: bit0=scanline, bit1=whiteShell, bit2=omWarmRim, bit3=omStormRim, bit4=lightMode)
    vec4 clip;      // tile clip rect in atlas NDC (x0, y0, x1, y1)
};
layout(std140) uniform RobotSlots {
    Slot u_slots[${MAX_SLOTS}];
};`;

export const SHADOW_VS = `#version 300 es
layout(location=0) in vec4 i_rect;   // (cx, cy, rx, ry) in NDC
layout(location=1) in vec4 i_style;  // (alpha, mode: 0=shadow 2=omAura 3=omAuraShimmer 4=lightAura 5=lightShimmer, warm, clock)
layout(location=2) in vec4 i_clip;   // tile NDC clip rect (x0, y0, x1, y1)
out vec2 v_uv;
out vec4 v_style;
out vec2 v_ndc;
flat out vec4 v_clip;
void main() {
    vec2 c = vec2((gl_VertexID & 1) * 2 - 1, (gl_VertexID >> 1) * 2 - 1);
    v_uv = c;
    v_style = i_style;
    v_clip = i_clip;
    vec2 p = i_rect.xy + c * i_rect.zw;
    v_ndc = p;
    gl_Position = vec4(p, 0.99, 1.0);
}`;

export const SHADOW_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
in vec4 v_style;
in vec2 v_ndc;
out vec4 outColor;
flat in vec4 v_clip;
void main() {
    if (v_ndc.x < v_clip.x || v_ndc.x > v_clip.z || v_ndc.y < v_clip.y || v_ndc.y > v_clip.w) discard;
    float r2 = dot(v_uv, v_uv);
    if (r2 >= 1.0) discard;
    float r = sqrt(r2);
    float mode = v_style.y;
    if (mode > 1.5) {
        vec2 p = v_uv;
        float t = v_style.w;
        float warm = v_style.z;
        bool lightTheme = mode > 3.5;
        bool animated = (mode > 2.5 && mode < 3.5) || mode > 4.5;
        float shimmer = animated
            ? 1.0 + mix(0.16, 0.07, warm) * sin(p.y * mix(9.5, 5.2, warm) - t * mix(6.2, 1.7, warm) + sin(p.x * 5.0) * 0.8) * smoothstep(0.15, 0.72, r)
            : 1.0;
        vec2 dHead = vec2(p.x * 0.92, (p.y + 0.04) * 0.95);
        vec2 dCrown = vec2(p.x * 1.08, (p.y - 0.24) * 0.95);
        vec2 dHornL = (p - vec2(-0.30, 0.34)) * vec2(1.24, 1.14);
        vec2 dHornR = (p - vec2(0.24, 0.38)) * vec2(1.28, 1.18);
        float field = (
            exp(-dot(dHead, dHead) * 2.5) * 0.95 +
            exp(-dot(dCrown, dCrown) * 3.0) * 0.72 +
            exp(-dot(dHornL, dHornL) * 4.2) * 0.56 +
            exp(-dot(dHornR, dHornR) * 4.4) * 0.52
        ) * shimmer;
        float edgeFade = smoothstep(0.98, 0.46, r);
        float a = clamp(field * edgeFade * v_style.x, 0.0, 0.95);
        vec3 stormOuter = lightTheme ? vec3(0.08, 0.56, 0.92) : vec3(0.24, 0.76, 1.0);
        vec3 stormCore = lightTheme ? vec3(0.26, 0.78, 1.0) : vec3(0.88, 0.99, 1.0);
        vec3 calmOuter = lightTheme ? vec3(0.90, 0.58, 0.08) : vec3(0.96, 0.74, 0.32);
        vec3 calmCore = lightTheme ? vec3(0.98, 0.78, 0.26) : vec3(1.0, 0.95, 0.76);
        vec3 outerCol = mix(stormOuter, calmOuter, warm);
        vec3 coreCol = mix(stormCore, calmCore, warm);
        vec3 col = mix(outerCol, coreCol, clamp(field * 0.58, 0.0, 1.0));
        outColor = vec4(col * a, a);
        return;
    }
    float a = (1.0 - smoothstep(0.08, 1.0, r)) * v_style.x;
    outColor = vec4(0.0, 0.0, 0.0, a);
}`;

export const BOX_VS = `#version 300 es
layout(location=0) in vec3 a_sign;
layout(location=1) in vec3 a_normal;
layout(location=2) in vec4 i_atBevel;
layout(location=3) in vec4 i_sizeSlot;
layout(location=4) in vec4 i_color;
layout(location=5) in float i_kind;
${SLOT_BLOCK}
out vec3 v_local;
out vec3 v_half;
out vec3 v_modelN;
out vec3 v_viewN;
out vec3 v_color;
out vec2 v_worldXY;
out vec2 v_ndc;
flat out int v_slot;
flat out float v_kind;
flat out vec2 v_glowDim;

void main() {
    int slot = int(i_sizeSlot.w + 0.5);
    vec3 halfSize = i_sizeSlot.xyz * 0.5;
    float minH = min(halfSize.x, min(halfSize.y, halfSize.z));
    float r = min(i_atBevel.w * u_slots[slot].eyeLook.w, minH * 0.48);
    vec3 local = a_sign * max(halfSize - r, vec3(0.0)) + a_normal * r;

    float roll = i_color.a;
    vec3 rolled = local;
    vec3 n = a_normal;
    if (abs(roll) > 0.0001) {
        float c = cos(roll), s = sin(roll);
        rolled = vec3(c * local.x - s * local.y, s * local.x + c * local.y, local.z);
        n = vec3(c * a_normal.x - s * a_normal.y, s * a_normal.x + c * a_normal.y, a_normal.z);
    }

    vec4 lp = u_slots[slot].liftPose;
    float group = floor(i_kind / 10.0);
    float lift = group == 2.0 ? lp.x : group == 3.0 ? lp.y : 0.0;
    vec3 world = rolled + i_atBevel.xyz + vec3(0.0, lift, 0.0);
    const mat4 BASE_VIEW_MAT = mat4(
        0.8660254,  0.2113091, -0.4531539, 0.0,
        0.0,        0.9063078,  0.4226183, 0.0,
        0.5,       -0.3659982,  0.7848856, 0.0,
        0.0,        0.0,        0.0,       1.0
    );
    mat4 view = group == 4.0 ? BASE_VIEW_MAT : group == 1.0 ? u_slots[slot].neckView : u_slots[slot].view;
    vec4 vp = view * vec4(world, 1.0);
    vec4 tile = u_slots[slot].tile;

    v_local = local;
    v_half = halfSize;
    v_modelN = n;
    v_viewN = normalize(mat3(view) * n);
    v_color = i_color.rgb;
    v_worldXY = world.xy;
    v_slot = slot;
    v_kind = mod(i_kind, 10.0);
    v_glowDim = lp.zw;
    vec2 ndc = vp.xy * tile.xy + tile.zw;
    v_ndc = ndc;
    gl_Position = vec4(ndc, -vp.z * 0.25, 1.0);
}`;

export const BOX_FS = `#version 300 es
precision highp float;
${SLOT_BLOCK}
in vec3 v_local;
in vec3 v_half;
in vec3 v_modelN;
in vec3 v_viewN;
in vec3 v_color;
in vec2 v_worldXY;
in vec2 v_ndc;
flat in int v_slot;
flat in float v_kind;
flat in vec2 v_glowDim;
out vec4 outColor;

mat2 rot2(float a) {
    float c = cos(a), s = sin(a);
    return mat2(c, s, -s, c);
}

float sdRoundBox2D(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float spiralEye(vec2 e, float t, float side, float aa2d) {
    float r = length(e);
    float s = r / 0.034 - side * atan(e.y, e.x) / 6.2831853 + t * 1.65;
    return max(abs(fract(s) - 0.5) * 0.034 - max(0.0085, aa2d * 0.62), r - 0.102);
}

float eyeShape(vec2 e, vec2 half_, float side, float openLvl, float smile, float sad, float aa2d) {
    float tiltAngle = -side * sad * 0.48;
    if (abs(tiltAngle) > 0.005) e = rot2(tiltAngle) * e;
    float op = max(openLvl, 0.09);
    vec2 sz = vec2(max(half_.x, aa2d * 0.62), max(half_.y * op, aa2d * 0.58));
    float bar = sdRoundBox2D(e, sz, min(sz.x, sz.y) * 0.82);
    if (smile <= 0.01) return bar;
    vec2 a = e + vec2(0.0, 0.032);
    float r = 0.072;
    float w = max(0.024, aa2d * 0.62);
    float arch = abs(length(a) - r) - w;
    if (a.y < 0.0) arch = max(arch, length(vec2(abs(a.x) - r, a.y)) - w);
    return mix(bar, arch, smile);
}

void main() {
    vec4 clip = u_slots[v_slot].clip;
    if (v_ndc.x < clip.x || v_ndc.x > clip.z || v_ndc.y < clip.y || v_ndc.y > clip.w) discard;

    float glow = v_glowDim.x;
    float dim = v_glowDim.y;

    if (v_kind > 3.5 && v_kind < 4.5) {
        vec3 an = abs(v_modelN);
        vec2 p = an.y > 0.5 ? v_local.xz / v_half.xz : an.x > 0.5 ? v_local.zy / v_half.zy : v_local.xy / v_half.xy;
        float d = length(p) - 1.0;
        float fw = max(fwidth(d), 0.04);
        float a = 1.0 - smoothstep(-fw * 0.5, fw * 0.5, d);
        if (a < 0.02) discard;
        outColor = vec4(v_color * (1.0 - dim * 0.3) * a, a);
        return;
    }

    if (v_kind > 1.5 && v_kind < 2.5) {
        outColor = vec4(min(vec3(1.0), v_color * (1.06 + glow * 0.35) * (1.0 - dim * 0.35)), 1.0);
        return;
    }

    if (v_kind > 2.5 && v_kind < 3.5) {
        vec2 shift = clamp(u_slots[v_slot].eyeLook.xy, -1.0, 1.0) * vec2(0.06, 0.045);
        vec2 d1 = (v_worldXY - (vec2(-0.14, -0.02) + shift)) * vec2(6.5, 4.5);
        vec2 d2 = (v_worldXY - (vec2(0.14, -0.02) + shift)) * vec2(6.5, 4.5);
        float spill = exp(-dot(d1, d1)) + exp(-dot(d2, d2));
        vec4 glowCol = u_slots[v_slot].glowColor;
        vec3 col = v_color + mix(u_slots[v_slot].eyeColor.rgb, glowCol.rgb, clamp(glow, 0.0, 1.0)) * spill * (0.18 + glow * 0.32);
        col += vec3(0.045) * smoothstep(0.035, 0.0, abs(v_local.x * 0.55 + v_local.y - v_half.y * 0.45));
        if (mod(glowCol.w, 2.0) > 0.5) col *= 0.82 + 0.18 * step(0.5, fract(v_local.y * 42.0));
        outColor = vec4(col * (1.0 - dim * 0.4), 1.0);
        return;
    }

    vec3 base = v_color;
    vec3 n = normalize(v_modelN);
    float wTop = smoothstep(0.30, 0.72, n.y);
    float wFront = smoothstep(0.30, 0.72, n.z) * (1.0 - wTop);
    float wBack = smoothstep(0.30, 0.72, -n.z) * (1.0 - wTop);
    float wBot = smoothstep(0.35, 0.75, -n.y);

    vec3 col = mix(base * 0.73, base, wFront);
    col = mix(col, base * 0.84, wBack);
    col = mix(col, mix(base, vec3(1.0), 0.26), wTop);
    col = mix(col, base * 0.52, wBot * 0.6);

    float lumaBase = dot(base, vec3(0.299, 0.587, 0.114));
    float edge = 1.0 - max(abs(n.x), max(abs(n.y), abs(n.z)));
    float chamfer = smoothstep(0.05, 0.25, edge) * smoothstep(-0.22, 0.48, n.y + n.z * 0.6);
    col += chamfer * mix(0.30, 0.12, lumaBase) * mix(vec3(1.0), base, 0.25);

    int slotFlags = int(u_slots[v_slot].glowColor.w + 0.5);
    float r1 = 1.0 - abs(v_viewN.z);
    // Subtle dark silhouette edge on light themes so white shells never wash into pale grounds.
    if ((slotFlags & 16) != 0 && lumaBase > 0.78) {
        col -= (r1 * r1) * 0.16;
    } else {
        col += (r1 * r1 * r1) * 0.13 * (1.0 - lumaBase);
    }

    if ((slotFlags & 12) != 0) {
        bool storm = (slotFlags & 8) != 0;
        vec3 auraRim = storm ? vec3(0.62, 0.94, 1.0) : vec3(1.0, 0.84, 0.42);
        col += auraRim * (r1 * r1) * (storm ? 0.40 : 0.26);
    }

    if (v_kind > 4.5 && n.z > 0.55 && v_local.z > 0.34) {
        vec4 eyePose = u_slots[v_slot].eyePose;
        vec4 eyeLook = u_slots[v_slot].eyeLook;
        vec4 eyeCol = u_slots[v_slot].eyeColor;
        vec4 glowCol = u_slots[v_slot].glowColor;

        vec2 v = v_local.xy - vec2(0.0, -0.045);
        float aa2d = max(fwidth(v.x), fwidth(v.y)) * 1.12;
        float visorD = sdRoundBox2D(v, vec2(0.36, 0.23), 0.055);
        float inVisor = 1.0 - smoothstep(-aa2d, aa2d, visorD);

        if (inVisor > 0.002) {
            vec3 glass = vec3(0.082, 0.075, 0.114);
            glass *= 1.0 - 0.36 * smoothstep(-0.045, 0.0, visorD);
            glass *= 1.0 - 0.28 * smoothstep(0.11, 0.21, v.y);
            if (eyePose.w >= 28.0) {
                glass += (1.0 - smoothstep(0.0, 0.034, abs(v.x * 0.55 + v.y - 0.055))) * 0.055;
            }

            float mode = eyeLook.z;
            float eyeX = 0.112;
            vec2 eyeHalf = mode > 1.5
                ? vec2(0.046)
                : mode > 0.5
                  ? vec2(0.052, 0.092)
                  : vec2(0.036, 0.102);
            vec2 shift = clamp(eyeLook.xy, -1.1, 1.1) * vec2(0.068, 0.046);
            float le = mode > 2.5
                ? spiralEye(v + vec2(eyeX, 0.0), eyeCol.w, 1.0, aa2d)
                : eyeShape(v - shift + vec2(eyeX, 0.0), eyeHalf, 1.0, eyePose.x, eyePose.y, eyePose.z, aa2d);
            float re = mode > 2.5
                ? spiralEye(v - vec2(eyeX, 0.0), eyeCol.w, -1.0, aa2d)
                : eyeShape(v - shift - vec2(eyeX, 0.0), eyeHalf, -1.0, eyePose.x, eyePose.y, eyePose.z, aa2d);
            float eyesD = min(le, re);
            float eyeMask = 1.0 - smoothstep(-aa2d, aa2d, eyesD);

            float pulse = 0.82 + 0.18 * sin(eyeCol.w * 3.0);
            vec3 coreCol = mix(eyeCol.rgb, mix(glowCol.rgb, vec3(1.0), 0.45), glow * 0.55);
            vec3 spillCol = mix(eyeCol.rgb, glowCol.rgb, clamp(glow * 1.2, 0.0, 1.0));
            float spill = exp(-max(eyesD, 0.0) * 24.0) * (0.30 + 0.55 * glow * pulse);

            col = mix(col, mix(glass + spillCol * spill, coreCol, eyeMask), inVisor);
        }
    }

    if (dim > 0.005) {
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(col, vec3(luma) * 0.72, dim);
    }
    outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
