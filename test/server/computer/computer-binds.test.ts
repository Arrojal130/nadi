import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import {
    bindDigest,
    ensureManagedWorkspacesDir,
    hostWorkspaceToComputerPath,
    managedWorkspaceEngine,
    matchesManagedSource,
    mountedBinds,
    mountPoints,
    normalizeMountedBindSource,
    requireNoSubmount,
    validateBinds,
    volumeArgs,
} from "../../../src/server/nadi/computer/computer-binds.ts";

test("folder edits validate paths, sockets, targets and revision without mounting them", async (t) => {
    const root = mkdtempSync("/tmp/c2.");
    const home = join(root, "home");
    const dataDir = join(home, ".noid");
    const source = join(home, "source with spaces");
    const socketDir = join(root, "socket");
    const row = { source, target: "/mnt/share", mode: "ro" };

    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(source, { recursive: true });
    mkdirSync(socketDir);
    symlinkSync(socketDir, join(source, "link"));
    mkdirSync(join(source, "nested"));
    const config = new ConfigStore(dataDir);
    const socket = createServer();

    await new Promise<void>((resolve) => socket.listen(join(socketDir, "here.sock"), resolve));

    try {
        for (const [bad, message] of [
            ...["/", "/run", home, dataDir, root].map(
                (path) => [[{ ...row, source: path }], /refused/i] as const,
            ),
            [[{ ...row, source: socketDir }], /socket found/i],
            [[{ ...row, source: join(root, "missing") }], /does not exist/i],
            [[{ ...row, source: join(root, "with,comma") }], /without commas/i],
            [[{ ...row, source: join(root, "with:colon") }], /colons/i],
            [[{ ...row, source: `${source}/link/..` }], /must not contain \.\./i],
            [[row, row], /duplicates/i],
            [[row, { ...row, target: `${row.target}/nested` }], /inside one another/i],
            [[{ ...row, target: "/opt/pi-env/replaced" }], /runtime/i],
            [[{ ...row, target: "/nadi" }], /subfolder of \/opt, \/mnt or \/srv/i],
            [[{ ...row, target: "/nadi/bots" }], /subfolder of \/opt, \/mnt or \/srv/i],
            [[{ ...row, target: "/mnt/agents-workspaces" }], /retired/i],
            [[{ ...row, target: "/home/noid/share" }], /subfolder of \/opt, \/mnt or \/srv/i],
            [[{ ...row, mode: "write" }], /read-only or read-write/i],
        ] as const) {
            await assert.rejects(validateBinds(bad, { home, dataDir }), message);
        }

        await assert.rejects(validateBinds([row], { home, dataDir }, 1), /scan limit of 1 /i);
        const rows = await validateBinds([row], { home, dataDir }, 2);

        assert.deepEqual(rows, [row]);
        assert.deepEqual(config.saveComputerBinds(0, rows, 2), {
            revision: 1,
            binds: [row],
            scanLimit: 2,
        });
        assert.throws(() => config.saveComputerBinds(0, []), { status: 409 });
        const loaded = new ConfigStore(dataDir);

        assert.equal(loaded.computerBinds.scanLimit, 2);
        assert.equal(
            loaded.saveComputerBinds(1, rows).scanLimit,
            2,
            "older clients keep the limit",
        );
    } finally {
        socket.close();
    }
});

test("neither default store nor its resolved tree can be shared when another store is active", async (t) => {
    const root = mkdtempSync("/tmp/c2.");
    const home = join(root, "home");
    const dataDir = join(root, "active-store");
    const workspace = join(home, "workspace");

    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir);
    const row = { source: workspace, target: "/mnt/share", mode: "ro" };

    for (const name of [".nadi", ".noid"]) {
        const parent = join(root, `storage${name}`);
        const store = join(parent, "store");
        const child = join(store, "uploads");
        const alias = join(home, name);

        mkdirSync(child, { recursive: true });
        symlinkSync(store, alias, "dir");

        for (const source of [alias, store, parent, child]) {
            await assert.rejects(
                validateBinds([{ ...row, source }], { home, dataDir }),
                /refused/i,
            );
        }
    }

    assert.deepEqual(await validateBinds([row], { home, dataDir }), [row]);
});

test("an escaped mount point below the source is refused, but the source mount itself is allowed", () => {
    const mounts = mountPoints(
        "23 20 8:1 /source /tmp/has\\040space/nested rw - ext4 /dev/sda rw\n",
    );

    assert.throws(() => requireNoSubmount("/tmp/has space", mounts), /mounted filesystem/);
    assert.doesNotThrow(() => requireNoSubmount("/tmp/has space/nested", mounts));
});

