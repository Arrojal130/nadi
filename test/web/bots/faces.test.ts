// Bot faces (web/faces/): each id gives its own steady face, palettes stay readable, every body shape stays in its box
// and holds its eyes,
// the motion blinks, looks around and spins at work, celebrates finished work once, and sleeps, and the SVG fallback draws the same face.
import assert from "node:assert/strict";
import { test } from "node:test";

type Rgb = [number, number, number];
type Traits = {
    seed: number;
    skin: string;
    eyes: string;
    shape: string;
    center: number;
    eyeHeight: number;
    eyeGap: number;
    nose: number[];
    roundness: number;
    aspect: number;
    palette: { base: Rgb; light: Rgb; dark: Rgb; eye: Rgb; glow: Rgb };
};
type Pose = {
    open: number;
    smile: number;
    sad: number;
    dim: number;
    offset: number[];
    squash: number[];
    tilt: number;
    look: [number, number];
};
type Motion = {
    state: string;
    gesture: string | undefined;
    setState: (state: string, now?: number) => void;
    step: (now: number, dt: number, pointer?: [number, number]) => Pose;
};
type Params = {
    SKINS: string[];
    EYES: string[];
    SHAPES: string[];
    STATES: string[];
    hashOf: (text: string) => number;
    traitsOf: (id: string, overrides?: Record<string, unknown>) => Traits;
    paletteOf: (color: string | undefined, seed?: number) => Traits["palette"];
    bodyRadius: (traits: Traits, theta: number, time?: number, ripple?: number) => number;
    shapeRadius: (shape: string, theta: number, roundness?: number) => number;
};
type MotionModule = {
    DONE_SECONDS: number;
    SPIN_SECONDS: number;
    createMotion: (traits: Traits, options?: { reducedMotion?: boolean }) => Motion;
};
type Svg = {
    faceSvg: (traits: Traits, state?: string) => string;
    bodyPath: (traits: Traits) => string;
};

const load = async <T>(path: string) => (await import(new URL(path, import.meta.url).href)) as T;
const params = await load<Params>("../../../web/faces/params.js");
const motion = await load<MotionModule>("../../../web/faces/motion.js");
const svg = await load<Svg>("../../../web/faces/svg.js");

/** Steps a motion for `seconds` at 30 frames a second, from `start`, returning every pose's eye openness. */
function run(face: Motion, start: number, seconds: number): number[] {
    const opens: number[] = [];

    for (let frame = 0; frame < seconds * 30; frame++) {
        opens.push(face.step(start + frame / 30, 1 / 30).open);
    }

    return opens;
}

test("the same id always gives the same face, and different ids give different faces", () => {
    assert.equal(params.hashOf("Om"), params.hashOf("Om"));
    assert.deepEqual(params.traitsOf("Om"), params.traitsOf("Om"));

    const looks = new Set(
        Array.from({ length: 60 }, (_, index) => {
            const traits = params.traitsOf(`bot-${index}`);

            return `${traits.skin}/${traits.eyes}/${traits.shape}/${traits.roundness.toFixed(1)}/${traits.aspect.toFixed(2)}`;
        }),
    );

    assert.ok(looks.size >= 50, `only ${String(looks.size)} distinct looks in 60 bots`);
});

test("the owner's picks win over the id's, and unknown picks are ignored", () => {
    const picked = params.traitsOf("Scout", { skin: "pixel", eyes: "visor" });

    assert.equal(picked.skin, "pixel");
    assert.equal(picked.eyes, "visor");
    assert.ok(picked.roundness > 3, "visors sit on squarer bodies");

    const odd = params.traitsOf("Scout", { skin: "plaid", eyes: "lasers", shape: "teapot" });

    assert.ok(params.SKINS.includes(odd.skin));
    assert.ok(params.EYES.includes(odd.eyes));
    assert.ok(params.SHAPES.includes(odd.shape));
});

