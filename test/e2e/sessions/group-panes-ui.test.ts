import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { newSession, owner, say, scriptedModel, until, work } from "../../helpers.ts";
import type { RequestListener } from "node:http";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { MOUSE, real, signInAs, uiFixture } from "../../ui.ts";

let pause: Promise<void> | undefined;
const ui = uiFixture({
    args: MOUSE,
    model: scriptedModel(
        async (_request, options) => {
            if (pause && options?.signal && !options.signal.aborted) {
                await Promise.race([pause, once(options.signal, "abort")]);
            }

            return fauxAssistantMessage([fauxText("The new draft is ready for review.")]);
        },
        { pace: false },
    ),
});
const desktop = { width: 1280, height: 800, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const see = async (selector: string) => assert.ok(await ui.page.waitFor({ selector }), selector);
const tap = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const evaluate = (code: string) => ui.page.evaluate(code);
const wait = (code: string, label: string) =>
    until(async () => (await evaluate(code)) === "true", label);
const tabs = () => ui.inPage<(string | number)[]>('return localStorage.getItem("nadi.tabs.v1")');
const pane = (id: number | string) => `.session-pane[data-id="${id}"]`;
const row = (id: string) => `.sidebar [data-group-id="${id}"]`;
let a: string, b: string, chat: ConversationId, room: number;

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    const me = owner(ui.app);

    chat = await newSession(ui.app);
    await ui.app.commands.updateSession(chat, me, { title: "Design notes" });
    const members = [];

    for (const name of ["Lumen", "Vega"]) {
        const { bot } = await ui.app.bots.create(me, { name, kind: "host", folder: work });

        members.push(bot.id);
    }

    a = (await ui.app.groups.create(me, { name: "Studio", members })).id;
    b = (await ui.app.groups.create(me, { name: "Research and planning", members })).id;
    await ui.app.groups.send(me, a, { text: "First draft", mentions: [members[0]!] });
    const find = () =>
        Object.entries(ui.app.sessionCatalogue()).find(([, meta]) => meta.groupRoom?.groupId === a);

    await until(() => find() !== undefined, "created private bot room");
    room = Number(find()![0]);
});

async function capture(name: string) {
    const path = process.env.NADI_GROUP_CAPTURES;

    if (!path) {
        return;
    }

    for (const theme of ["violet", "flexoki-light"]) {
        await evaluate(`(await import('/appearance/theme.js')).setPrefs({theme:'${theme}'})`);
        await see(`html[data-colors="${theme}"]`);
        const shot = await ui.page.screenshot();

        writeFileSync(join(path, `${name}-${theme}.jpg`), Buffer.from(shot.data, "base64"));
    }
}

test(
    "a private bot room never occupies or evicts a mobile tab, including on restore",
    real,
    async () => {
        await ui.page.setViewport(phone);
        await evaluate(`localStorage.setItem('nadi.tabs.v1', JSON.stringify([${room},${chat}]))`);
        await ui.page.navigate(`${ui.base}/s/${room}`);
        await see('[data-part="group-room-strip"]');
        assert.deepEqual(await tabs(), [chat]);
    },
);

test(
    "a group beside a chat is live but only the selected destination has presence",
    real,
    async () => {
        await ui.page.setViewport(desktop);
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(".pane .composer textarea");
        await tap('.sidebar [role="tab"][aria-label="Bots"]');
        await see(row(a));
        await ui.page.hover({ selector: row(a) });
        await ui.page.click({ selector: `${row(a)} [aria-label="Open to the side"]` });
        await see(`${pane("group:" + a)} .group-compose textarea`);
        await mixedFocus();
    },
);

const groupPane = (id: string) => pane("group:" + id);
const groupBox = (id: string) => groupPane(id) + " .group-compose textarea";
const openGroup = (id: string) =>
    evaluate(`(await import('/sessions/stream/store.js')).openTool('groups', {groupId:'${id}'})`);
