// A tab whose event stream goes quiet past its pings connects again, though the stream never reports an error (#334).
import { real, signInAs, uiFixture } from "../../ui.ts";
import { newSession, until } from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { after, before, test } from "node:test";
import { createHandler } from "../../../src/server/http.ts";

const ui = uiFixture();
// A Cloudflare quick tunnel passes the first batch, then holds small events back: no ping after the first comes.
const lan = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal)?.address;
const far = { skip: real.skip || (lan === undefined ? "no address but loopback" : false) };
// The same app seen from an address that is not loopback, where the page takes the path for a tunnel's.
let away: Server;
let awayBase = "";

before(async () => {
    await ui.ready;

    if (far.skip) {
        return;
    }

    away = createServer(
        createHandler({ app: ui.app, listen: { host: lan!, port: 0 }, restart() {} }),
    );
    await new Promise<void>((resolve) => away.listen(0, lan, resolve));
    awayBase = `http://${lan}:${(away.address() as { port: number }).port}`;
});

after(() => {
    away?.closeAllConnections();
    away?.close();
});

test("home boots by polling when the SSE endpoint repeatedly returns 502", real, async (t) => {
    const { server, page, base } = ui;
    const [handle] = server.listeners("request") as RequestListener[];
    const release = Promise.withResolvers<void>();
    let streams = 0;
    let waitingForPoll = false;

    const intercept: RequestListener = (request, response) => {
        if (request.url?.startsWith("/api/events?")) {
            streams++;
            response.writeHead(502).end();
        } else if (request.url?.startsWith("/api/poll?")) {
            waitingForPoll = true;
            void release.promise.then(() => handle!(request, response));
        } else {
            handle!(request, response);
        }
    };

    server.off("request", handle!).on("request", intercept);
    t.after(() => {
        release.resolve();
        server.off("request", intercept).on("request", handle!);
    });
    await page.navigate(base);
    await until(() => waitingForPoll, "the first poll after SSE errors", 5_000);
    assert.equal(streams, 2);
    assert.equal(
        await page.evaluate(
            '(await import("/sessions/stream/store.js")).store.state.me === undefined',
        ),
        "true",
        "the me probe must not establish identity",
    );
    release.resolve();
    assert.ok(await page.waitFor({ selector: '[data-part="app"].home' }));
    assert.equal(await page.evaluate('localStorage.getItem("nadi.transport") === null'), "true");
});

/** A page of the app, away from this computer: signed in there, as that address is another origin. */
async function awayPage() {
    await signInAs(ui.page, awayBase, ui.app.config.ownerToken);

    return ui.page;
}

/**
 * The start of a page script: `connect`, `wait`, the streams `made` (as the test's own class records them, set up
 * after this), and `heard(source)`: settles with the first ping the server itself sends that stream, which the page's
 * own listeners may be shielded from.
 */
const PAGE = `
    const { connect } = await import("/sessions/stream/store.js");
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const made = [], Real = EventSource;
    const heard = (source) =>
        new Promise((resolve) => Real.prototype.addEventListener.call(source, "ping", resolve, { once: true }));
`;

test(
    "a stream that misses its pings is replaced, and so is one that dies before its first",
    real,
    async () => {
        await ui.page.navigate(`${ui.base}/`);
        const streams = await ui.page.evaluate(`${PAGE}
        // Every stream after the first hears nothing at all, as one a phone dropped before its first ping.
        globalThis.EventSource = class extends Real {
            constructor(...a) { super(...a); made.push(this); this.mute = made.length > 1; }
            addEventListener(...a) { if (!this.mute) super.addEventListener(...a); }
        };
        connect();
        await heard(made[0]);
        // A ping says the server pings every 200 ms; then the stream stays quiet, as a half-open one does.
        made[0].dispatchEvent(new MessageEvent("ping", { data: '{"every":200}' }));
        const until = Date.now() + 5000;
        while (made.length < 3 && Date.now() < until) await wait(20);
        return JSON.stringify(made.length);
    `);

        assert.ok(Number(streams) >= 3, `${streams} streams: a quiet one was kept`);
    },
);