test("a picked shape changes the body only: the rest of the face stays the one from its id", () => {
    const own = params.traitsOf("Scout");
    const other = params.traitsOf("Scout", { shape: own.shape === "cat" ? "dog" : "cat" });

    // The ripples' strength is the shape's (built shapes ripple less); the rest is the id's.
    const kept = (traits: Traits) => {
        const {
            shape: _s,
            center: _c,
            eyeHeight: _h,
            eyeGap: _g,
            nose: _n,
            wobble,
            ...rest
        } = traits as Traits & {
            wobble: { amplitude: number; phase: number }[];
        };

        return { ...rest, phases: wobble.map((wave) => wave.phase) };
    };

    assert.deepEqual(kept(other), kept(own));
    // A blob is the superellipse faces always had.
    const blob = params.traitsOf("Scout", { shape: "blob" });

    assert.equal(
        params.shapeRadius("blob", 0.3, blob.roundness),
        params.shapeRadius("unknown", 0.3, blob.roundness),
    );
});

test("bots get many shapes from their ids, and robots only built ones", () => {
    const shapes = new Set(
        Array.from({ length: 200 }, (_, index) => params.traitsOf(`bot-${index}`).shape),
    );

    assert.ok(shapes.size >= 12, `only ${String(shapes.size)} shapes in 200 bots`);

    for (let index = 0; index < 100; index++) {
        const robot = params.traitsOf(`robot-${index}`, { eyes: "visor" });

        assert.ok(
            ["blob", "rectangle", "hexagon", "octagon", "pentagon", "diamond"].includes(
                robot.shape,
            ),
            robot.shape,
        );
    }
});

test("every shape stays inside the face's box, is drawn around its eyes, and has its own outline", () => {
    const outlines = new Set<string>();

    for (const shape of params.SHAPES) {
        outlines.add(
            Array.from({ length: 36 }, (_, step) =>
                params.shapeRadius(shape, (step / 36) * Math.PI * 2).toFixed(3),
            ).join(),
        );

        for (let index = 0; index < 30; index++) {
            const traits = params.traitsOf(`${shape}-${index}`, { shape });

            for (let step = 0; step < 360; step++) {
                const theta = (step / 360) * Math.PI * 2;
                const radius = params.bodyRadius(traits, theta, step / 7, 1.6);
                // In the shader's view, which spans -0.8…0.8 with the body's middle at -0.04.
                const x = Math.cos(theta) * radius;
                const y = -0.04 + traits.center + Math.sin(theta) * radius;

                assert.ok(
                    Number.isFinite(radius) && radius > 0.25,
                    `${shape} radius ${String(radius)}`,
                );
                assert.ok(
                    Math.abs(x) < 0.8 && y < 0.8 && y > -0.8,
                    `${shape} at ${x.toFixed(2)}, ${y.toFixed(2)}`,
                );
            }

            // The middle of each eye, and of the nose, is well inside the body.
            const gap = traits.eyeGap * Math.min(traits.aspect, 1.05);
            const marks: [number, number][] = [
                [-gap, traits.eyeHeight],
                [gap, traits.eyeHeight],
                [0, traits.eyeHeight - (traits.nose[2] ?? 0)],
            ];

            for (const [x, height] of marks) {
                const y = height - traits.center;
                const inside = params.bodyRadius(traits, Math.atan2(y, x)) - Math.hypot(x, y);

                assert.ok(inside > 0.07, `${shape}: a mark only ${inside.toFixed(3)} inside`);
            }
        }
    }

    assert.equal(outlines.size, params.SHAPES.length, "no two shapes alike");
});

test("palettes stay in range and readable, whatever the color", () => {
    const luma = ([r, g, b]: Rgb) => 0.299 * r + 0.587 * g + 0.114 * b;

    for (const color of [
        "#000000",
        "#ffffff",
        "#ff0000",
        "#7aa2f7",
        "#abc",
        "not a color",
        undefined,
    ]) {
        const palette = params.paletteOf(color, 3);

        for (const tone of Object.values(palette)) {
            assert.equal(tone.length, 3);
            assert.ok(
                tone.every((channel) => channel >= 0 && channel <= 1),
                String(color),
            );
        }

        assert.ok(luma(palette.eye) < luma(palette.base) - 0.15, `eyes read on ${String(color)}`);
        assert.ok(luma(palette.light) > luma(palette.dark), `light over dark on ${String(color)}`);
    }
});

