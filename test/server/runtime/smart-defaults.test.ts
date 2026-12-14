// Smart defaults (`config.json`): absent means on / "standard"; an owner's off is stored and survives a reload.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ConfigStore } from "../../../src/server/runtime/config.ts";

const dirs: string[] = [];

after(() => {
    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function fixture(extra: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "nadi-smart-defaults-"));

    dirs.push(dir);
    writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ version: 1, ownerToken: "tok", users: [], ...extra }),
    );

    return { dir, disk: () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) };
}

test("absent keys read as on and standard, for fresh and upgraded configs", () => {
    const store = new ConfigStore(fixture().dir);

    assert.equal(store.sharedPromptCache, true);
    assert.equal(store.autoApproveBotCreate, "standard");
});

test("an owner's off survives reload through the one-setting setters", () => {
    const { dir, disk } = fixture();
    const store = new ConfigStore(dir);

    assert.equal(store.setSharedPromptCache(false), false);
    assert.equal(store.setAutoApproveBotCreate("off"), "off");
    assert.equal(disk().sharedPromptCache, false);
    assert.equal(disk().autoApproveBotCreate, "off");

    const reloaded = new ConfigStore(dir);

    assert.equal(reloaded.sharedPromptCache, false);
    assert.equal(reloaded.autoApproveBotCreate, "off");
});

test("an owner's off survives reload through the batch settings write", () => {
    const { dir } = fixture({ sharedPromptCache: true, autoApproveBotCreate: "full" });
    const store = new ConfigStore(dir);

    assert.equal(store.setMany({ sharedPromptCache: false, autoApproveBotCreate: "off" }), true);

    const reloaded = new ConfigStore(dir);

    assert.equal(reloaded.sharedPromptCache, false);
    assert.equal(reloaded.autoApproveBotCreate, "off");

    reloaded.setMany({ sharedPromptCache: true, autoApproveBotCreate: "standard" });
    assert.equal(new ConfigStore(dir).sharedPromptCache, true);
    assert.equal(new ConfigStore(dir).autoApproveBotCreate, "standard");
});