test("a tab back from the background replaces a stream that missed its ping", real, async () => {
    await ui.page.navigate(`${ui.base}/`);
    const streams = await ui.page.evaluate(`${PAGE}
        globalThis.EventSource = class extends Real { constructor(...a) { super(...a); made.push(this); } };
        connect();
        await heard(made[0]);
        // A ping says the server pings every 400 ms; 800 ms later the tab's own check (1.5 periods, 600 ms) would
        // find it quiet, but the watch (2.5 periods, 1000 ms) has not acted yet.
        made[0].dispatchEvent(new MessageEvent("ping", { data: '{"every":400}' }));
        await wait(800);
        const before = made.length;
        document.dispatchEvent(new Event("visibilitychange"));
        await wait(100);
        return JSON.stringify({ before, after: made.length });
    `);
    const { before, after } = JSON.parse(streams) as { before: number; after: number };

    assert.equal(before, 1, "the watch replaced the stream before the tab came back");
    assert.ok(after >= 2, `${after} streams: the tab came back to a stream that missed its ping`);
});

test(
    "a closed connection reconnects at once when the network returns or the tab comes back (pi-pocket 7bf896a9)",
    real,
    async () => {
        const { page, base } = ui;

        await page.navigate(`${base}/`);
        const streams = await page.evaluate(`${PAGE}
        const { store } = await import("/sessions/stream/store.js");
        globalThis.EventSource = class extends Real { constructor(...a) { super(...a); made.push(this); } };
        connect();
        const closed = () => {
            // A real EventSource error arms the app's normal reconnect delay.
            const failed = made.at(-1);
            failed.close();
            failed.dispatchEvent(new Event("error"));
            if (store.state.connection !== "closed") throw new Error("stream did not close");
        };
        await heard(made[0]);
        closed();
        const before = made.length;
        dispatchEvent(new Event("online"));
        const online = made.length;
        closed();
        document.dispatchEvent(new Event("visibilitychange"));
        return JSON.stringify({ before, online, visible: made.length });
    `);
        const { before, online, visible } = JSON.parse(streams) as Record<string, number>;

        assert.equal(before, 1);
        assert.equal(online, 2, "the network came back to a closed connection");
        assert.equal(visible, 3, "the tab came back to a closed connection");
    },
);

test(
    "a stream that hears no ping after its first batch, away from this computer, turns to polling",
    far,
    async () => {
        const page = await awayPage();

        await page.navigate(`${awayBase}/`);
        const transport = await page.evaluate(`${PAGE}
            // The server's own pings are held back, as the tunnel does; one stands in for the first batch's.
            globalThis.EventSource = class extends Real {
                constructor(...a) { super(...a); made.push(this); }
                addEventListener(name, fn, ...rest) {
                    super.addEventListener(name, name === "ping" ? (e) => e.isTrusted || fn(e) : fn, ...rest);
                }
            };
            localStorage.removeItem("nadi.transport");
            connect();
            await heard(made[0]);
            made[0].dispatchEvent(new MessageEvent("ping", { data: '{"every":200}' }));
            const until = Date.now() + 5000;
            while (!(localStorage.getItem("nadi.transport") ?? "").startsWith("poll:") && Date.now() < until) {
                await wait(20);
            }
            return localStorage.getItem("nadi.transport") ?? "";
        `);

        assert.match(
            transport,
            /^poll:/,
            `transport "${transport}": the held-back stream was tried again`,
        );
    },
);