test("a blob stays inside its box at every angle and moment", () => {
    for (let index = 0; index < 40; index++) {
        const traits = params.traitsOf(`shape-${index}`, { shape: "blob" });

        for (let step = 0; step < 72; step++) {
            const theta = (step / 72) * Math.PI * 2;

            for (const time of [0, 3.7, 50]) {
                const radius = params.bodyRadius(traits, theta, time, 1.6);

                assert.ok(radius > 0.35 && radius < 0.8, `radius ${String(radius)}`);
            }
        }
    }
});

test("an idle face blinks now and then, and keeps its eyes open in between", () => {
    const face = motion.createMotion(params.traitsOf("Blinker"));
    const opens = run(face, 0, 30);
    const closed = opens.filter((open) => open < 0.3).length;

    assert.ok(closed > 0, "it blinked");
    assert.ok(closed < opens.length * 0.1, "but mostly its eyes are open");
    assert.ok(opens.every((open) => Number.isFinite(open) && open >= 0 && open <= 1.2));
});

test("finished work is celebrated once, then the face is idle again", () => {
    const face = motion.createMotion(params.traitsOf("Worker"));

    face.setState("working", 0);
    run(face, 0, 2);
    face.setState("idle", 2);
    assert.equal(face.state, "done");

    const smiles = Array.from(
        { length: 20 },
        (_, frame) => face.step(2 + frame / 30, 1 / 30).smile,
    );

    assert.ok(smiles.at(-1)! > 0.5, "it smiles");
    run(face, 3, motion.DONE_SECONDS + 1);
    assert.equal(face.state, "idle");

    // Idle after idle, or after an error, is not a celebration.
    face.setState("error", 10);
    face.setState("idle", 11);
    assert.equal(face.state, "idle");
});

test("at work a face reads, looks around, thinks, and spins, and a spin ends where it began", () => {
    const face = motion.createMotion(params.traitsOf("Worker"));
    const gestures = new Set<string>();
    // Read through a call: an assertion on the getter would narrow it for the rest of the test.
    const gesture = () => face.gesture;
    let turned = 0;

    face.setState("working", 0);
    assert.equal(gesture(), "look", "work begins with a look around");

    for (let frame = 0; frame < 120 * 30; frame++) {
        const pose = face.step(frame / 30, 1 / 30);

        gestures.add(gesture()!);
        turned = Math.max(turned, Math.abs(pose.tilt));
        assert.ok(Math.abs(pose.look[0]) <= 1 && Math.abs(pose.look[1]) <= 1, "eyes stay in");

        if (gesture() !== "spin") {
            assert.ok(Math.abs(pose.tilt) < 0.3, "only a spin turns it far");
        }
    }

    assert.deepEqual([...gestures].sort(), ["look", "scan", "spin", "think"]);
    assert.ok(turned > Math.PI, "it spun");

    // Cut short mid-spin, it turns on to a whole turn and stands upright.
    let now = 120;

    while (gesture() !== "spin") {
        now += 1 / 30;
        face.step(now, 1 / 30);
    }

    for (const end = now + motion.SPIN_SECONDS / 2; now < end; now += 1 / 30) {
        face.step(now, 1 / 30);
    }

    assert.ok(Math.abs(face.step(now, 1 / 30).tilt) > 1, "mid-spin");
    face.setState("waiting", now);

    let pose = face.step(now, 1 / 30);

    for (let frame = 0; frame < 60; frame++) {
        pose = face.step(now + frame / 30, 1 / 30);
    }

    assert.equal(gesture(), undefined);
    assert.ok(Math.abs(pose.tilt) < 0.05, `upright again (${String(pose.tilt)})`);
});

