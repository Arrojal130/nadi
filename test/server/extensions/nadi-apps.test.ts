import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { withoutClassify } from "../../../src/server/extension-runtime/reload.ts";
import { createHandler } from "../../../src/server/http.ts";
import { Computer, ComputerAppError } from "../../../src/server/nadi/computer/computer.ts";
import { cleanUp, openApp, owner, scriptedModel } from "../../helpers.ts";

const CONTAINER = "apps-test-computer";
const ID = "a".repeat(64);
const ports = Array.from({ length: 10 }, (_, index) => ({
    port: 12100 + index,
    status: "open" as const,
    registered: true,
    enrolled: true,
    title: `Fixture ${index}`,
    project: null,
    purpose: null,
    lifecycle: null,
    deadline: null,
    dataPath: null,
    routes: [],
    internalUrl: `http://nadi-computer:${12100 + index}/`,
}));

function computerFixture(appNetwork: string | undefined = "apps-test-network") {
    const executions: string[][] = [];
    const fixture = {
        running: true,
        attached: true,
        networkId: ID,
        status: JSON.stringify({ ports }),
        statusError: "",
        stopError: "",
        now: 100,
    };
    const computer = new Computer(
        { container: CONTAINER, appNetwork, now: () => fixture.now },
        async (args) => {
            const name = args.at(-1);

            switch (args[0]) {
                case "inspect":
                    if (name !== CONTAINER) {
                        throw new Error(`No such container: ${name}`);
                    }

                    return JSON.stringify({
                        id: ID,
                        image: "fixture",
                        imageId: `sha256:${ID}`,
                        state: fixture.running ? "running" : "exited",
                        running: fixture.running,
                        labels: { "nadi.computer": "1" },
                        mounts: [
                            {
                                Type: "volume",
                                Driver: "local",
                                RW: true,
                                Name: `${CONTAINER}-home`,
                                Destination: "/home/nadi",
                            },
                        ],
                        networks: fixture.attached && appNetwork ? { [appNetwork]: {} } : {},
                    });
                case "network":
                    return fixture.networkId;

                case "exec": {
                    assert.equal(args[3], ID);
                    const mode = args.slice(args.indexOf("/opt/nadi/app-home/app_runtime.py") + 1);

                    executions.push([...mode]);
                    const error = mode[0] === "--status" ? fixture.statusError : fixture.stopError;

                    if (error) {
                        throw new Error(error);
                    }

                    return mode[0] === "--status" ? fixture.status : "";
                }

                default:
                    assert.fail(`Unexpected Docker operation: ${args[0]}`);
            }
        },
    );

    return { computer, fixture, executions };
}

test("app status does not wake the Computer and verifies the internal network", async () => {
    const disabled = computerFixture("");

    assert.equal((await disabled.computer.appsSnapshot()).state, "unconfigured");
    assert.deepEqual(disabled.executions, []);

    const { computer, fixture, executions } = computerFixture();

    fixture.running = false;
    const stopped = await computer.appsSnapshot();

    assert.equal(stopped.state, "stopped");
    assert.deepEqual(
        stopped.ports.map(({ port }) => port),
        ports.map(({ port }) => port),
    );
    assert.ok(
        stopped.ports.every(
            ({ status, registered, enrolled }) => status === "closed" && !registered && !enrolled,
        ),
    );
    fixture.running = true;
    fixture.attached = false;
    assert.equal((await computer.appsSnapshot()).state, "detached");
    fixture.attached = true;
    fixture.networkId = "";
    assert.equal((await computer.appsSnapshot()).state, "detached");
    assert.deepEqual(executions, []);
});

test("app status handles older images, coalesces probes and expires the cache", async () => {
    const { computer, fixture, executions } = computerFixture();

    fixture.statusError = "app_runtime.py: error: unrecognized arguments: --status";
    assert.equal((await computer.appsSnapshot()).state, "image-outdated");
    fixture.statusError = "";
    executions.length = 0;
    const [first, second] = await Promise.all([
        computer.appsSnapshot({ fresh: true }),
        computer.appsSnapshot(),
    ]);

    assert.equal(first.state, "ready");
    assert.deepEqual(first.ports, ports);
    assert.deepEqual(second, first);
    fixture.now += 9_999;
    assert.equal((await computer.appsSnapshot()).checkedAt, first.checkedAt);
    assert.deepEqual(executions, [["--status"]]);
    fixture.now += 1;
    assert.equal((await computer.appsSnapshot()).checkedAt, fixture.now);
    assert.deepEqual(executions, [["--status"], ["--status"]]);
});