test(
    "one stream that goes quiet after its first batch, away from this computer, is replaced, not turned to polling",
    far,
    async () => {
        const page = await awayPage();

        await page.navigate(`${awayBase}/`);
        const seen = await page.evaluate(`${PAGE}
            // Only the first stream has its pings held back, as a healthy path cut off once (a network change, a lock).
            globalThis.EventSource = class extends Real {
                constructor(...a) { super(...a); made.push(this); this.first = made.length === 1; }
                addEventListener(name, fn, ...rest) {
                    const held = name === "ping" && this.first;
                    super.addEventListener(name, held ? (e) => e.isTrusted || fn(e) : fn, ...rest);
                }
            };
            localStorage.removeItem("nadi.transport");
            connect();
            await heard(made[0]);
            made[0].dispatchEvent(new MessageEvent("ping", { data: '{"every":200}' }));
            const until = Date.now() + 10_000;
            while (made.length < 2 && Date.now() < until) await wait(20);
            await wait(500);
            return JSON.stringify({ streams: made.length, transport: localStorage.getItem("nadi.transport") ?? "" });
        `);
        const { streams, transport } = JSON.parse(seen) as {
            streams: number;
            transport: string;
        };

        assert.equal(transport, "", "one quiet stream turned the tab to polling");
        assert.ok(streams >= 2, `${streams} streams: the quiet one was kept`);
    },
);

test("a first stream that hears nothing at all is made again", real, async () => {
    await ui.page.navigate(`${ui.base}/`);
    const streams = await ui.page.evaluate(`
        const { connect } = await import("/sessions/stream/store.js");
        const realTimeout = setTimeout;
        const wait = (ms) => new Promise((resolve) => realTimeout(resolve, ms));
        const made = [], Real = EventSource;
        // No stream hears anything, not even the first ping: the tab knows the server's ping period, but must not wait for it.
        globalThis.EventSource = class extends Real {
            constructor(...a) { super(...a); made.push(this); }
            addEventListener() {}
        };
        // Nothing needs to arrive from the server in this case: advance the retry timers faster.
        globalThis.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms / 40, ...args);
        try {
            connect();
            const until = Date.now() + 5_000;
            while (made.length < 2 && Date.now() < until) await wait(20);
            return JSON.stringify(made.length);
        } finally {
            globalThis.setTimeout = realTimeout;
        }
    `);

    assert.ok(Number(streams) >= 2, `${streams} streams: the silent first one was kept`);
});

