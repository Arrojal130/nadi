import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import {
    agentFileFolder,
    agentFilePolicy,
    agentFrontmatter,
    loadAgentFiles,
    MAX_AGENT_FILE_BYTES,
} from "../../../../src/server/nadi/agent-files/agent-files.ts";
import {
    compareAndReplaceAgentFile,
    editAgentFile,
    type FilePatch,
    NADI_SAVE,
    previewAgentFileEdit,
    previewNamespaceOverride,
    readAgentFileForEdit,
} from "../../../../src/server/nadi/agent-files/agent-file-edit.ts";
import { parseProfileModel } from "../../../../src/server/nadi/bots/profile-model.ts";
import { skillSelection } from "../../../../src/server/nadi/skills/skill-policy.ts";

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "cfg-migrate."));
    const profiles = join(root, "agents");
    const scratch = join(root, "private");
    const file = join(profiles, "scout.md");

    mkdirSync(profiles);
    mkdirSync(scratch, { mode: 0o700 });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const call = (action: string, args: string[] = [], target = file, env?: NodeJS.ProcessEnv) =>
        spawnSync(
            process.execPath,
            ["scripts/agent-files/migrate-agent-file.ts", action, target, scratch, ...args],
            { encoding: "utf8", env },
        );

    const ok = (action: string, args?: string[]) => {
        const result = call(action, args);

        assert.equal(result.status, 0, result.stderr);

        return JSON.parse(result.stdout);
    };

    return { profiles, scratch, file, call, ok };
}

const redactFixture = "synthetic-private-body";

function readPolicy(profiles: string) {
    const { files, unreadablePaths } = loadAgentFiles([profiles]);

    assert.equal(unreadablePaths.size, 0);
    assert.equal(files.length, 1);
    const { settingsNotices: _notices, ...policy } = files[0]!;

    return policy;
}

const has = (tool: string) => spawnSync(tool, ["--version"]).status === 0;
const attributesAvailable = has("getfattr");
const migrationOnly = { skip: !attributesAvailable && "getfattr is required by migration" };