const selected = (id: string) =>
    wait(
        `location.search === '?group=${id}' && !!document.querySelector('.group-compose textarea')`,
        "selected Group " + id,
    );

async function type(selector: string, value: string) {
    // Route transitions guard against a second tap on the incoming screen. Focus by keyboard instead.
    await evaluate(`document.querySelector('${selector}').focus()`);
    await ui.page.type(undefined, value);
}

const value = (selector: string) => evaluate(`document.querySelector('${selector}').value`);
const slide = (id: string | number) => `.chat-slide[data-id="${id}"]`;

async function mixedFocus() {
    const user = owner(ui.app);
    const watchingChat = () => ui.app.watching(user.id, chat);
    const watchingGroup = () => ui.app.watchingGroup(user.id, a);

    await until(() => watchingChat() && !watchingGroup(), "only the chat is focused");
    await evaluate(`window.original = document.querySelector('${groupBox(a)}')`);
    await type(groupBox(a), "A second draft");
    await tap(`${groupPane(a)} button[aria-label="Send"]`);
    await see(`${groupPane(a)} .pane-head-tab [aria-label="Unread"]`);
    await wait(
        `document.querySelectorAll('${groupPane(a)} .group-message.bot').length > 1`,
        "inactive group shows the new reply",
    );
    assert.equal(watchingGroup(), false);
    await tap(groupPane(a) + " .session-pane-title");
    await until(() => !watchingChat() && watchingGroup(), "only the group is focused");
    await wait(
        "window.original === document.activeElement",
        "keyboard focus follows the active group",
    );
    await say(ui.app, chat, "Check the notes");
    await see(`${pane(chat)} .pane-head-tab [aria-label="Unread"]`);
    await wait(
        `document.querySelector('${pane(chat)} .transcript').textContent.includes('draft is ready')`,
        "inactive chat stays live",
    );
    assert.equal(
        await evaluate(`window.original === document.querySelector('${groupBox(a)}')`),
        "true",
    );
    await capture("mixed");
    await tap(pane(chat) + " .session-pane-title");
    await until(() => watchingChat() && !watchingGroup(), "return to chat focus");
    assert.equal(
        await evaluate(`!!document.querySelector('.session-pane-head [aria-label="Unread"]')`),
        "false",
    );
}

async function reset(width = desktop) {
    await ui.page.setViewport(width);
    await evaluate(
        `for(const key of ['nadi.tabs.v1','nadi.panes.v1','nadi.panes.v2']) localStorage.removeItem(key)`,
    );
}

test("phone: chat, two groups, Back, reload, indicators, drafts and close", real, async () => {
    await reset(phone);
    await ui.page.navigate(ui.base + "/s/" + chat);
    await see(".pane .composer textarea");
    await type(".pane .composer textarea", "Personal note");
    await openGroup(a);
    await selected(a);
    await type(".group-compose textarea", "For Studio");
    assert.equal(await value(".group-compose textarea"), "For Studio");
    await openGroup(b);
    await selected(b);
    await type(".group-compose textarea", "For Research");
    assert.equal(await value(".group-compose textarea"), "For Research");
    await evaluate("history.back()");
    await selected(a);
    assert.equal(await value(".group-compose textarea"), "For Studio");
    await ui.page.navigate(ui.base + "/?group=" + a);
    await selected(a);
    await see(slide("group:" + a) + ".current");
    assert.equal(await evaluate("document.querySelectorAll('.chat-carousel-dot').length"), "3");
    await capture("phone");
    // Hold the real upload's reply until Studio's composer has unmounted.
    await evaluate(`
        const original = window.fetch;
        window.fetch = async (...args) => {
            const response = await original(...args);
            if (String(args[0]).includes('/upload?')) {
                await new Promise(resolve => { window.completeUpload = resolve });
            }
            return response;
        };
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(['draft'], 'story.txt', {type: 'text/plain'}));
        document.querySelector('.group-compose form').dispatchEvent(new DragEvent('drop', {bubbles:true,dataTransfer}));
    `);
    await wait("typeof window.completeUpload === 'function'", "upload in flight");
    await tap(slide(chat) + " .chat-slide-main");
    await see(slide(chat) + ".current");
    await see(".pane .composer textarea");
    await evaluate("window.completeUpload()");
    assert.equal(await value(".pane .composer textarea"), "Personal note");
    await tap(slide("group:" + b) + " .chat-slide-main");
    await selected(b);
    assert.equal(await value(".group-compose textarea"), "For Research");
    await tap(".chat-slide.current .chat-slide-close");
    await see(slide(chat) + ".current");
    assert.deepEqual(await tabs(), [chat, "group:" + a]);
    await tap(slide("group:" + a) + " .chat-slide-main");
    await selected(a);
    assert.equal(await value(".group-compose textarea"), "For Studio");
    await see('.group-compose [aria-label="Remove story.txt"]');
});

