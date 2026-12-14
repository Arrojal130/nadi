// A page to inspect faces while working on them: robots (styles, shells, accessories, Om, sizes, states, 48-robot
// crowd, mixed SDF/robot row, live style switch) and Nadi's SDF faces. Open /faces/gallery.html on a running server.
// Query hooks: ?bench=mixed (24-avatar mixed sidebar view for measure.mjs / firefox.mjs), ?state=idle, ?mode=light,
// ?motion=reduced, ?special=off, ?face=noid.

import htm from "htm";
import { h, render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Face } from "./face.js";
import { DEFAULT_COLORS, EYES, SHAPES, SKINS, STATES } from "./params.js";
import { supported } from "./renderer.js";
import {
    AVATAR_STYLES,
    PICKABLE_ACCESSORIES,
    ROBOT_SHELLS,
    ROBOT_STYLES,
} from "./robot/catalog.js";

const html = htm.bind(h);
const NAMES = ["Om", "Researcher", "Writer", "Scout", "Ledger", "Coder", "Courier", "Sentinel"];
const SIZES = [16, 20, 24, 28, 44, 64, 88, 120];
const SDF = { style: "noid" };

const qs = new URLSearchParams(location.search);
const BENCH_MODE = qs.get("bench");
const INITIAL_STATE = STATES.includes(qs.get("state")) ? qs.get("state") : "idle";
const INITIAL_MODE = qs.get("mode") === "light" ? "light" : "dark";
const INITIAL_MOTION = qs.get("motion") === "reduced" ? "reduced" : "full";
const INITIAL_SPECIAL = qs.get("special") === "off" ? "off" : "on";

const BENCH_ROSTER = [
    { id: "om", name: "Om", main: true, size: 66, state: "idle", color: "#7aa2f7" },
    { id: "bench-1", name: "Builder", size: 44, state: "working", color: "#9ece6a" },
    { id: "bench-2", name: "Researcher", size: 44, state: "idle", color: "#bb9af7" },
    { id: "bench-3", name: "Writer", size: 44, state: "waiting", color: "#ff9e64" },
    { id: "bench-4", name: "Scout", size: 44, state: "idle", color: "#7dcfff" },
    { id: "bench-5", name: "Ledger", size: 44, state: "error", color: "#f7768e" },
    { id: "bench-6", name: "Coder", size: 44, state: "working", color: "#2ac3de" },
    { id: "bench-7", name: "Courier", size: 44, state: "idle", color: "#e0af68" },
    { id: "bench-8", name: "Sentinel", size: 44, state: "asleep", color: "#7aa2f7" },
    { id: "bench-9", name: "Planner", size: 44, state: "idle", color: "#9ece6a" },
    { id: "bench-10", name: "Reviewer", size: 44, state: "working", color: "#bb9af7" },
    { id: "bench-11", name: "Archivist", size: 44, state: "idle", color: "#ff9e64" },
    { id: "bench-12", name: "Analyst", size: 44, state: "idle", color: "#7dcfff" },
    { id: "bench-13", name: "Triage", size: 44, state: "waiting", color: "#e0af68" },
    { id: "bench-14", name: "Ops", size: 44, state: "idle", color: "#2ac3de" },
    { id: "bench-15", name: "Helper", size: 44, state: "idle", color: "#f7768e" },
    { id: "sdf-1", name: "Classic A", size: 44, state: "idle", color: "#7aa2f7", avatar: SDF },
    { id: "sdf-2", name: "Classic B", size: 44, state: "working", color: "#9ece6a", avatar: SDF },
    { id: "sdf-3", name: "Classic C", size: 44, state: "waiting", color: "#ff9e64", avatar: SDF },
    { id: "sdf-4", name: "Classic D", size: 44, state: "idle", color: "#bb9af7", avatar: SDF },
    { id: "sdf-5", name: "Classic E", size: 44, state: "idle", color: "#7dcfff", avatar: SDF },
    { id: "sdf-6", name: "Classic F", size: 44, state: "error", color: "#f7768e", avatar: SDF },
    { id: "sdf-7", name: "Classic G", size: 44, state: "asleep", color: "#e0af68", avatar: SDF },
    { id: "sdf-8", name: "Classic H", size: 44, state: "idle", color: "#2ac3de", avatar: SDF },
];

