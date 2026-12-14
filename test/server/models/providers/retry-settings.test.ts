import { cleanUp, openApp, scriptedModel } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
    DEFAULT_NADI_RETRY_POLICY,
    resolveRetrySettings,
} from "../../../../src/server/models/providers/retry-settings.ts";

after(cleanUp);

test("real SettingsManager applies Nadi gradual retry defaults when omitted", () => {
    const settings = SettingsManager.inMemory({});

    // Sanity check: Pi's getRetrySettings() pre-fills Pi defaults (3 / 2000ms), which would mask Nadi defaults.
    assert.deepEqual(settings.getRetrySettings(), {
        enabled: true,
        maxRetries: 3,
        baseDelayMs: 2000,
        maxAgentDelayMs: 60000,
    });

    assert.deepEqual(resolveRetrySettings(settings), {
        enabled: true,
        maxRetries: 5,
        baseDelayMs: 3000,
        maxAgentDelayMs: 60000,
    });
    assert.deepEqual(resolveRetrySettings(settings), DEFAULT_NADI_RETRY_POLICY);
});

test("real SettingsManager preserves explicit false, zero, and partial retry overrides", () => {
    assert.deepEqual(
        resolveRetrySettings(SettingsManager.inMemory({ retry: { enabled: false } })),
        {
            enabled: false,
            maxRetries: 5,
            baseDelayMs: 3000,
            maxAgentDelayMs: 60000,
        },
    );

    assert.deepEqual(resolveRetrySettings(SettingsManager.inMemory({ retry: { maxRetries: 0 } })), {
        enabled: true,
        maxRetries: 0,
        baseDelayMs: 3000,
        maxAgentDelayMs: 60000,
    });

    assert.deepEqual(
        resolveRetrySettings(
            SettingsManager.inMemory({ retry: { baseDelayMs: 1500, maxAgentDelayMs: 15000 } }),
        ),
        {
            enabled: true,
            maxRetries: 5,
            baseDelayMs: 1500,
            maxAgentDelayMs: 15000,
        },
    );
});

test("SettingsManager.create from disk applies defaults and preserves on-disk overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "nadi-retry-settings-"));
    const agentDir = join(dir, "agent");
    const cwd = join(dir, "cwd");

    try {
        mkdirSync(agentDir, { recursive: true });
        mkdirSync(cwd, { recursive: true });
        const empty = SettingsManager.create(cwd, agentDir, { projectTrusted: false });

        assert.deepEqual(resolveRetrySettings(empty), DEFAULT_NADI_RETRY_POLICY);

        writeFileSync(
            join(agentDir, "settings.json"),
            JSON.stringify({ retry: { enabled: false, maxRetries: 0, baseDelayMs: 500 } }),
        );
        const overridden = SettingsManager.create(cwd, agentDir, { projectTrusted: false });

        assert.deepEqual(resolveRetrySettings(overridden), {
            enabled: false,
            maxRetries: 0,
            baseDelayMs: 500,
            maxAgentDelayMs: 60000,
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("NadiApp exposes Nadi gradual retry defaults through retrySettings()", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());
    app.settings = SettingsManager.inMemory({});
    assert.deepEqual(app.retrySettings(), DEFAULT_NADI_RETRY_POLICY);

    app.settings = SettingsManager.inMemory({ retry: { maxRetries: 2, enabled: false } });
    assert.deepEqual(app.retrySettings(), {
        enabled: false,
        maxRetries: 2,
        baseDelayMs: 3000,
        maxAgentDelayMs: 60000,
    });
});