test("asleep, the eyes close and the face dims; upset, the eyes droop", () => {
    const sleeper = motion.createMotion(params.traitsOf("Sleeper"));

    sleeper.setState("asleep", 0);
    const opens = run(sleeper, 0, 6);
    const pose = sleeper.step(6, 1 / 30);

    assert.ok(Math.max(...opens.slice(60)) < 0.1, "eyes stay shut");
    assert.ok(pose.dim > 0.3);

    const upset = motion.createMotion(params.traitsOf("Upset"));

    upset.setState("error", 0);
    run(upset, 0, 3);
    assert.ok(upset.step(3, 1 / 30).sad > 0.9);
});

test("with reduced motion, a pose changes only with its state", () => {
    const face = motion.createMotion(params.traitsOf("Still"), { reducedMotion: true });
    const first = { ...face.step(0, 1 / 30) };
    const later = { ...face.step(7.3, 1 / 30) };

    assert.deepEqual(later.offset, first.offset);
    assert.deepEqual(later.squash, first.squash);
    assert.equal(later.open, 1);
    face.setState("asleep", 8);
    assert.ok(face.step(8, 1 / 30).open < 0.1);
});

test("the SVG fallback draws the body and two eyes, and arches them when happy", () => {
    const traits = params.traitsOf("Fallback");
    const idle = svg.faceSvg(traits, "idle");

    assert.match(idle, /^<svg /);
    assert.match(idle, /data-state="idle"/);
    assert.equal((idle.match(/class="nadi-face-eye"/g) ?? []).length, 2);
    assert.match(svg.bodyPath(traits), /^M[\d.]+ [\d.]+(L[\d.]+ [\d.]+){95}Z$/);

    const happy = svg.faceSvg(traits, "done");

    assert.equal((happy.match(/class="nadi-face-eye"/g) ?? []).length, 0);
    assert.equal((happy.match(/q5 -8 10 0/g) ?? []).length, 2);
});

type RobotCatalog = {
    ROBOT_STYLES: string[];
    ROBOT_SHELLS: string[];
    PICKABLE_ACCESSORIES: string[];
    ROBOT_ACCESSORIES: string[];
    resolveColor: (color: unknown, id?: string) => string;
    deriveRobot: (id: string) => {
        style: string;
        shell: string;
        accessory: string;
        animated: boolean;
    };
    resolveAvatar: (input?: { id?: string; color?: unknown; avatar?: unknown; main?: boolean }) => {
        kind: "robot" | "noid";
        style: string;
        shell?: string;
        accessory?: string;
        eyes?: string;
        animated: boolean;
        color: string;
    };
    buildAvatarPayload: (
        profile?: { id?: string; color?: unknown; avatar?: unknown; main?: boolean },
        patch?: Record<string, unknown>,
    ) => { style: string; shell?: string; accessory?: string; animated?: boolean };
};
type RobotBox = { size: number[]; at: number[]; color: number[]; kind: number; roll: number };
type RobotBoxes = {
    paletteOf: (color: unknown, shell?: string, id?: string) => Record<string, number[]>;
    robotBoxes: (
        opts: { id?: string; color?: unknown; shell?: string; accessory?: string; style?: string },
        detail?: boolean,
    ) => RobotBox[];
    liveBoxes: (style: string, pose: Pose, live: Record<string, unknown>) => RobotBox[];
    omBoxes: (
        style: string,
        om: Record<string, unknown>,
        clock: number,
        size: number,
        still: boolean,
    ) => RobotBox[];
};
type RobotMesh = {
    chamferBoxMesh: () => { vertices: Float32Array; indices: Uint16Array };
    frameOf: (style: string) => {
        scale: number;
        offX: number;
        offY: number;
        shadowX: number;
        shadowY: number;
    };
};
type RobotFallback = {
    drawFallback: (
        face: Record<string, unknown>,
        clock: number,
        yaw: number,
        pitch: number,
        roll: number,
        tone?: number[],
        omEyes?: { open: number; smile: number; calmEyes: string },
        lightTheme?: boolean,
    ) => void;
};