async function drag(source: string, target: string) {
    await evaluate(`
        const from = document.querySelector('${source}');
        const to = document.querySelector('${target}');
        const rect=to.getBoundingClientRect();
        const dataTransfer = new DataTransfer();
        const send=(el,type)=>el.dispatchEvent(new DragEvent(type, {
            dataTransfer,bubbles:true,cancelable:true,clientX:rect.right-10,clientY:rect.top+rect.height/2
        }));
        send(from,'dragstart'); send(to,'dragover'); send(to,'drop'); send(from,'dragend');
    `);
}

async function launcherBeside(name: string) {
    await ui.page.press("Control+Shift+O");
    await see(".launcher input:focus");
    await type(".launcher input", "@" + name);
    await ui.page.press("Enter");
}

test(
    "single group, beside in reverse, edge and header drops, saved mosaic and Group launcher",
    real,
    async () => {
        await reset();
        await ui.page.navigate(ui.base + "/?group=" + a);
        await selected(a);
        await see(".group-thread-head .group-faces");
        await launcherBeside("Design notes");
        await see(pane(chat) + " .composer textarea");
        await tap(groupPane(a) + " .pane-close");
        await see(".pane > .scroller");
        await tap('.sidebar [role="tab"][aria-label="Bots"]');
        await see(row(b));
        await drag(row(b) + " .sb-group-row", ".pane");
        await see(groupBox(b));
        await drag(row(a) + " .sb-group-row", groupPane(b) + " .session-pane-head");
        await see(groupBox(a));
        await see(groupPane(a) + ' [data-tab-id="group:' + b + '"]');
        await tap(groupPane(a) + " .pane-close");
        await see(groupBox(b));
        await tap(pane(chat) + " .pane-close");
        await selected(b);
        await launcherBeside("Studio");
        await see(groupBox(a));
        await launcherBeside("Studio");
        await see(groupPane(a) + "[data-active]");
        assert.equal(await evaluate("document.querySelectorAll('.session-pane').length"), "2");
        await evaluate("document.querySelector('.pane-gutter').focus()");
        await ui.page.press("ArrowLeft");
        await see('.pane-gutter[aria-valuenow="45"]');
        await capture("groups");
        await ui.page.navigate(ui.base + "/?group=" + b);
        await see(groupBox(a));
        await see(groupPane(b) + "[data-active] .group-compose");
        await see('.pane-gutter[aria-valuenow="45"]');
        await ui.page.setViewport({ ...desktop, width: 1024 });
        await see('.group-thread-head .session-pane-tabs [role="tab"]');
        await ui.page.click({ selector: groupPane(b) + " .group-more-btn" });
        await see(groupPane(b) + ' [aria-label="Group details"]');
        await ui.page.press("Escape");
        await capture("narrow");
    },
);

test("Close from a standalone desktop Group returns to the fresh chat route", real, async () => {
    await reset();
    await ui.page.navigate(ui.base + "/s/" + chat);
    await see(".pane .composer textarea");
    await openGroup(a);
    await selected(a);
    await tap('.group-thread-head [aria-label="Close"]');
    await wait("!document.querySelector('.group-thread')", "left the Group");
    assert.equal(await evaluate("location.pathname"), "/s/" + chat);
});