test("managed ~/Nadi/computer provisioning enforces non-symlink/non-overlap without socket tree walks, and user binds cannot overlap ~/Nadi", async (t) => {
    const root = mkdtempSync("/tmp/c2-managed.");
    const home = join(root, "home");
    const dataDir = join(home, ".nadi");

    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(dataDir, { recursive: true });
    const computerDir = ensureManagedWorkspacesDir({ home, dataDir });

    assert.equal(computerDir, join(home, "Nadi", "computer"));

    for (const sub of [
        join(home, "Nadi"),
        computerDir,
        join(computerDir, "bots"),
        join(computerDir, "shared"),
    ]) {
        await assert.rejects(
            validateBinds([{ source: sub, target: "/mnt/share", mode: "ro" }], { home, dataDir }),
            /refused/i,
        );
    }

    // Fast managed validation must NOT walk sockets inside ~/Nadi/computer.
    const sockDir = join(computerDir, "bots", "sockbot");

    mkdirSync(sockDir, { recursive: true });
    const sock = createServer();

    await new Promise<void>((resolve) => sock.listen(join(sockDir, "app.sock"), resolve));

    try {
        assert.equal(ensureManagedWorkspacesDir({ home, dataDir }), computerDir);
    } finally {
        sock.close();
    }

    // Reject overlap with Host bot workspaces (including broader ancestors like ~) and dataDir, and reject symlink components.
    assert.throws(() => ensureManagedWorkspacesDir({ home, dataDir }, [home]), /overlaps Host bot/);
    assert.throws(
        () => ensureManagedWorkspacesDir({ home, dataDir }, [join(home, "Nadi")]),
        /overlaps Host bot/,
    );
    assert.throws(
        () => ensureManagedWorkspacesDir({ home, dataDir }, [join(computerDir, "bots", "om")]),
        /overlaps Host bot/,
    );
    assert.throws(() => ensureManagedWorkspacesDir({ home, dataDir: computerDir }), /Refused/);

    const linkHome = join(root, "link-home");

    mkdirSync(linkHome, { recursive: true });
    symlinkSync(join(root, "home", "Nadi"), join(linkHome, "Nadi"));
    assert.throws(
        () => ensureManagedWorkspacesDir({ home: linkHome, dataDir }),
        /real directory, not a link/,
    );
});

test("managedWorkspaceEngine allows Linux native rootful and local macOS/Windows Docker Desktop while excluding WSL, remote and rootless", async (t) => {
    const env = { ...process.env, DOCKER_HOST: undefined as string | undefined };

    t.mock.property(process, "env", env);

    const linuxDocker =
        (os: string, security: string[] = []) =>
        async (args: readonly string[]) =>
            args[0] === "context"
                ? "unix:///var/run/docker.sock default"
                : JSON.stringify([os, security]);

    const desktopDocker =
        (endpoint: string, ctx: string, os: string, type = "linux", security: string[] = []) =>
        async (args: readonly string[]) =>
            args[0] === "context"
                ? JSON.stringify([endpoint, ctx])
                : JSON.stringify([os, type, security]);

    assert.equal(
        (await managedWorkspaceEngine(linuxDocker("Ubuntu"), false, "linux"))?.kind,
        "linux",
    );
    assert.equal(
        (await managedWorkspaceEngine(linuxDocker("Fedora", ["name=selinux"]), false, "linux"))
            ?.relabel,
        true,
    );
    // WSL (Linux platform talking to Windows Docker Desktop) is explicitly excluded.
    assert.equal(
        await managedWorkspaceEngine(linuxDocker("Docker Desktop"), false, "linux"),
        undefined,
    );
    assert.equal(
        await managedWorkspaceEngine(linuxDocker("Ubuntu", ["name=rootless"]), false, "linux"),
        undefined,
    );

    const winEngine = await managedWorkspaceEngine(
        desktopDocker(
            "npipe:////./pipe/dockerDesktopLinuxEngine",
            "desktop-linux",
            "Docker Desktop",
        ),
        false,
        "win32",
    );

    assert.equal(winEngine?.kind, "desktop");
    assert.equal(winEngine?.relabel, false);
    assert.equal(winEngine?.context, "desktop-linux");

    const macEngine = await managedWorkspaceEngine(
        desktopDocker(
            "unix:///Users/alice/.docker/run/docker.sock",
            "desktop-linux",
            "Docker Desktop",
        ),
        false,
        "darwin",
    );

    assert.equal(macEngine?.kind, "desktop");
    assert.equal(
        await managedWorkspaceEngine(
            desktopDocker(
                "npipe:////./pipe/dockerDesktopLinuxEngine",
                "desktop-linux",
                "Docker Desktop",
                "windows",
            ),
            false,
            "win32",
        ),
        undefined,
    );
    assert.equal(
        await managedWorkspaceEngine(
            desktopDocker(
                "npipe:////./pipe/dockerDesktopLinuxEngine",
                "desktop-linux",
                "Docker Desktop",
                "linux",
                ["name=rootless"],
            ),
            false,
            "win32",
        ),
        undefined,
    );
    assert.equal(
        await managedWorkspaceEngine(
            desktopDocker("npipe:////remote/pipe/docker_engine", "default", "Docker Desktop"),
            false,
            "win32",
        ),
        undefined,
    );
    assert.equal(
        await managedWorkspaceEngine(
            desktopDocker(
                "npipe:////./pipe/dockerDesktopLinuxEngine",
                "desktop-linux",
                "Docker Desktop",
            ),
            true,
            "win32",
        ),
        undefined,
    );
    env.DOCKER_HOST = "tcp://127.0.0.1:2375";
    assert.equal(
        await managedWorkspaceEngine(
            desktopDocker(
                "npipe:////./pipe/dockerDesktopLinuxEngine",
                "desktop-linux",
                "Docker Desktop",
            ),
            false,
            "win32",
        ),
        undefined,
    );
});

