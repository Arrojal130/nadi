// Opt in with NADI_TEST_DOCKER and an already built Computer image ID; no live container or bridge is used.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { dockerFixture, dockerTestEnabled } from "../../computer-docker-fixture.ts";
import { cleanUp, root, until } from "../../helpers.ts";

const input = dockerTestEnabled() ? process.env.NADI_TEST_APP1_IMAGE : undefined;
const fixture = dockerFixture("nadi-computer-app1-test", root);
const { name, docker, image, older, options, inspect } = fixture;
const network = `${name}-apps`;

after(cleanUp);

test(
    "missing and non-internal app bridges do not change ordinary Computer startup",
    { skip: !input },
    async () => {
        assert.match(input!, /^sha256:[a-f0-9]{64}$/);
        const computer = new Computer({ ...options, appNetwork: network });
        let networkId: string | undefined;

        try {
            await docker(["image", "tag", input!, image]);
            await fixture.rememberImage(image);
            const before = await computer.start();
            const beforeStatus = await computer.status();

            await docker(["exec", before, "touch", "/home/nadi/.app1-kept"]);
            assert.match(beforeStatus.message ?? "", /App ports are off/);

            networkId = await docker(["network", "create", network]);
            assert.equal((await computer.recreate()).state, "done");
            const unexposed = await computer.start();

            assert.ok(
                !Object.hasOwn(
                    JSON.parse(await inspect(unexposed, "{{json .NetworkSettings.Networks}}")),
                    network,
                ),
            );
            assert.match((await computer.status()).message ?? "", /App ports are off/);
            assert.ok(
                JSON.parse(await inspect(unexposed, "{{json .NetworkSettings.Networks}}")).bridge,
            );
            assert.equal(await docker(["port", unexposed]), "");
            await docker(["exec", unexposed, "test", "-f", "/home/nadi/.app1-kept"]);
        } finally {
            await computer.close();
            await fixture.cleanup();

            if (networkId) {
                await docker(["network", "rm", networkId]);
            }
        }
    },
);

const exec = (id: string, ...args: string[]) => docker(["exec", id, ...args]);
const page = (id: string, port: number) =>
    exec(id, "curl", "-fsS", "--max-time", "1", `http://127.0.0.1:${port}/`).catch(() => "");

function enrollFixtureApp(id: string) {
    return exec(
        id,
        "python3",
        "-c",
        `
from pathlib import Path
import json
home = Path('/home/nadi')
state = home / '.local/share/nadi-apps'
root = home / 'app1-fixture'
root.mkdir()
(root / 'index.html').write_text('hola')
created = '2026-11-29T20:00:00Z'
with (state / 'runtime_services_live.md').open('a') as file:
    file.write(f'''\n## 12101 — Hola
- **Pointer:** fixture
- **Proyecto:** synthetic
- **Por qué:** test
- **Ruta completa:** \x60{root}\x60
- **Lifecycle:** \x60persistent\x60
- **Creado:** \x60{created}\x60
- **Fecha límite:** \x60null\x60
- **Estado:** owned
- **URL:** https://apps.example.test:12101
''')
launch = dict(cwd=str(root), pointer='fixture', created=created,
              argv=['/usr/bin/python3', '-m', 'http.server', '12101', '--bind', '0.0.0.0'])
(state / 'launch/12101.json').write_text(json.dumps(launch))
`,
    );
}

function editPointer(id: string, from: string, to: string) {
    return exec(
        id,
        "python3",
        "-c",
        `
from pathlib import Path
from sys import argv
path = Path('/home/nadi/.local/share/nadi-apps/runtime_services_live.md')
path.write_text(path.read_text().replace('**Pointer:** ' + argv[1], '**Pointer:** ' + argv[2]))
`,
        from,
        to,
    );
}

async function recoverWhileQueued(computer: Computer, id: string, advance: () => void) {
    const release = computer.hold("fixture work");

    try {
        assert.deepEqual(computer.requestMaintenance("recreate"), { waiting: "recreate" });
        await exec(id, "python3", "-BI", "/opt/nadi/app-home/app_runtime.py", "--stop", "12101");
        assert.equal(await page(id, 12101), "");
        advance();
        await until(
            async () => (await page(id, 12101)) === "hola",
            "watchdog recovery while queued",
        );
        assert.equal((await computer.status()).waiting, "recreate");
        await editPointer(id, "fixture", "changed");
    } finally {
        release();
    }

    await until(
        async () => (await computer.status()).busy?.includes("work in the background") ?? false,
        "unadmitted process protects active work",
    );
    assert.equal(await page(id, 12101), "hola");
    await editPointer(id, "changed", "fixture");
}

const runtimeImage = process.env.NADI_TEST_APP1_RUNTIME_IMAGE;

test(
    "queued Recreate adopts APP1, waits for unadmitted work, and keeps app recovery running",
    { skip: !runtimeImage || !input },
    async () => {
        assert.match(runtimeImage!, /^sha256:[a-f0-9]{64}$/);
        let now = Date.now();
        const computer = new Computer({ ...options, appNetwork: network, now: () => now });
        let networkId: string | undefined;
        const legacy = new Computer({ ...options, image: older });
        let stopWatch: (() => void) | undefined;

        try {
            await docker(["image", "tag", input!, older]);
            await fixture.rememberImage(older);
            const predecessor = await legacy.start();

            assert.equal(await inspect(predecessor, "{{.Image}}"), input);
            await legacy.close();
            await docker(["image", "tag", runtimeImage!, image]);
            await fixture.rememberImage(image);
            networkId = await docker(["network", "create", "--internal", network]);
            stopWatch = computer.watchIdle(100);
            assert.deepEqual(computer.requestMaintenance("recreate"), { waiting: "recreate" });
            await until(
                async () => (await computer.status()).outcome !== undefined,
                "first Recreate",
            );
            assert.equal((await computer.status()).outcome?.state, "done");
            const before = await computer.start();

            assert.notEqual(before, predecessor);
            assert.equal(await inspect(before, "{{.Image}}"), runtimeImage);
            const networks = JSON.parse(
                await inspect(before, "{{json .NetworkSettings.Networks}}"),
            );

            assert.ok(networks.bridge);
            assert.equal(networks[network]?.NetworkID, networkId);
            assert.ok(networks[network].Aliases.includes("nadi-computer"));
            assert.doesNotMatch((await computer.status()).message ?? "", /App ports are off/);

            await until(
                () =>
                    exec(
                        before,
                        "test",
                        "-f",
                        "/home/nadi/.local/share/nadi-apps/run/initialized",
                    ).then(
                        () => true,
                        () => false,
                    ),
                "app watchdog state initialized",
            );
            await enrollFixtureApp(before);
            now += 120_000;
            await until(async () => (await page(before, 12101)) === "hola", "managed app");
            await recoverWhileQueued(computer, before, () => {
                now += 120_000;
            });
            await until(
                async () => (await computer.status()).outcome !== undefined,
                "queued Recreate",
            );
            assert.equal((await computer.status()).outcome?.state, "done");
            const after = await computer.start();

            assert.notEqual(after, before);
            await until(
                async () => (await page(after, 12101)) === "hola",
                "app from retained home",
            );
            assert.equal(await docker(["port", after]), "");
        } finally {
            stopWatch?.();
            await legacy.close();
            await computer.close();
            await fixture.cleanup();

            if (networkId) {
                await docker(["network", "rm", networkId]);
            }
        }
    },
);