test(
    "going from the creation page to B never reads or reports the covered Group A",
    real,
    async () => {
        const user = owner(ui.app);

        await reset();
        await ui.page.navigate(ui.base + "/?group=" + a);
        await selected(a);
        await until(() => ui.app.watchingGroup(user.id, a), "A visible");
        await tap(".group-more-btn");
        await tap(".group-more-item:nth-child(3)");
        await see(".group-new input");
        await until(() => !ui.app.watchingGroup(user.id, a), "A covered");
        await ui.app.groups.send(user, a, { text: "New message behind creation" });
        await until(async () => !(await ui.app.groups.get(user, a)).answering, "A replied");
        await evaluate(`
        const {refreshGroups}=await import('/sessions/stream/store.js');
        await refreshGroups();
        const original=window.fetch;
        window.reported=[];
        window.fetch=(url,init)=>{
            if(url==='/api/visibility') window.reported.push(JSON.parse(init.body).groupId);
            return original(url,init);
        };
    `);
        const unread = `(await import('/sessions/list/seen.js')).isGroupUnread((await import('/sessions/stream/store.js')).store.state.groups.find(g=>g.id==='${a}'))`;

        await wait(unread, "A unread before changing route");
        await openGroup(b);
        await selected(b);
        await until(() => ui.app.watchingGroup(user.id, b), "B visible");
        assert.deepEqual(await ui.inPage("return JSON.stringify(window.reported)"), [b]);
        assert.equal(await evaluate(unread), "true");
        await openGroup(a);
        await selected(a);
        await wait(`!(${unread})`, "A read only on activation");
    },
);

test("Stop stays in its own Group after focus moves to another Group", real, async () => {
    const user = owner(ui.app);

    await reset();
    await ui.page.navigate(ui.base + "/?group=" + a);
    await selected(a);
    await launcherBeside("Research and planning");
    await see(groupBox(b));
    const release = Promise.withResolvers<void>();

    pause = release.promise;

    try {
        await ui.app.groups.send(user, a, { text: "Hold Studio" });
        await ui.app.groups.send(user, b, { text: "Hold Research" });
        await see(groupPane(a) + " .group-stop-btn");
        await see(groupPane(b) + " .group-stop-btn");
        await tap(groupPane(b) + " .session-pane-title");
        await see(groupPane(b) + "[data-active]");
        await tap(groupPane(a) + " .group-stop-btn");
        await until(async () => !(await ui.app.groups.get(user, a)).answering, "Studio stopped");
        assert.equal((await ui.app.groups.get(user, b)).answering, true);
        assert.equal(await evaluate("location.search"), "?group=" + b);
        await tap(groupPane(a) + " .session-pane-title");
        await see(groupPane(b) + ' .pane-head-tab [aria-label="Working"]');
        await ui.page.press("Control+k");
        await see(".launcher input:focus");
        await type(".launcher input", "@Research and planning");
        await wait(
            `document.querySelector('.launcher-state')?.textContent.trim()==='Working'`,
            "launcher shows busy Group",
        );
        await ui.page.press("Escape");
        await ui.page.setViewport(phone);
        await see(slide("group:" + b) + ' [aria-label="Working"]');
    } finally {
        pause = undefined;
        release.resolve();
        await until(async () => !(await ui.app.groups.get(user, b)).answering, "Research finished");
    }

    await see(slide("group:" + b) + ' [aria-label="Unread"]');
    await tap(slide("group:" + b) + " .chat-slide-main");
    await selected(b);
    await tap(slide("group:" + a) + " .chat-slide-main");
    await selected(a);
    assert.equal(
        await evaluate(`!!document.querySelector('${slide("group:" + b)} .chat-tab-mark')`),
        "false",
    );
});