const robotCatalog = await load<RobotCatalog>("../../../web/faces/robot/catalog.js");
const robotBoxesMod = await load<RobotBoxes>("../../../web/faces/robot/boxes.js");
const robotMesh = await load<RobotMesh>("../../../web/faces/robot/mesh.js");
const robotFallback = await load<RobotFallback>("../../../web/faces/robot/fallback.js");

test("robot derivation is deterministic, varied, and never derives om, hero, cape, or crown", () => {
    assert.deepEqual(robotCatalog.deriveRobot("Scout"), robotCatalog.deriveRobot("Scout"));
    const styles = new Set<string>();
    const accessories = new Set<string>();
    let bare = 0;

    for (let index = 0; index < 300; index++) {
        const derived = robotCatalog.deriveRobot(`bot-${index}`);

        assert.ok(robotCatalog.ROBOT_STYLES.includes(derived.style), derived.style);
        assert.ok(robotCatalog.ROBOT_SHELLS.includes(derived.shell), derived.shell);
        assert.notEqual(derived.style, "hero");
        assert.notEqual(derived.accessory, "om");
        assert.notEqual(derived.accessory, "cape");
        assert.notEqual(derived.accessory, "crown");
        styles.add(derived.style);
        accessories.add(derived.accessory);

        if (derived.accessory === "none") {
            bare += 1;
        }
    }

    assert.deepEqual([...styles].sort(), ["buddy", "classic", "terminal"]);
    assert.ok(bare > 120 && bare < 240, `expected mostly bare bots, got ${String(bare)}/300`);
    assert.ok(
        accessories.size >= 5,
        `expected varied accessories, got ${String(accessories.size)}`,
    );
});