test(
    "scoped home boot falls back when SSE hello arrives without its first list, and remembers poll",
    far,
    async (t) => {
        const { app, browsers } = ui;
        const shared = await newSession(app);

        await newSession(app);
        const { user: guest, token } = app.config.addUser("Poll guest", "guest", [String(shared)]);
        const attach = app.attach;
        let buffer = true;

        app.attach = (client) => {
            if (buffer && client.user.id === guest.id) {
                buffer = false;
                const send = client.send;

                // The first SSE lets hello through but holds back the list, as on a buffering tunnel.
                client.send = (name, data) => {
                    if (name !== "sessions") {
                        send(name, data);
                    }
                };
            }

            return attach.call(app, client);
        };

        const requests: string[] = [];
        const record = ({ url }: { url?: string }) => requests.push(url ?? "");

        away.on("request", record);
        t.after(() => {
            app.attach = attach;
            away.off("request", record);
            app.config.removeUser(guest.id);

            return browsers.close(2);
        });
        const page = await browsers.open(2);
        const readList = () =>
            page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        return JSON.stringify([store.state.me?.role, store.state.sessions.map((session) => session.id)]);
    `);
        const expected = JSON.stringify(["guest", [Number(shared)]]);

        await signInAs(page, awayBase, token);
        assert.ok(await page.waitFor({ selector: '[data-part="app"]' }));
        assert.equal(
            await readList(),
            JSON.stringify(["guest", []]),
            "hello arrived before the list",
        );
        await until(
            async () => (await readList()) === expected,
            "the scoped list over fallback poll",
        );
        assert.ok(requests.some((url) => url.startsWith("/api/events?")));
        assert.ok(requests.some((url) => url.startsWith("/api/poll?")));
        assert.ok(!requests.includes("/api/me"));

        requests.length = 0;
        await page.navigate(awayBase);
        await until(
            async () => (await readList()) === expected,
            "the scoped list over remembered poll",
        );
        assert.ok(requests.some((url) => url.startsWith("/api/poll?") && !url.includes("close=1")));
        assert.ok(!requests.some((url) => url === "/api/me" || url.startsWith("/api/events?")));
    },
);

test("a poll that hangs, away from this computer, is given up and asked again", far, async () => {
    const page = await awayPage();

    await page.navigate(`${awayBase}/`);
    const polls = await page.evaluate(`
            const { connect } = await import("/sessions/stream/store.js");
            const realTimeout = setTimeout;
            const wait = (ms) => new Promise((resolve) => realTimeout(resolve, ms));
            const real = fetch;
            let polls = 0;
            // The first answer says the server holds a poll 300 ms; the second poll hangs, as on a half-open connection.
            globalThis.fetch = async (input, init) => {
                if (!String(input).includes("/api/poll?") || String(input).includes("close=1")) {
                    return real(input, init);
                }

                polls++;

                if (polls === 2) {
                    return new Promise((_, reject) =>
                        init.signal.addEventListener("abort", () => reject(new DOMException("stop", "AbortError"))),
                    );
                }

                const response = await real(input, init);
                const data = await response.json();

                // Headers and the first body used real time: the page's give-up timers run faster from here.
                globalThis.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms / 40, ...args);

                return new Response(JSON.stringify({ ...data, hold: 300 }), { status: response.status });
            };
            localStorage.setItem("pocket.transport", "poll:" + Date.now());
            try {
                connect();
                const until = Date.now() + 20_000;
                while (polls < 3 && Date.now() < until) await wait(20);
                return JSON.stringify(polls);
            } finally {
                globalThis.setTimeout = realTimeout;
                localStorage.removeItem("pocket.transport");
            }
        `);

    assert.ok(Number(polls) >= 3, `${polls} polls: the hung one was waited on`);
});

test(
    "a stream that hears nothing try after try is still made again within a minute",
    real,
    async () => {
        await ui.page.navigate(`${ui.base}/`);
        const waits = await ui.page.evaluate(`
        const { connect } = await import("/sessions/stream/store.js");
        const realTimeout = setTimeout;
        const wait = (ms) => new Promise((resolve) => realTimeout(resolve, ms));
        const made = [], firstData = [];
        const Real = EventSource;
        // Not even the stream's headers come, so no try counts as open.
        globalThis.EventSource = class extends Real {
            constructor(...a) { super(...a); made.push(this); }
            addEventListener() {}
            set onopen(_) {}
        };
        // Time runs 200 times faster, so eight silent tries in a row take seconds, not minutes.
        globalThis.setTimeout = (fn, ms = 0, ...rest) => {
            if (String(fn).includes("heardAny")) firstData.push(ms);
            return realTimeout(fn, ms / 200, ...rest);
        };
        connect();
        const until = Date.now() + 20_000;
        while (made.length < 9 && Date.now() < until) await wait(50);
        globalThis.setTimeout = realTimeout;
        return JSON.stringify(firstData);
    `);
        const asked = JSON.parse(waits) as number[];

        assert.ok(asked.length >= 8, `${asked.length} tries`);
        assert.ok(
            Math.max(...asked) <= 60_000,
            `waits ${asked.join(", ")}: one waited past a minute`,
        );
    },
);

test(
    "a poll that hangs before its headers, try after try, waits twice as long each time",
    far,
    async () => {
        const page = await awayPage();

        await page.navigate(`${awayBase}/`);
        const delays = await page.evaluate(`
            const { connect } = await import("/sessions/stream/store.js");
            const realTimeout = setTimeout;
            const wait = (ms) => new Promise((resolve) => realTimeout(resolve, ms));
            const real = fetch;
            const delays = [];
            let first = true, deadline;
            // The first answer says the server holds a poll 300 ms; every later poll hangs before its headers.
            globalThis.fetch = async (input, init) => {
                if (!String(input).includes("/api/poll?") || String(input).includes("close=1")) {
                    return real(input, init);
                }

                if (!first) {
                    const scheduled = deadline;
                    return new Promise((_, reject) =>
                        init.signal.addEventListener("abort", () => {
                            delays.push(scheduled);
                            reject(new DOMException("stop", "AbortError"));
                        }),
                    );
                }

                first = false;
                const response = await real(input, init);
                const data = await response.json();
                // Headers and the first body use real time. Capture the deadlines on the hung requests.
                globalThis.setTimeout = (fn, ms, ...args) => {
                    deadline = ms;
                    return realTimeout(fn, ms / 40, ...args);
                };
                return new Response(JSON.stringify({ ...data, hold: 300 }), { status: response.status });
            };
            localStorage.setItem("nadi.transport", "poll:" + Date.now());
            connect();
            try {
                const until = Date.now() + 10_000;
                while (delays.length < 2 && Date.now() < until) await wait(20);
                return JSON.stringify(delays);
            } finally {
                globalThis.setTimeout = realTimeout;
                localStorage.removeItem("nadi.transport");
            }
        `);

        assert.deepEqual((JSON.parse(delays) as number[]).slice(0, 2), [2450, 4900]);
    },
);

test(
    "a call that cannot reach the server says so in plain words (pi-pocket 7bf896a9)",
    real,
    async () => {
        const { page, base } = ui;

        await page.navigate(`${base}/`);
        const said = await page.evaluate(`
        const { api } = await import("/sessions/stream/store.js");
        const real = fetch;
        globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
        try {
            await api("me");
            return JSON.stringify("answered");
        } catch (error) {
            return JSON.stringify(error.message);
        } finally {
            globalThis.fetch = real;
        }
    `);

        assert.equal(
            JSON.parse(said),
            "Cannot reach the server. Check the connection and try again.",
        );
    },
);

test(
    "a room followed beside the open chat has its own view and sends, and refuses the open chat's commands",
    real,
    async () => {
        const open = await newSession(ui.app);
        const room = await newSession(ui.app);

        await ui.page.navigate(`${ui.base}/s/${open}`);
        const said = JSON.parse(
            await ui.page.evaluate(`
        const s = await import("/sessions/stream/store.js");
        const { parseCommand } = await import("/sessions/composer/commands.js");
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const until = async (check) => {
            for (let i = 0; i < 200 && !check(); i++) await wait(50);
            return check();
        };
        const sent = (view) => [...view.entries.values()].filter((e) => e.kind === "user").map((e) => e.text);
        await until(() => s.store.state.streamId !== undefined && s.store.state.view.conversation?.id === ${open});
        s.watchRoom(${room});
        const viewed = await until(() => s.uiOf(${room}).view.conversation?.id === ${room});
        await s.actionsFor(${room}).submit("to the room", []);
        const arrived = await until(() => sent(s.uiOf(${room}).view).includes("to the room"));
        const refused = await parseCommand("/reset", true).command.run().catch((error) => error.message);
        s.unwatchRoom(${room});
        return JSON.stringify({
            viewed,
            arrived,
            leaked: sent(s.store.state.view).includes("to the room"),
            stop: parseCommand("/stop", true)?.command.name,
            refused,
            left: s.store.state.rooms[${room}] === undefined,
        });
    `),
        );

        assert.deepEqual(said, {
            viewed: true,
            arrived: true,
            leaked: false,
            stop: "stop",
            refused: "/reset works in the main chat only.",
            left: true,
        });
    },
);

test("a failed room watch retries on the same connection", real, async () => {
    const open = await newSession(ui.app);
    const room = await newSession(ui.app);

    await ui.page.navigate(`${ui.base}/s/${open}`);
    const attempts = await ui.inPage<string[]>(`
        const s = await import("/sessions/stream/store.js");
        const waitFor = check => new Promise(resolve => {
            const tick = () => {
                if (check()) {
                    resolve();
                } else {
                    requestAnimationFrame(tick);
                }
            };
            tick();
        });
        await waitFor(() => s.store.state.streamId !== undefined && s.store.state.view.conversation?.id === ${open});
        const original = window.fetch;
        const connections = [];
        window.fetch = async (url, init) => {
            if (url === "/api/watch") {
                connections.push(JSON.parse(init.body).connection);
                if (connections.length === 1) {
                    return Response.json({}, { status: 503 });
                }
            }
            return original(url, init);
        };
        s.watchRoom(${room});
        await waitFor(() => s.uiOf(${room}).view.conversation?.id === ${room});
        window.fetch = original;
        s.unwatchRoom(${room});
        return JSON.stringify(connections);
    `);

    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
});