test("restart stops only the enrolled port, ticks immediately, and refreshes the directory", async () => {
    const { computer, fixture, executions } = computerFixture();

    await assert.rejects(computer.restartApp(12109.5), { code: "invalid-port" });
    fixture.running = false;
    await assert.rejects(computer.restartApp(12100), { code: "unavailable" });
    assert.deepEqual(executions, []);
    fixture.running = true;
    fixture.stopError = "App watchdog refused";
    await assert.rejects(computer.restartApp(12101), { code: "not-enrolled" });
    assert.deepEqual(executions, [["--stop", "12101"]]);
    fixture.stopError = "docker daemon timeout";
    await assert.rejects(computer.restartApp(12101), { code: "failed" });
    fixture.stopError = "";
    await computer.appsSnapshot();
    fixture.now += 1;
    executions.length = 0;
    assert.equal((await computer.restartApp(12101)).checkedAt, fixture.now);
    assert.deepEqual(executions, [["--stop", "12101"], [], ["--status"]]);
});

test("Apps HTTP routes are opt-in, owner-only, and persist the validated public host", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(async () => {
        await app.close();
        cleanUp();
    });
    const ready = { state: "ready", checkedAt: 123, ports } as const;
    const read = t.mock.method(app.computer, "appsSnapshot", async () => ready);
    let restartError: ComputerAppError | undefined;
    const restart = t.mock.method(app.computer, "restartApp", async () => {
        if (restartError) {
            throw restartError;
        }

        return ready;
    });
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    assert.ok(address && typeof address === "object");
    const guest = app.config.addUser("Guest", "guest");
    const call = (path: string, method = "GET", body?: unknown, guestRequest = false) =>
        fetch(`http://127.0.0.1:${address.port}/api/x/nadi-apps/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${guestRequest ? guest.token : app.config.ownerToken}`,
                "x-nadi": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

    assert.equal((await call("status")).status, 404);
    await app.setExtensionEnabled(owner(app), "nadi-apps.ts", true);
    assert.equal((await call("status", "GET", undefined, true)).status, 404);
    assert.equal((await call("restart", "POST", { port: 12100 }, true)).status, 404);
    assert.equal((await call("settings", "PUT", { publicHost: "guest.test" }, true)).status, 404);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(restart.mock.callCount(), 0);
    assert.deepEqual(await (await call("status?fresh=1")).json(), {
        snapshot: ready,
        settings: { publicHost: "" },
    });
    assert.deepEqual(read.mock.calls[0]?.arguments, [{ fresh: true }]);
    assert.equal((await call("restart", "POST", { port: "12100" })).status, 400);
    assert.equal(restart.mock.callCount(), 0);
    assert.deepEqual(await (await call("restart", "POST", { port: 12100 })).json(), {
        snapshot: ready,
    });
    assert.deepEqual(restart.mock.calls[0]?.arguments, [12100]);

    for (const [code, status] of [
        ["not-enrolled", 409],
        ["unavailable", 503],
    ] as const) {
        restartError = new ComputerAppError(code, "Fixture refusal");
        assert.equal((await call("restart", "POST", { port: 12100 })).status, status);
    }

    const settings = { publicHost: "computer.example.test" };

    assert.deepEqual(await (await call("settings", "PUT", settings)).json(), { settings });

    for (const publicHost of [
        "https://example.test",
        "example.test:12100",
        "example.test/path",
        "example.test\n",
    ]) {
        assert.equal((await call("settings", "PUT", { publicHost })).status, 400);
    }

    assert.deepEqual(await (await call("status")).json(), { snapshot: ready, settings });
    assert.equal((await call("settings", "PUT", { publicHost: "" })).status, 200);
});

test("the drop-in host cannot obtain the Computer Apps capability, even by reflection", () => {
    const host = withoutClassify({ computerApps: computerFixture().computer } as never);

    assert.equal(host.computerApps, undefined);
    assert.equal("computerApps" in host, false);
    assert.equal(Object.getOwnPropertyDescriptor(host, "computerApps"), undefined);
    assert.ok(!Reflect.ownKeys(host).includes("computerApps"));
});
