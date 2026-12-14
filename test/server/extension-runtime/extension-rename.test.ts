import { openApp, owner, root, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { takeLock } from "../../../src/server/runtime/lock.ts";

const open = (data: string) => openApp(scriptedModel(), data);
const preflight = fileURLToPath(
    new URL("../../../scripts/agent-files/preflight-extension-rename.ts", import.meta.url),
);
const inspect = (file: string) =>
    spawnSync(process.execPath, [preflight, file], { encoding: "utf8" });

function fixture(choices: { enabledExtensions?: string[]; disabledExtensions?: string[] } = {}) {
    const data = mkdtempSync(join(root, "extension-rename-"));
    const file = join(data, "config.json");
    const raw = {
        version: 1,
        ownerToken: "not-a-real-token",
        users: [{ id: "fixture-owner", role: "owner", name: "Fixture", createdAt: 1 }],
        toolGroups: { fixture: { label: "  Keep spaces on disk  ", tools: ["read", "read"] } },
        unrelated: { oldNameAsData: "noid-vision.ts", value: [1, null] },
        ...choices,
    };
    const save = () => writeFileSync(file, JSON.stringify(raw));
    const bytes = () => readFileSync(file, "utf8");
    const snapshot = () => ({ bytes: bytes(), inode: statSync(file, { bigint: true }).ino });

    save();

    return { data, file, raw, save, bytes, snapshot };
}

const oldDisabled = [
    "noid-classify.ts",
    "noid-evals.ts",
    "noid-external-history.ts",
    "noid-feedback.ts",
    "noid-skill-organize.ts",
    "noid-tools-ui.ts",
    "noid-transcription.ts",
    "noid-vision.ts",
];

const restoredChoice = (app: Awaited<ReturnType<typeof open>>, vision: boolean, mcp: boolean) => {
    assert.equal(app.loader.enabled("nadi-vision.ts"), vision);
    assert.equal(app.loader.extensionNames().includes("noid-vision"), vision);
    assert.equal(app.loader.enabled("nadi-mcp.ts"), mcp);
    assert.equal(app.loader.extensionNames().includes("noid-mcp"), mcp);
    assert.equal(app.mcp.isEnabled(), mcp);
    assert.equal(app.loader.enabled("noid-local.ts"), true);
};

const collision = 'throw new Error("must not import this colliding drop-in");';

test("normal startup migrates just the nine keys, preserves raw config, and reopens without another write", async (t) => {
    const f = fixture({
        disabledExtensions: [...oldDisabled, "other-off.ts"],
        enabledExtensions: ["noid-mcp.ts", "noid-local.ts"],
    });
    const dropIns = join(f.data, "extensions");

    mkdirSync(dropIns);
    writeFileSync(
        join(dropIns, "noid-local.ts"),
        "export default () => ({ name: 'fixture-local' });",
    );
    writeFileSync(join(dropIns, "noid-vision.ts"), collision);
    writeFileSync(join(dropIns, "nadi-mcp.ts"), collision);
    let app = await open(f.data);

    t.after(() => app.close());
    restoredChoice(app, false, true);
    assert.equal(readFileSync(join(dropIns, "noid-vision.ts"), "utf8"), collision);
    assert.equal(readFileSync(join(dropIns, "nadi-mcp.ts"), "utf8"), collision);
    assert.equal(app.loader.files().includes("noid-vision.ts"), false);
    assert.equal(app.loader.list().find(({ file }) => file === "nadi-mcp.ts")?.source, "built-in");
    assert.deepEqual(JSON.parse(f.bytes()), {
        ...f.raw,
        disabledExtensions: [
            ...oldDisabled.map((name) => name.replace(/^noid-/, "nadi-")),
            "other-off.ts",
        ],
        enabledExtensions: ["nadi-mcp.ts", "noid-local.ts"],
    });
    const migrated = f.snapshot();

    await app.close();
    app = await open(f.data);
    assert.deepEqual(f.snapshot(), migrated);
    restoredChoice(app, false, true);
    await app.setExtensionEnabled(owner(app), "nadi-vision.ts", true);
    await app.setExtensionEnabled(owner(app), "nadi-mcp.ts", false);
    restoredChoice(app, true, false);

    await app.close();
    app = await open(f.data);
    restoredChoice(app, true, false);
    await app.setExtensionEnabled(owner(app), "nadi-vision.ts", false);
    await app.setExtensionEnabled(owner(app), "nadi-mcp.ts", true);
    restoredChoice(app, false, true);
});

test("preflight flags only target names, including a stale MCP allow with no file or legacy keys", async (t) => {
    const stale = fixture({ enabledExtensions: ["nadi-mcp.ts", "private-drop-in.ts"] });
    const before = stale.snapshot();
    const flagged = inspect(stale.file);

    assert.equal(existsSync(join(stale.data, "extensions")), false);
    assert.equal(flagged.status, 1);
    assert.equal(flagged.stdout, "nadi-mcp.ts\n");
    assert.equal(flagged.stderr, "");
    assert.deepEqual(stale.snapshot(), before);

    // Owner decides deny for the built-in in the stopped window; normalize to the old explicit choice.
    stale.raw.enabledExtensions = ["private-drop-in.ts"];
    stale.raw.disabledExtensions = ["noid-mcp.ts"];
    stale.save();
    const cleared = inspect(stale.file);

    assert.equal(cleared.status, 0);
    assert.equal(cleared.stdout + cleared.stderr, "");
    const app = await open(stale.data);

    t.after(() => app.close());
    assert.deepEqual(app.config.disabledExtensions, ["nadi-mcp.ts"]);
    assert.deepEqual(app.config.enabledExtensions, ["private-drop-in.ts"]);
    assert.equal(app.loader.enabled("nadi-mcp.ts"), false);
    assert.equal(app.mcp.isEnabled(), false);
});

test("preflight lists conflicting names without revealing fields; startup refuses before migration", async () => {
    const f = fixture({
        enabledExtensions: ["nadi-vision.ts", "noid-evals.ts"],
        disabledExtensions: ["noid-vision.ts", "noid-evals.ts"],
    });
    const before = f.snapshot();
    const checked = inspect(f.file);

    assert.equal(checked.status, 1);
    assert.equal(checked.stdout, "nadi-evals.ts\nnadi-vision.ts\n");
    assert.equal(checked.stderr, "");
    await assert.rejects(open(f.data), /Conflicting choices for nadi-evals\.ts/);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(existsSync(join(f.data, "extensions")), false);

    // Resolve only the first conflict, so the real startup also reaches the old/new collision check.
    f.raw.enabledExtensions = ["nadi-vision.ts"];
    f.save();
    await assert.rejects(open(f.data), /Conflicting choices for nadi-vision\.ts/);
    writeFileSync(f.file, '{"SYNTHETIC_PRIVATE_SENTINEL": invalid}');
    const invalid = inspect(f.file);

    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
    assert.match(
        invalid.stderr,
        /^Cannot read a supported config JSON file with valid extension choice lists \(16 MiB limit\)\.\n$/,
    );
});

test("lock and a failed atomic save cannot apply choices or load modules", async (t) => {
    const f = fixture({ enabledExtensions: ["noid-mcp.ts"] });
    const before = f.snapshot();
    const lockFile = join(f.data, "harness.lock");
    const release = takeLock(lockFile);

    try {
        await assert.rejects(open(f.data), /already running/i);
        assert.deepEqual(f.snapshot(), before);
    } finally {
        release();
    }

    const temp = `${f.file}.${process.pid}.tmp`;

    mkdirSync(temp);
    await assert.rejects(open(f.data), { code: "EISDIR" });
    assert.deepEqual(f.snapshot(), before);
    assert.equal(existsSync(join(f.data, "extensions")), false);
    assert.equal(existsSync(lockFile), false);
    rmSync(temp, { recursive: true });
    const app = await open(f.data);

    t.after(() => app.close());
    assert.equal(app.mcp.isEnabled(), true);
});

test("startup ignores a leftover agent-file maintenance marker without changing it", async (t) => {
    const f = fixture({ enabledExtensions: ["noid-mcp.ts"] });
    const pending = join(f.data, "agent-file-rebind.pending");
    const marker = "synthetic pending maintenance";

    writeFileSync(pending, marker);
    const app = await open(f.data);

    t.after(() => app.close());
    assert.equal(app.mcp.isEnabled(), true);
    assert.equal(readFileSync(pending, "utf8"), marker);
});

test("existing config without old choices is not rewritten", async (t) => {
    const f = fixture();
    const before = f.snapshot();
    const app = await open(f.data);

    t.after(() => app.close());
    assert.deepEqual(f.snapshot(), before);
    assert.equal(app.loader.enabled("nadi-vision.ts"), true);
    // Upgrades with no choice saved get MCP on by default, without a config write.
    assert.equal(app.loader.enabled("nadi-mcp.ts"), true);
    assert.equal(app.mcp.isEnabled(), true);
});