test("tolerant avatar reads fall back on unknown style/part, resolve missing color, and gate om to main", () => {
    // Missing color comes from id; 3-digit hex normalizes cleanly.
    const noColor = robotCatalog.resolveAvatar({ id: "person-1", avatar: { style: "buddy" } });

    assert.equal(noColor.kind, "robot");
    assert.equal(noColor.style, "buddy");
    assert.match(noColor.color, /^#[0-9a-f]{6}$/);
    assert.equal(robotCatalog.resolveColor("#abc", "x"), "#aabbcc");

    // Main bot defaults to terminal + om, and can opt into SDF noid.
    const omDefault = robotCatalog.resolveAvatar({ id: "om", main: true });

    assert.equal(omDefault.kind, "robot");
    assert.equal(omDefault.style, "terminal");
    assert.equal(omDefault.accessory, "om");

    const omSdf = robotCatalog.resolveAvatar({
        id: "om",
        main: true,
        avatar: { style: "noid" },
    });

    assert.equal(omSdf.kind, "noid");

    // Unknown style falls back to the exact no-avatar default for the same id without mutating input.
    const badStyle = { style: "hero", shell: "chrome", accessory: "cape" };
    const resolvedBad = robotCatalog.resolveAvatar({ id: "alpha", avatar: badStyle });

    assert.deepEqual(resolvedBad, robotCatalog.resolveAvatar({ id: "alpha" }));
    assert.deepEqual(badStyle, { style: "hero", shell: "chrome", accessory: "cape" });

    // Unknown accessory on a valid style falls back to the default accessory ("none") and draws its default geometry.
    const badAcc = { style: "buddy", shell: "white", accessory: "cape" };
    const resolvedBadAcc = robotCatalog.resolveAvatar({ id: "gamma", avatar: badAcc });

    assert.equal(resolvedBadAcc.kind, "robot");
    assert.equal(resolvedBadAcc.style, "buddy");
    assert.equal(resolvedBadAcc.shell, "white");
    assert.equal(resolvedBadAcc.accessory, "none");
    assert.deepEqual(badAcc, { style: "buddy", shell: "white", accessory: "cape" });
    assert.deepEqual(
        robotBoxesMod.robotBoxes({
            id: "gamma",
            color: resolvedBadAcc.color,
            style: resolvedBadAcc.style,
            shell: resolvedBadAcc.shell,
            accessory: resolvedBadAcc.accessory,
        }),
        robotBoxesMod.robotBoxes({
            id: "gamma",
            color: resolvedBadAcc.color,
            style: "buddy",
            shell: "white",
            accessory: "none",
        }),
    );

    const staleOm = { style: "terminal", shell: "unknown", accessory: "om" };
    const resolvedStale = robotCatalog.resolveAvatar({ id: "beta", avatar: staleOm });

    assert.equal(resolvedStale.style, "terminal");
    assert.equal(resolvedStale.shell, "color");
    assert.equal(resolvedStale.accessory, "none");
    assert.deepEqual(staleOm, { style: "terminal", shell: "unknown", accessory: "om" });

    // Toggling only Animated on Om produces a complete payload that keeps its horns (`om`).
    const omStillPayload = robotCatalog.buildAvatarPayload(
        { id: "om-id", main: true },
        { animated: false },
    );

    assert.deepEqual(omStillPayload, {
        style: "terminal",
        shell: "color",
        accessory: "om",
        animated: false,
    });

    // A person with a robot style and no stored color renders via the Canvas2D fallback cleanly.
    const ops: string[] = [];
    const personResolved = robotCatalog.resolveAvatar({
        id: "person-no-color",
        avatar: { style: "classic", accessory: "glasses", animated: false },
    });
    const personMotion = motion.createMotion(params.traitsOf("person-no-color"), {
        reducedMotion: true,
    });

    personMotion.step(0, 1 / 30);
    robotFallback.drawFallback(
        {
            id: "person-no-color",
            color: personResolved.color,
            style: personResolved.style,
            shell: personResolved.shell,
            accessory: personResolved.accessory,
            displaySize: 64,
            still: true,
            dizzy: false,
            qStretch: 1,
            palette: robotBoxesMod.paletteOf(
                personResolved.color,
                personResolved.shell,
                "person-no-color",
            ),
            motion: personMotion,
            eye: [0, 0],
            qOpen: 1,
            qSmile: 0,
            hatLift: 0,
            om: { meditate: 0, charge: 0, flare: 0, burstT: -1, burstPulse: 0, floatY: 0 },
            canvas: { width: 64, height: 64 },
            context: {
                globalCompositeOperation: "source-over",
                fillStyle: "",
                strokeStyle: "",
                lineWidth: 1,
                lineJoin: "miter",
                clearRect: () => {},
                beginPath: () => {},
                moveTo: () => {},
                lineTo: () => {},
                closePath: () => {},
                fill: () => ops.push("fill"),
                stroke: () => ops.push("stroke"),
                ellipse: () => {},
                arc: () => {},
                createRadialGradient: () => ({ addColorStop: () => {} }),
            },
        },
        0,
        0,
        0,
        0,
        undefined,
        undefined,
        false,
    );
    assert.ok(ops.filter((op) => op === "fill").length > 5, "no-color person robot rendered");
});

test("robot builder and chamfered mesh stay finite and within bounds for every style and accessory", () => {
    const mesh = robotMesh.chamferBoxMesh();

    assert.equal(mesh.vertices.length, 24 * 6);
    assert.equal(mesh.indices.length, 44 * 3);

    for (const style of robotCatalog.ROBOT_STYLES) {
        const frame = robotMesh.frameOf(style);

        assert.ok(Number.isFinite(frame.scale) && frame.scale > 0 && frame.scale < 2);

        for (const shell of robotCatalog.ROBOT_SHELLS) {
            for (const accessory of robotCatalog.ROBOT_ACCESSORIES) {
                const boxes = robotBoxesMod.robotBoxes({
                    color: "#7aa2f7",
                    style,
                    shell,
                    accessory,
                });

                assert.ok(boxes.length >= 2, `${style}/${accessory} has geometry`);

                for (const part of boxes) {
                    assert.ok(
                        part.size.every((n) => Number.isFinite(n) && n > 0 && n <= 1.5),
                        `${style}/${accessory} size`,
                    );
                    assert.ok(
                        part.at.every((n) => Number.isFinite(n) && Math.abs(n) <= 1.5),
                        `${style}/${accessory} position`,
                    );
                    assert.ok(
                        part.color.every((c) => Number.isFinite(c) && c >= 0 && c <= 1.5),
                        `${style}/${accessory} color`,
                    );
                }
            }
        }
    }

    // Unknown style or missing color still builds cleanly.
    assert.ok(robotBoxesMod.robotBoxes({ style: "hero", color: undefined, id: "x" }).length >= 2);
});

test("Canvas2D robot fallback draws cleanly for every style, Om states, light mode, and missing color", () => {
    const ops: string[] = [];
    const context = {
        globalCompositeOperation: "source-over",
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "miter",
        clearRect: () => ops.push("clear"),
        beginPath: () => {},
        moveTo: (x: number, y: number) => {
            assert.ok(Number.isFinite(x) && Number.isFinite(y));
        },
        lineTo: (x: number, y: number) => {
            assert.ok(Number.isFinite(x) && Number.isFinite(y));
        },
        closePath: () => {},
        ellipse: () => ops.push("ellipse"),
        arc: () => ops.push("arc"),
        fill: () => ops.push("fill"),
        stroke: () => ops.push("stroke"),
        createRadialGradient: () => ({ addColorStop: () => {} }),
    };

    for (const [style, accessory, light] of [
        ["classic", "glasses", false],
        ["buddy", "beanie", true],
        ["terminal", "om", false],
        ["terminal", "om", true],
    ] as const) {
        ops.length = 0;
        const traits = params.traitsOf(`fb-${style}`);
        const mot = motion.createMotion(traits);

        mot.setState(accessory === "om" ? "working" : "idle", 0);
        mot.step(1, 1 / 30);
        robotFallback.drawFallback(
            {
                id: `fb-${style}`,
                color: undefined,
                style,
                shell: "color",
                accessory,
                displaySize: 64,
                still: false,
                dizzy: false,
                qStretch: 1,
                palette: robotBoxesMod.paletteOf(undefined, "color", `fb-${style}`),
                motion: mot,
                om: {
                    meditate: 0,
                    floatY: 0.04,
                    charge: 2.2,
                    flare: 0.6,
                    droop: 0,
                    superCharge: 0.5,
                    waiting: false,
                    burstT: -1,
                    burstPulse: 0,
                    haloAlpha: 0.6,
                    haloWarm: light ? 1 : 0.2,
                    haloScale: 1,
                },
                canvas: { width: 128, height: 128 },
                context,
            },
            1,
            0.1,
            0.05,
            0,
            undefined,
            { open: 1, smile: 0, calmEyes: "" },
            light,
        );
        assert.ok(ops.includes("clear"), `${style} cleared canvas`);
        assert.ok(ops.filter((op) => op === "fill").length > 5, `${style} filled faces`);
    }
});

test("Classic eyes default to Bars and survive a switch to Nadi face and back", () => {
    assert.equal(robotCatalog.resolveAvatar({ avatar: { style: "classic" } }).eyes, "bars");
    const classic = { style: "classic", eyes: "wide" };
    const invalid = { ...classic, eyes: "round" };

    assert.equal(robotCatalog.resolveAvatar({ avatar: invalid }).eyes, "bars");
    const sdf = robotCatalog.buildAvatarPayload({ avatar: classic }, { style: "noid" });
    const back = robotCatalog.buildAvatarPayload({ avatar: sdf }, { style: "classic" });

    assert.equal(robotCatalog.resolveAvatar({ avatar: back }).eyes, "wide");
});