// A fresh poll's hello can replace the connection without a single connection-state transition.
test("a replacement poll restores server Group presence", real, async (t) => {
    const { app, server, page } = ui;

    await reset();
    const [handle] = server.listeners("request") as RequestListener[];
    let polling = false;

    const intercept: RequestListener = (req, res) => {
        if (req.url?.startsWith("/api/events?")) {
            res.writeHead(502).end();

            return;
        }

        if (req.url?.startsWith("/api/poll?")) {
            polling = true;
        }

        handle!(req, res);
    };

    server.off("request", handle!).on("request", intercept);
    t.after(() => {
        server.off("request", intercept).on("request", handle!);
    });
    await page.navigate(ui.base + "/?group=" + a);
    await until(() => polling, "boot via long poll", 5000);
    await selected(a);
    const watching = () => app.watchingGroup(owner(app).id, a);

    await until(watching, "server watches group");
    await ui.app.commands.updateSession(chat, owner(app), { title: "New notes" });
    await wait(
        `performance.getEntriesByType("resource").some(({name})=>name.includes("/api/poll?") && name.includes("session="))`,
        "resumed poll",
    );
    await evaluate(`
        const {store}=await import('/sessions/stream/store.js');
        window.oldStream=store.state.streamId;
        window.dropped=false;
        store.subscribe(state=>{if(state.connection!=="open") window.dropped=true});
        const poll=performance.getEntriesByType("resource").findLast(({name})=>name.includes("/api/poll?") && name.includes("session="));
        if(!poll) throw Error('No completed resumed poll');
        await fetch(poll.name+"&close=1");
    `);
    await wait(
        `(await import('/sessions/stream/store.js')).store.state.streamId !== window.oldStream`,
        "new connection",
    );
    assert.equal(await evaluate("window.dropped"), "false");
    await until(watching, "server watches group again");
});

function restoreMixed() {
    return evaluate(`
        const leaf=(id,active)=>({kind:'leaf',id,tabs:[active],active});
        const root={kind:'split',axis:'row',id:'s',a:leaf('p1',${chat}),b:leaf('p2','group:${a}')};
        localStorage.setItem('nadi.panes.v2',JSON.stringify({version:2,root}));
        localStorage.setItem('nadi.tabs.v1', JSON.stringify([${chat},'group:${a}']));
    `);
}

test(
    "a failed list defers Group admission without erasing saved tabs or panes",
    real,
    async (t) => {
        const [handle] = ui.server.listeners("request") as RequestListener[];
        let failed = false;
        let reads = 0;

        const intercept: RequestListener = (req, res) => {
            if (req.url === "/api/groups") {
                failed = true;
                res.writeHead(503).end();

                return;
            }

            if (req.url?.startsWith("/api/groups/")) {
                reads++;
            }

            handle!(req, res);
        };

        const restore = () => {
            ui.server.off("request", intercept).on("request", handle!);
        };

        await reset();
        await restoreMixed();
        ui.server.off("request", handle!).on("request", intercept);
        t.after(() => {
            if (ui.server.listeners("request").includes(intercept)) {
                restore();
            }
        });
        await ui.page.navigate(ui.base + "/s/" + chat);
        await see(".pane .composer textarea");
        await until(() => failed, "summary failed");
        assert.equal(reads, 0);
        assert.deepEqual(await tabs(), [chat, "group:" + a]);
        restore();
        await evaluate(`await (await import('/sessions/stream/store.js')).refreshGroups()`);
        await see(groupBox(a));
    },
);