function applyRootFlags(mode, motion, special) {
    document.documentElement.dataset.mode = mode;
    document.documentElement.dataset.motion = motion;
    document.documentElement.dataset.specialMotion = special;
}

/** 24-avatar mixed sidebar view for `measure.mjs` and `firefox.mjs` (`?bench=mixed`). */
function BenchMixed() {
    const forceState = STATES.includes(qs.get("state")) ? qs.get("state") : undefined;

    useEffect(() => {
        applyRootFlags(INITIAL_MODE, INITIAL_MOTION, INITIAL_SPECIAL);
        window.labFrames = 0;
        window.labMetrics = {
            avatars: BENCH_ROSTER.length,
            robots: BENCH_ROSTER.filter((each) => each.avatar?.style !== "noid").length,
            sdf: BENCH_ROSTER.filter((each) => each.avatar?.style === "noid").length,
        };

        const timer = setTimeout(() => {
            window.labReady = true;
        }, 450);

        return () => clearTimeout(timer);
    }, []);

    return html`
        <h1>Mixed sidebar benchmark (24 avatars: 16 robots + 8 Nadi faces)</h1>
        <div class="bench-sidebar">
            ${BENCH_ROSTER.map(
                (bot) => html`
                    <div class="bench-row" key=${bot.id}>
                        <${Face}
                            id=${bot.id}
                            color=${bot.color}
                            avatar=${bot.avatar}
                            main=${bot.main === true}
                            state=${forceState ?? bot.state}
                            size=${bot.size}
                            label=${bot.name}
                        />
                        <span>${bot.name} · ${forceState ?? bot.state}</span>
                    </div>
                `,
            )}
        </div>
    `;
}