test("migration binds readback and guards recovery", migrationOnly, (t) => {
    const { profiles, scratch, file, call, ok } = fixture(t);
    const before = [
        "---",
        "name: scout",
        "description: Synthetic fixture",
        "model: faux/faux-1",
        "thinking: medium",
        "noidFolder: /tmp",
        "tools: 'read, bash'",
        "excludeTools: bash",
        "skills: alpha",
        "delegates: [builder]",
        "mcp: [fixture-server]",
        "toolGroups: [core-coding]",
        "preloadSkills: alpha",
        "codemodeTools: read",
        "system: {mail: false}",
        "---",
        redactFixture,
        "",
    ].join("\r\n");

    writeFileSync(file, before);
    chmodSync(file, 0o640);
    const readback = join(scratch, "readback.json");
    const original = join(scratch, "before.bin");
    const policy = readPolicy(profiles);
    const preview = ok("preview", ["other:read", "pi:read", "pi:edit"]);
    const candidate = readFileSync(join(scratch, "candidate.txt"), "utf8");
    const { path, before: from, after: to } = preview;
    const confirm = {
        path,
        before: from,
        after: to,
        passed: ["other:read", "pi:edit", "pi:read"],
    };

    assert.equal(preview.state, "preview");
    assert.equal(path, file);
    assert.match(candidate, /^nadi: \{[^\r\n]*toolGroups:/m);
    assert.match(candidate, /^tools: 'read, bash'\r$/m);
    assert.ok(candidate.endsWith(`---\r\n${redactFixture}\r\n`));
    assert.equal(readFileSync(file, "utf8"), before);
    assert.match(call("apply").stderr, /Missing owner reader\/editor readback/);
    writeFileSync(readback, JSON.stringify({ ...confirm, after: "0".repeat(64) }));
    assert.match(call("apply").stderr, /not for this path and both preview revisions/);
    writeFileSync(readback, JSON.stringify({ ...confirm, path: `${file}.elsewhere` }));
    assert.match(call("apply").stderr, /not for this path and both preview revisions/);
    writeFileSync(readback, JSON.stringify({ ...confirm, passed: ["other:read", "pi:read"] }));
    assert.match(call("apply").stderr, /Not all required/);
    assert.equal(existsSync(original), false);
    assert.equal(readFileSync(file, "utf8"), before);
    writeFileSync(readback, JSON.stringify(confirm));

    writeFileSync(original, "unverified preimage", { mode: 0o600 });
    assert.match(call("apply").stderr, /private beforeimage does not match/);
    assert.equal(readFileSync(file, "utf8"), before);
    rmSync(original);
    assert.equal(ok("status").state, "before");
    assert.equal(ok("apply").state, "applied");
    assert.equal(readFileSync(original, "utf8"), before);
    assert.equal(statSync(original).mode & 0o777, 0o600);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(readFileSync(file, "utf8"), candidate);
    assert.deepEqual(readPolicy(profiles), policy);
    assert.equal(ok("status").state, "after");
    assert.equal(ok("apply").state, "already-applied");
    assert.equal(ok("preview", ["nadi-only"]).state, "no-change");
    assert.equal(ok("restore").state, "restored");
    assert.equal(readFileSync(file, "utf8"), before);

    // The same on-disk state as an interruption after writing the preimage, before rename.
    assert.equal(ok("apply").state, "applied");
    assert.equal(ok("restore").state, "restored");

    const edited = before + "independent edit\r\n";

    writeFileSync(file, edited);
    assert.equal(ok("status").state, "unknown");
    assert.match(call("apply").stderr, /changed since preview/);
    assert.match(call("restore").stderr, /reconcile edits manually/);
    assert.equal(readFileSync(file, "utf8"), edited);
});

test("offline preview refuses unsafe agent files", unixScratch(), (t) => {
    const { file, call, ok, scratch } = fixture(t);
    const blocked = [
        "toolGroups: [wrong]\nnoid: {toolGroups: [core-coding]}",
        `noid: {system: [${redactFixture}]}`,
        "noidFolder: not-absolute",
        "x: " + "x".repeat(MAX_AGENT_FILE_BYTES),
    ];

    for (const header of blocked) {
        const source = `---\n${header}\n---\n${redactFixture}\n`;

        writeFileSync(file, source);
        const refused = call("preview", ["nadi-only"]);

        assert.equal(refused.status, 1);
        assert.equal(refused.stdout, "");
        assert.doesNotMatch(refused.stderr, /synthetic-private-body/);
        assert.equal(readFileSync(file, "utf8"), source);
        assert.equal(existsSync(join(scratch, "preview.json")), false);
    }

    const link = `${file}-linked.md`;

    symlinkSync(file, link);
    assert.equal(call("preview", ["nadi-only"], link).status, 1);
    writeFileSync(
        file,
        "---\ntoolGroups: [core-coding]\nnoid: {toolGroups: [core-coding]}\n---\nEqual.\n",
    );
    assert.equal(ok("preview", ["nadi-only"]).state, "preview");
    assert.doesNotMatch(readFileSync(join(scratch, "candidate.txt"), "utf8"), /^toolGroups:/m);
});

test(
    "migration refuses unchecked permissions and preserves named ACLs on refused apply and restore",
    {
        skip:
            (!attributesAvailable || !has("setfacl") || !has("getfacl")) &&
            "requires Linux attribute and ACL tools",
    },
    (t) => {
        const { file, scratch, call, ok, profiles } = fixture(t);
        const source =
            "---\npreloadSkills: alpha\nnoid: {system: {mail: false}}\n---\nSynthetic.\n";
        const named = process.getuid?.() === 65534 ? 65533 : 65534;

        writeFileSync(file, source);
        chmodSync(file, 0o640);
        const { path, before, after } = ok("preview", ["nadi-only"]);

        writeFileSync(
            join(scratch, "readback.json"),
            JSON.stringify({ path, before, after, passed: [] }),
        );

        const acl = (tool: string, args: string[]) => {
            const result = spawnSync(tool, [...args, "--", file], { encoding: "utf8" });

            assert.equal(result.status, 0, result.stderr);

            return result.stdout;
        };

        const grant = () => {
            acl("setfacl", ["-m", `u:${named}:r--`]);
            const permissions = acl("getfacl", ["-c", "-p", "-n"]);

            assert.ok(permissions.includes(`user:${named}:r--`));

            return permissions;
        };

        const deny = (action: string, bytes: string) => {
            const beforeAcl = grant();
            const denied = call(action);

            assert.equal(denied.status, 1);
            assert.match(denied.stderr, /unsupported access ACL/i);
            assert.equal(readFileSync(file, "utf8"), bytes);
            assert.equal(acl("getfacl", ["-c", "-p", "-n"]), beforeAcl);
        };

        deny("apply", source);
        acl("setfacl", ["-b"]);
        const unchecked = call("apply", [], file, { ...process.env, PATH: "" });

        assert.equal(unchecked.status, 1);
        assert.match(unchecked.stderr, /cannot verify permission metadata/i);
        assert.equal(existsSync(join(scratch, "before.bin")), false);
        ok("apply");
        const migrated = readFileSync(file, "utf8");

        deny("restore", migrated);
        acl("setfacl", ["-b"]);
        ok("restore");
        assert.equal(readFileSync(file, "utf8"), source);
        assert.deepEqual(loadAgentFiles([profiles]).files[0]?.toolSelection.system, {
            mail: false,
        });
    },
);

test("guarded save works without Linux metadata tools on Windows and macOS", (t) => {
    const { file: fixtureFile } = fixture(t);
    const file = join(realpathSync(dirname(fixtureFile)), "scout.md");
    const run = childProcess.spawnSync;
    const noHelper = t.mock.method(childProcess, "spawnSync", ((
        command: string,
        ...args: unknown[]
    ) => {
        if (command === "getfattr") {
            return { status: null, error: new Error("Fixture: getfattr unavailable") };
        }

        return Reflect.apply(run, childProcess, [command, ...args]);
    }) as typeof spawnSync);

    syncBuiltinESMExports();

    try {
        for (const platform of ["linux", "win32", "darwin"] as const) {
            const runAs = t.mock.property(process, "platform", platform);
            const original = "---\nname: Fixture\n---\nBefore.\n";

            writeFileSync(file, original);
            const before = readAgentFileForEdit(file);
            const save = () =>
                editAgentFile(
                    file,
                    before.revision,
                    { instructions: "After." },
                    { guardPermissions: true },
                );

            if (platform === "linux") {
                assert.throws(save, /Cannot verify permission metadata/);
                assert.equal(readFileSync(file, "utf8"), original);
            } else {
                assert.equal(save(), true);
                assert.match(readFileSync(file, "utf8"), /After\./);
                assert.throws(save, /changed/);
            }

            runAs.mock.restore();
        }

        assert.equal(noHelper.mock.callCount(), 1);
    } finally {
        noHelper.mock.restore();
        syncBuiltinESMExports();
    }
});

test("staging preserves mode or refuses a failed SELinux stage", unixStage(), (t) => {
    const { file, profiles } = fixture(t);
    const original = "Synthetic original.\n";
    const candidate = "Synthetic replacement.\n";

    writeFileSync(file, original);
    chmodSync(file, 0o640);
    const run = childProcess.spawnSync;
    const noHelper = t.mock.method(childProcess, "spawnSync", ((
        command: string,
        ...args: unknown[]
    ) => {
        if (command === "/usr/bin/python3") {
            return { status: null, error: new Error("Fixture: helper unavailable") };
        }

        return Reflect.apply(run, childProcess, [command, ...args]);
    }) as typeof spawnSync);

    syncBuiltinESMExports();

    try {
        const check = (temporary: string) => {
            assert.equal(statSync(dirname(temporary)).mode & 0o777, 0o700);
            assert.equal(statSync(temporary).mode & 0o777, 0o600);
        };

        const before = readAgentFileForEdit(file);

        assert.throws(
            () =>
                compareAndReplaceAgentFile(file, before, candidate, {
                    check,
                    selinux: "6669787475726500",
                }),
            /Cannot create an exact SELinux stage/,
        );
        assert.equal(noHelper.mock.callCount(), 1);
        assert.equal(readFileSync(file, "utf8"), original);
        assert.deepEqual(readdirSync(profiles), ["scout.md"]);
        assert.equal(compareAndReplaceAgentFile(file, before, candidate, { check }), true);
        assert.equal(noHelper.mock.callCount(), 1);
        assert.equal(readFileSync(file, "utf8"), candidate);
        assert.equal(statSync(file).mode & 0o777, 0o640);
        assert.deepEqual(readdirSync(profiles), ["scout.md"]);
    } finally {
        noHelper.mock.restore();
        syncBuiltinESMExports();
    }
});

test(
    "guarded migration and restore preserve the exact SELinux context on a disposable source",
    {
        skip:
            (!attributesAvailable ||
                spawnSync("getenforce", { encoding: "utf8" }).stdout?.trim() !== "Enforcing") &&
            "requires enforcing SELinux and getfattr",
    },
    (t) => {
        const { file, scratch, profiles, ok } = fixture(t);
        const label = "system_u:object_r:container_file_t:s0";
        const original = "---\ntoolGroups: [core-coding]\n---\nSynthetic.\n";
        const template = join(scratch, "fixture.txt");

        writeFileSync(template, original);
        const created = spawnSync("install", [
            "-T",
            "-m",
            "0640",
            `--context=${label}`,
            "--",
            template,
            file,
        ]);

        if (created.status !== 0) {
            t.skip("test context or unprivileged creation is unavailable on this host");

            return;
        }

        const context = (path: string) =>
            spawnSync("stat", ["-c", "%C", "--", path], { encoding: "utf8" }).stdout.trim();
        const plain = join(profiles, "ordinary-stage");

        writeFileSync(plain, "synthetic control", { mode: 0o600 });
        assert.equal(context(file), label);
        assert.notEqual(context(plain), label, "ordinary staging reproduces the label mismatch");
        rmSync(plain);
        const { path, before, after } = ok("preview", ["nadi-only"]);

        writeFileSync(
            join(scratch, "readback.json"),
            JSON.stringify({ path, before, after, passed: [] }),
        );
        assert.equal(ok("apply").state, "applied");
        assert.equal(context(file), label);
        assert.equal(statSync(file).mode & 0o777, 0o640);
        assert.match(readFileSync(file, "utf8"), /^nadi: \{.*toolGroups:/m);
        assert.equal(ok("restore").state, "restored");
        assert.equal(context(file), label);
        assert.equal(statSync(file).mode & 0o777, 0o640);
        assert.equal(readFileSync(file, "utf8"), original);
        assert.deepEqual(readdirSync(profiles), ["scout.md"]);
    },
);

// NS rule table: noid.X value is final, null is none (final), "@X" reads the shared X, missing falls back.
test("the noid: rule table resolves each key and marks where it comes from", () => {
    const read = (header: string) => {
        const { fields, toolSelection, notices, fileKeys } = agentFilePolicy(parse(header));

        return { toolSelection, notices, fileKeys, model: parseProfileModel(fields) };
    };

    const cases: [string, string, (r: ReturnType<typeof read>) => void][] = [
        [
            "value",
            "tools: [a]\nnoid: {tools: [b]}",
            (r) => assert.deepEqual(r.toolSelection.tools, ["b"]),
        ],
        [
            "null",
            "tools: [a]\nnoid: {tools: null}",
            (r) => assert.equal(r.toolSelection.tools, undefined),
        ],
        [
            "link",
            "tools: [a]\nnoid: {tools: '@tools'}",
            (r) => assert.deepEqual(r.toolSelection.tools, ["a"]),
        ],
        [
            "link to a missing key",
            "noid: {skills: '@skills'}",
            (r) => {
                assert.equal(r.toolSelection.skills, undefined);
                assert.match(
                    r.notices.join(" "),
                    /nadi.skills links the shared skills, which is missing/,
                );
            },
        ],
        [
            "missing",
            "excludeTools: [a]",
            (r) => assert.deepEqual(r.toolSelection.excludeTools, ["a"]),
        ],
        [
            "preload []",
            "skills: [a]\npreloadSkills: [a]\nnoid: {preloadSkills: []}",
            (r) => assert.deepEqual(r.toolSelection.preloadSkills, []),
        ],
        [
            "model pair split across sides",
            "model: faux/one\nthinking: low\nnoid: {thinking: high}",
            (r) =>
                assert.deepEqual(r.model, {
                    model: { provider: "faux", modelId: "one" },
                    thinkingLevel: "high",
                }),
        ],
        [
            "model null",
            "model: faux/one\nnoid: {model: null}",
            (r) => assert.deepEqual(r.model, {}),
        ],
    ];

    for (const [name, header, check] of cases) {
        assert.doesNotThrow(() => check(read(header)), `case: ${name}`);
    }

    assert.deepEqual(
        read("tools: [a]\nnoid: {tools: null, skills: '@skills', mcp: [m]}").fileKeys,
        {
            tools: "nadi",
            excludeTools: "shared",
            mcp: "nadi",
            skills: "linked",
            model: "shared",
            thinking: "shared",
        },
    );

    for (const marker of ["noid: {tools: '@skills'}", "noid: {mcp: '@'}"]) {
        assert.throws(() => read(marker), { status: 400 }, marker);
    }
});

test("mixed files select workspace, null, link and deny per key without merging grants", () => {
    const shared =
        "nadiFolder: /shared-current\nnoidFolder: /shared-old\nskills: [allowed, denied]\n";
    const legacy = "noid: {noidFolder: /old, tools: [write], excludeSkills: [unrelated]}\n";
    const current =
        "nadi: {nadiFolder: null, tools: null, skills: '@skills', excludeSkills: [denied]}\n";
    const read = (header: string) => agentFilePolicy(parse(header));
    const mixed = read(shared + legacy + current);

    assert.deepEqual(agentFileFolder(mixed.fields), {}, "explicit null masks both old spellings");
    assert.equal(mixed.toolSelection.tools, undefined);
    assert.deepEqual(skillSelection(mixed.toolSelection), ["allowed"]);
    const linked = `${shared}noid: {noidFolder: '@noidFolder'}\n`;

    // Bare POSIX roots resolve to the current drive on Windows; the masking/link assertions still apply there.
    if (process.platform !== "win32") {
        assert.equal(agentFileFolder(read(shared + legacy).fields).folder, "/old");
        assert.equal(
            agentFileFolder(read(shared + legacy + "nadi: {nadiFolder: /new}\n").fields).folder,
            "/new",
        );
        assert.equal(agentFileFolder(read(linked).fields).folder, "/shared-old");
    }

    assert.throws(
        () => previewAgentFileEdit(`---\n${linked}---\n`, { nadiFolder: "/new" }, NADI_SAVE),
        { status: 409 },
    );
});

test("Nadi saves write nadi: only, or the shared key when effectively linked", () => {
    const shared = "name: ns\nmodel: faux/one\ntools:   [a]   # shared\n";
    const save = (header: string, patch: FilePatch) =>
        previewAgentFileEdit(`---\n${header}---\nBody.\n`, patch, NADI_SAVE).next;

    // Values and null go into nadi:, and the shared lines keep their bytes.
    assert.equal(
        save(shared, { tools: null, thinking: "high", preloadSkills: [] }),
        `---\n${shared}nadi: { tools: null, thinking: high, preloadSkills: [] }\n---\nBody.\n`,
    );
    // A linked key saves to the shared key; a clear of it is refused rather than unlinking it.
    const linked = `${shared}noid: {tools: '@tools'}\n`;

    assert.match(save(linked, { tools: ["b"] }), /^tools:\n {2}- b\nnoid: \{tools: '@tools'\}$/m);
    assert.throws(() => save(linked, { tools: null }), { status: 409 });
    const mixed = `${shared}noid: {tools: [legacy], template: core, skillFolders: [/legacy]}\nnadi: {tools: '@tools'}\n`;
    const updated = save(mixed, { tools: ["b"], template: null, skillFolders: null });

    assert.match(
        updated,
        /^noid: \{tools: \[legacy\], template: core, skillFolders: \[\/legacy\]\}$/m,
    );
    const policy = agentFilePolicy(agentFrontmatter(updated).frontmatter);

    assert.deepEqual(policy.toolSelection.tools, ["b"]);
    assert.equal(policy.fileKeys.tools, "linked");
    assert.equal(policy.template, undefined);
    assert.equal(policy.skillFolders, undefined);
    assert.throws(() => save(mixed, { tools: null }), { status: 409 });
    // A first save on an empty header starts a block root that the next scoped save can edit.
    const first = save("", { tools: ["a"] });

    assert.equal(first, "---\nnadi: { tools: [ a ] }\n---\nBody.\n");
    assert.match(
        previewAgentFileEdit(first, { mcp: ["m"] }, NADI_SAVE).next,
        /^nadi: \{ tools: \[ a \], mcp: \[ m \] \}$/m,
    );
    assert.throws(
        () => save(shared, { system: { mail: false }, tools: ["x".repeat(MAX_AGENT_FILE_BYTES)] }),
        /larger than 32 KiB/,
    );
});

test("an override migration writes inside nadi: only and never through a link", () => {
    const header = "name: ns\ntools: [read, write]\ndelegates: [builder]\n";
    const policy: FilePatch = {
        tools: ["read"],
        toolGroups: null,
        excludeTools: null,
        system: null,
        mcp: null,
        codemodeTools: null,
        skills: null,
        excludeSkills: null,
        preloadSkills: [],
    };
    const { next, policy: after } = previewNamespaceOverride(`---\n${header}---\nBody.\n`, policy);

    assert.equal(
        next,
        `---\n${header}nadi: { tools: [ read ], toolGroups: null, excludeTools: null, system: null, mcp: null, codemodeTools: null, skills: null, excludeSkills: null, preloadSkills: [] }\n---\nBody.\n`,
    );
    assert.deepEqual(after.toolSelection, {
        tools: ["read"],
        delegates: ["builder"],
        preloadSkills: [],
    });
    assert.throws(
        () =>
            previewNamespaceOverride(`---\n${header}noid: {tools: '@tools'}\n---\nBody.\n`, policy),
        /nadi.tools cannot take Nadi's saved value here/,
    );
    // A link spelled through a YAML alias is invalid for discovery, Save and migration alike.
    const aliased = `---\nmarker: &m '@mcp'\nmcp: [web]\nnoid: {mcp: *m}\n---\nBody.\n`;

    assert.throws(() => agentFrontmatter(aliased), { status: 400 });
    assert.throws(() => previewAgentFileEdit(aliased, { mcp: [] }, NADI_SAVE), { status: 400 });
    assert.throws(() => previewNamespaceOverride(aliased, policy), { status: 400 });
});

function unixScratch() {
    return {
        skip: process.platform === "win32" && "offline migration requires Unix scratch modes",
    };
}

function unixStage() {
    return { skip: process.platform === "win32" && "the fixture asserts Unix stage permissions" };
}
