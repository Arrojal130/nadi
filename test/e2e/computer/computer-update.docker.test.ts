// Opt in with NADI_TEST_DOCKER=docker. Both image tags and the computer belong to this one run.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { dockerFixture, dockerTestEnabled } from "../../computer-docker-fixture.ts";
import { cleanUp, root, until } from "../../helpers.ts";

const enabled = dockerTestEnabled();
const fixture = dockerFixture("nadi-computer-update-test", root);
const { name, image, older, options, docker, identity } = fixture;
const read = (path: string) => docker(["exec", name, "cat", path]);

after(async () => {
    try {
        if (enabled) {
            await fixture.cleanup();
        }
    } finally {
        cleanUp();
    }
});

test(
    "an idle update replaces the computer, preserving its volumes and pi-env access",
    { skip: !enabled },
    async (t) => {
        await fixture.warm();
        const old = new Computer({ ...options, image: older });

        await old.build();
        await fixture.rememberImage(older);
        const computer = new Computer({ ...options, idleMs: 1 });
        const recovered = new Computer(options);

        t.after(async () => {
            await Promise.all([computer.close(), old.close(), recovered.close()]);
        });
        await old.start();
        const before = await identity();

        t.diagnostic(`before ${before}`);
        await docker([
            "exec",
            name,
            "sh",
            "-c",
            "echo home > ~/.kept && echo brew > /home/linuxbrew/.kept",
        ]);
        await old.stop();
        assert.equal(
            await computer.start(),
            before.split(" ")[0],
            "lazy start keeps the last-good ID",
        );
        assert.match(computer.updatePending ?? "", /Restart/);
        const unwatch = computer.watchIdle(100);

        try {
            await until(
                async () => (await computer.status()).outcome?.state === "done",
                "automatic update",
                30_000,
            );
        } finally {
            unwatch();
        }

        const switched = await identity();
        const [beforeId, beforeImage, ...beforeVolumes] = before.split(" ");
        const [switchedId, switchedImage, ...switchedVolumes] = switched.split(" ");

        t.diagnostic(`after ${switched}`);
        assert.notEqual(beforeId, switchedId);
        assert.notEqual(
            beforeImage,
            switchedImage,
            "the engine switched to the distinct prepared image ID",
        );
        assert.deepEqual(beforeVolumes.sort(), switchedVolumes.sort());
        assert.equal(await fixture.inspect(name, "{{.Config.Image}}"), image);
        const toolRead = await computer.env("/home/nadi").readTextFile(".kept", BACKGROUND_CONTEXT);

        assert.equal(toolRead.ok && toolRead.value, "home\n");
        await computer.stop();
        await docker(["rename", name, `${name}-previous`]);
        assert.equal(await recovered.start(), switchedId);
        assert.equal(await read("/home/nadi/.kept"), "home");
        assert.equal(await read("/home/linuxbrew/.kept"), "brew");
    },
);