test(
    "creation opens one routed thread; deletion cannot remove its neighbor or re-open on refresh",
    real,
    async () => {
        await reset();
        await ui.page.navigate(ui.base + "/?group=" + a);
        await selected(a);
        await launcherBeside("Research and planning");
        await see(groupBox(b));
        await tap(groupPane(a) + " .group-more-btn");
        await tap(groupPane(a) + " .group-more-item:nth-child(3)");
        await see(".group-new input");
        await type(".group-new input", "Workshop");
        await tap(".group-new .group-pick:nth-child(1)");
        await tap(".group-new .group-pick:nth-child(2)");
        // The create response is real. Summary refresh fails after it; retries must never POST again.
        await evaluate(`
            const original=window.fetch;
            window.restoreList=()=>{window.fetch=original};
            window.posts=0;
            window.failures=0;
            window.fetch=(url,init)=>{
                if(url==='/api/groups' && init.method==='POST') window.posts++;
                if(url==='/api/groups' && init.method==='GET') {
                    window.failures++;
                    return Promise.resolve(new Response('{}',{status:503}));
                }
                return original(url,init);
            };
            const button=document.querySelector('.group-new .button.primary');
            button.click(); button.click();
        `);
        await wait("window.failures > 0", "summary fetch failed");
        assert.equal(await evaluate("window.posts"), "1");
        await see('.group-compose textarea[placeholder="Message Workshop…"]');
        const made = (await ui.app.groups.list(owner(ui.app))).find(
            (group) => group.name === "Workshop",
        )!;

        await selected(made.id);
        await see(groupBox(b));
        assert.equal(
            (await ui.app.groups.list(owner(ui.app))).filter((g) => g.name === "Workshop").length,
            1,
        );
        await evaluate("window.restoreList()");
        await ui.app.groups.remove(owner(ui.app), made.id);
        await selected(b);
        await see('.group-compose textarea[placeholder="Message Research and planning…"]');
        assert.equal((await tabs()).includes("group:" + made.id), false);
    },
);

test(
    "leaving New group before its POST returns does not redirect the next chat",
    real,
    async () => {
        await reset();
        await ui.page.navigate(ui.base + "/?group=" + a);
        await selected(a);
        await tap(".group-more-btn");
        await tap(".group-more-item:nth-child(3)");
        await see(".group-new input");
        await type(".group-new input", "Late workshop");
        await tap(".group-new .group-pick:nth-child(1)");
        await tap(".group-new .group-pick:nth-child(2)");
        await evaluate(`
        const original=window.fetch;
        window.fetch=async (url,init)=>{
            const response=await original(url,init);
            if(url==='/api/groups' && init.method==='POST'){
                await new Promise(resolve=>{window.finishCreation=resolve});
            }
            return response;
        };
    `);
        await tap(".group-new .button.primary");
        await wait("typeof window.finishCreation==='function'", "server created group");
        await openGroup(b);
        await selected(b);
        await evaluate(`window.finishCreation(); await new Promise(requestAnimationFrame);`);
        assert.equal(await evaluate("location.search"), "?group=" + b);
    },
);

test("a guest cannot load a Group via URL, restored layout, launcher or drop", real, async (t) => {
    const guest = ui.app.config.addUser("Guest", "guest");

    await reset();
    ui.page = await ui.browsers.open(2);
    await signInAs(ui.page, ui.base, guest.token);
    await restoreMixed();
    let reads = 0;

    const observe: RequestListener = (req) => {
        if (req.url?.startsWith("/api/groups")) {
            reads++;
        }
    };

    ui.server.on("request", observe);
    t.after(() => {
        ui.server.off("request", observe);
    });
    await ui.page.navigate(ui.base + "/?group=" + a);
    await see(".layout");
    await wait(
        `(await import('/sessions/stream/store.js')).store.state.me.role === 'guest' && !location.search`,
        "guest rejects group route",
    );
    await evaluate(`
        const {openBeside}=await import('/sessions/panes/panes.js');
        openBeside('group:${a}');
        const dataTransfer=new DataTransfer();
        dataTransfer.setData('application/x-nadi-session','group:${a}');
        document.querySelector('.pane').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer}));
    `);
    await ui.page.press("Control+Shift+O");
    await see(".launcher input:focus");
    await type(".launcher input", "@Studio");
    assert.equal(
        await evaluate("!!document.querySelector('.group-thread,.launcher-item')"),
        "false",
    );
    assert.equal(reads, 0);
});