function Gallery() {
    const [state, setState] = useState(INITIAL_STATE);
    const [color, setColor] = useState("#7aa2f7");
    const [size, setSize] = useState(64);
    const [mode, setMode] = useState(INITIAL_MODE);
    const [motion, setMotion] = useState(INITIAL_MOTION);
    const [special, setSpecial] = useState(INITIAL_SPECIAL);
    const [liveStyle, setLiveStyle] = useState("classic");

    useEffect(() => {
        applyRootFlags(mode, motion, special);
    }, [mode, motion, special]);

    useEffect(() => {
        window.labFrames = window.labFrames ?? 0;
        window.labMetrics = { avatars: 48 };
        const timer = setTimeout(() => {
            window.labReady = true;
        }, 500);

        return () => clearTimeout(timer);
    }, []);

    return html`
        <h1>Nadi faces & robots</h1>
        <p>
            SDF renderer: ${supported() ? "WebGL2" : "SVG fallback"} · Robot renderer: WebGL2 4×
            MSAA atlas (Canvas2D fallback). Move the pointer near a face; click one to boop.
        </p>
        <div class="controls">
            ${STATES.map(
                (each) => html`
                    <button aria-pressed=${String(each === state)} onClick=${() => setState(each)}>
                        ${each}
                    </button>
                `,
            )}
            <label
                >color
                <input
                    type="color"
                    value=${color}
                    onInput=${(event) => setColor(event.target.value)}
            /></label>
            <label>
                size
                <input
                    type="range"
                    min="16"
                    max="128"
                    value=${size}
                    onInput=${(event) => setSize(Number(event.target.value))}
                />
                ${size}px
            </label>
            <button
                aria-pressed=${String(mode === "light")}
                onClick=${() => setMode(mode === "light" ? "dark" : "light")}
            >
                ${mode === "light" ? "Light theme" : "Dark theme"}
            </button>
            <button
                aria-pressed=${String(motion === "reduced")}
                onClick=${() => setMotion(motion === "reduced" ? "full" : "reduced")}
            >
                ${motion === "reduced" ? "Reduced motion" : "Full motion"}
            </button>
            <button
                aria-pressed=${String(special === "on")}
                onClick=${() => setSpecial(special === "on" ? "off" : "on")}
            >
                Special animations: ${special}
            </button>
        </div>

        <h2>Robots — Styles × shells</h2>
        <div class="robot-grid">
            <span></span>
            ${ROBOT_STYLES.map((style) => html`<strong class="cell">${style}</strong>`)}
            ${ROBOT_SHELLS.map(
                (shell) => html`
                    <strong class="cell">${shell}</strong>
                    ${ROBOT_STYLES.map(
                        (style) => html`
                            <div class="cell">
                                <${Face}
                                    id=${`robot-${style}-${shell}`}
                                    color=${color}
                                    avatar=${{ style, shell, accessory: "none" }}
                                    state=${state}
                                    size=${size}
                                    label=${`${style} ${shell}`}
                                />
                            </div>
                        `,
                    )}
                `,
            )}
        </div>

        <h2>Robots — Accessories</h2>
        <div class="hero">
            ${PICKABLE_ACCESSORIES.map(
                (accessory, index) => html`
                    <div class="cell" key=${accessory}>
                        <${Face}
                            id=${`acc-${accessory}`}
                            color=${DEFAULT_COLORS[index % DEFAULT_COLORS.length]}
                            avatar=${{ style: "classic", shell: "color", accessory }}
                            state=${state}
                            size=${72}
                            label=${accessory}
                        />
                        ${accessory}
                    </div>
                `,
            )}
        </div>

        <h2>Robots — Om (Every state & sizes)</h2>
        <div class="om-stage">
            ${STATES.map(
                (each) => html`
                    <div class="cell" key=${`om-${each}`}>
                        <${Face}
                            id="om"
                            color=${color}
                            main=${true}
                            state=${each}
                            size=${88}
                            label=${`Om ${each}`}
                        />
                        ${each}
                    </div>
                `,
            )}
        </div>
        <div class="om-stage" style="margin-top:12px">
            ${SIZES.map(
                (sz) => html`
                    <div class="cell" key=${`om-sz-${sz}`}>
                        <${Face}
                            id="om"
                            color=${color}
                            main=${true}
                            state=${state}
                            size=${sz}
                            label=${`Om ${sz}px`}
                        />
                        ${sz}px
                    </div>
                `,
            )}
        </div>

        <h2>Robots — Every state & sizes</h2>
        <div class="hero">
            ${ROBOT_STYLES.map(
                (style) => html`
                    ${STATES.map(
                        (each) => html`
                            <div class="cell" key=${`${style}-${each}`}>
                                <${Face}
                                    id=${`${style}-${each}`}
                                    color=${color}
                                    avatar=${{ style, shell: "color", accessory: "none" }}
                                    state=${each}
                                    size=${56}
                                    label=${`${style} ${each}`}
                                />
                                ${style} · ${each}
                            </div>
                        `,
                    )}
                `,
            )}
        </div>
        <div class="hero" style="margin-top:16px">
            ${SIZES.map(
                (sz, index) => html`
                    <div class="cell" key=${`sz-${sz}`}>
                        <${Face}
                            id=${`size-${sz}`}
                            color=${DEFAULT_COLORS[index % DEFAULT_COLORS.length]}
                            avatar=${{ style: ROBOT_STYLES[index % ROBOT_STYLES.length] }}
                            state="working"
                            size=${sz}
                            label=${`robot ${sz}px`}
                        />
                        ${sz}px
                    </div>
                `,
            )}
        </div>

        <h2>Mixed row (Nadi faces + Robots) & live style switch</h2>
        <div class="controls">
            <span>Switch in place:</span>
            ${AVATAR_STYLES.map(
                (each) => html`
                    <button
                        aria-pressed=${String(each === liveStyle)}
                        onClick=${() => setLiveStyle(each)}
                    >
                        ${each === "noid" ? "Nadi face" : each}
                    </button>
                `,
            )}
        </div>
        <div class="hero" data-testid="mixed-row">
            <div class="cell">
                <${Face}
                    id="live-switch"
                    color=${color}
                    avatar=${{ style: liveStyle }}
                    state=${state}
                    size=${88}
                    label="live switcher"
                />
                live (${liveStyle === "noid" ? "Nadi face" : liveStyle})
            </div>
            ${NAMES.map(
                (name, index) => html`
                    <div class="cell" key=${`mix-${name}`}>
                        <${Face}
                            id=${name}
                            color=${DEFAULT_COLORS[index % DEFAULT_COLORS.length]}
                            main=${index === 0}
                            avatar=${index % 2 === 1 ? SDF : undefined}
                            state=${state}
                            size=${64}
                            label=${name}
                        />
                        ${name} (${index % 2 === 1 ? "Nadi face" : index === 0 ? "Om" : "robot"})
                    </div>
                `,
            )}
        </div>

        <h2>Robots — A crowd (48 robots at 28 px, bounded 32-slot atlas)</h2>
        <div class="crowd" data-testid="robot-crowd">
            ${Array.from(
                { length: 48 },
                (_, index) => html`
                    <${Face}
                        key=${`rc-${index}`}
                        id=${`robot-crowd-${index}`}
                        state=${STATES[index % STATES.length]}
                        size=${28}
                        label=${`robot ${index}`}
                    />
                `,
            )}
        </div>

        <h2>Nadi faces (SDF) — Skins × eyes</h2>
        <div class="grid">
            <span></span>
            ${SKINS.map((skin) => html`<strong class="cell">${skin}</strong>`)}
            ${EYES.map(
                (eyes) => html`
                    <strong class="cell">${eyes}</strong>
                    ${SKINS.map(
                        (skin) => html`
                            <div class="cell">
                                <${Face}
                                    id=${`${skin}-${eyes}`}
                                    color=${color}
                                    skin=${skin}
                                    eyes=${eyes}
                                    avatar=${SDF}
                                    state=${state}
                                    size=${size}
                                    label=${`${skin} ${eyes}`}
                                />
                            </div>
                        `,
                    )}
                `,
            )}
        </div>

        <h2>Nadi faces (SDF) — Shapes × skins</h2>
        <div class="grid">
            <span></span>
            ${SKINS.map((skin) => html`<strong class="cell">${skin}</strong>`)}
            ${SHAPES.map(
                (shape, row) => html`
                    <strong class="cell">${shape}</strong>
                    ${SKINS.map(
                        (skin, column) => html`
                            <div class="cell">
                                <${Face}
                                    id=${`${shape}-${skin}`}
                                    color=${DEFAULT_COLORS[(row + column) % DEFAULT_COLORS.length]}
                                    skin=${skin}
                                    eyes=${EYES[(row + column) % EYES.length]}
                                    shape=${shape}
                                    avatar=${SDF}
                                    state=${state}
                                    size=${size}
                                    label=${`${shape} ${skin}`}
                                />
                            </div>
                        `,
                    )}
                `,
            )}
        </div>

        <h2>Nadi faces (SDF) — A crowd (48 faces, one WebGL context)</h2>
        <div class="crowd">
            ${Array.from(
                { length: 48 },
                (_, index) => html`
                    <${Face}
                        key=${`sc-${index}`}
                        id=${`crowd-${index}`}
                        avatar=${SDF}
                        state=${STATES[index % STATES.length]}
                        size=${28}
                        label=${`bot ${index}`}
                    />
                `,
            )}
        </div>
    `;
}

render(
    BENCH_MODE === "mixed" ? html`<${BenchMixed} />` : html`<${Gallery} />`,
    document.getElementById("app"),
);