test("managed source normalization handles Windows/macOS Docker Desktop VM paths, --mount args for colons, and Host-to-container conversion", () => {
    const winExpected = "C:\\Users\\Alice\\Nadi\\computer";

    for (const raw of [
        winExpected,
        "c:\\users\\alice\\nadi\\computer\\",
        "c:/Users/Alice/Nadi/computer",
        "/run/desktop/mnt/host/c/Users/Alice/Nadi/computer",
        "/host_mnt/c/Users/Alice/Nadi/computer",
        "\\\\?\\C:\\Users\\Alice\\Nadi\\computer",
    ]) {
        assert.equal(matchesManagedSource(raw, winExpected, "win32"), true, raw);
        assert.equal(normalizeMountedBindSource(raw, "/nadi", winExpected, "win32"), winExpected);
    }

    for (const bad of [
        "/run/desktop/mnt/host/d/Users/Alice/Nadi/computer",
        "/run/desktop/mnt/host/c/Users/Alice/Nadi/computer/bots",
        "/run/desktop/mnt/host/c/Users/Alice/Nadi/computer/../computer",
    ]) {
        assert.equal(matchesManagedSource(bad, winExpected, "win32"), false, bad);
        assert.equal(normalizeMountedBindSource(bad, "/nadi", winExpected, "win32"), bad);
    }

    const macExpected = "/Users/alice/Nadi/computer";

    assert.equal(
        normalizeMountedBindSource(
            "/host_mnt/Users/alice/Nadi/computer",
            "/nadi",
            macExpected,
            "darwin",
        ),
        macExpected,
    );
    assert.equal(
        matchesManagedSource(
            "/private/var/folders/x/Nadi/computer",
            "/var/folders/x/Nadi/computer",
            "darwin",
        ),
        true,
    );
    assert.equal(
        matchesManagedSource(
            "/host_mnt/home/alice/Nadi/computer",
            "/home/alice/Nadi/computer",
            "linux",
        ),
        false,
    );
    assert.deepEqual(
        mountedBinds(
            [
                {
                    Type: "bind",
                    Source: "/run/desktop/mnt/host/c/Users/Alice/Nadi/computer",
                    Destination: "/nadi",
                    RW: true,
                },
            ],
            winExpected,
            "win32",
        ),
        [{ source: winExpected, target: "/nadi", mode: "rw" }],
    );

    assert.deepEqual(volumeArgs([{ source: winExpected, target: "/nadi", mode: "rw" }], false), [
        "--mount",
        `type=bind,source=${winExpected},target=/nadi`,
    ]);
    assert.deepEqual(
        volumeArgs(
            [{ source: "C:\\Users\\Smith, Jane\\Nadi\\computer", target: "/nadi", mode: "rw" }],
            false,
        ),
        ["--mount", 'type=bind,"source=C:\\Users\\Smith, Jane\\Nadi\\computer",target=/nadi'],
    );
    assert.deepEqual(
        volumeArgs([{ source: "/home/alice/Nadi/computer", target: "/nadi", mode: "rw" }], true),
        ["--volume", "/home/alice/Nadi/computer:/nadi:rw,z"],
    );

    assert.equal(
        hostWorkspaceToComputerPath(
            "c:\\users\\alice\\nadi\\computer\\bots\\om\\sub",
            winExpected,
            "win32",
        ),
        "/nadi/bots/om/sub",
    );
    assert.equal(
        hostWorkspaceToComputerPath("C:\\Users\\Alice\\Nadi\\bots\\om", winExpected, "win32"),
        "",
    );

    const winUpper = [
        { source: "C:\\Users\\Alice\\Nadi\\computer", target: "/nadi", mode: "rw" as const },
    ];
    const winLower = [
        { source: "C:\\Users\\Alice\\nadi\\computer", target: "/nadi", mode: "rw" as const },
    ];
    const winRo = [
        { source: "C:\\Users\\Alice\\Nadi\\computer", target: "/nadi", mode: "ro" as const },
    ];

    assert.equal(bindDigest(winUpper, "win32"), bindDigest(winLower, "win32"));
    assert.notEqual(bindDigest(winUpper, "win32"), bindDigest(winRo, "win32"));
    assert.notEqual(
        bindDigest([{ source: "/home/alice/Nadi/computer", target: "/nadi", mode: "rw" }], "linux"),
        bindDigest([{ source: "/home/alice/nadi/computer", target: "/nadi", mode: "rw" }], "linux"),
    );
});
