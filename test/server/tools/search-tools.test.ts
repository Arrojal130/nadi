import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { err, FileError, ok, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
    createFindTool,
    createGrepTool,
    createLsTool,
} from "../../../src/server/nadi/tools/search-tools.ts";
import {
    cleanUp,
    context,
    home,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
} from "../../helpers.ts";

after(cleanUp);

function makeTempDir(prefix: string): string {
    return mkdtempSync(join(root, prefix));
}

function fakeApi(env: ExecutionEnv): ToolExecutionApi {
    return { env } as unknown as ToolExecutionApi;
}

async function runTool(
    tool: ToolRegistration,
    args: Record<string, unknown>,
    env: ExecutionEnv,
    ctx = context,
) {
    const result = await tool.execute(args, fakeApi(env), ctx);
    const text =
        result.output?.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("") ?? "";

    return { text, isError: result.isError === true };
}

test("ls lists entries sorted case-insensitively with indicators, errors, and truncation", async (t) => {
    const dir = makeTempDir("search-ls-");

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "Beta"));
    mkdirSync(join(dir, "empty"));
    writeFileSync(join(dir, ".env.sample"), "A=1\n");
    writeFileSync(join(dir, "alpha.txt"), "hello\n");
    symlinkSync(join(dir, "Beta"), join(dir, "link-dir"));
    const env = new NodeExecutionEnv({ cwd: dir });
    const ls = createLsTool();

    const listed = await runTool(ls, {}, env);

    assert.equal(listed.isError, false);
    assert.equal(listed.text, ".env.sample\nalpha.txt\nBeta/\nempty/\nlink-dir@");

    const empty = await runTool(ls, { path: "empty" }, env);

    assert.equal(empty.isError, false);
    assert.equal(empty.text, "(empty directory)");

    const limited = await runTool(ls, { limit: 2 }, env);

    assert.equal(limited.isError, false);
    assert.match(limited.text, /^\.env\.sample\nalpha\.txt\n\n\[2 entries limit reached/);

    const missing = await runTool(ls, { path: "nope" }, env);

    assert.equal(missing.isError, true);
    assert.match(missing.text, /Path not found/);

    const notDir = await runTool(ls, { path: "alpha.txt" }, env);

    assert.equal(notDir.isError, true);
    assert.match(notDir.text, /Not a directory/);

    // Byte truncation (> 50 KB)
    const wide = join(dir, "wide");

    mkdirSync(wide);

    for (let i = 0; i < 450; i++) {
        writeFileSync(join(wide, `${String(i).padStart(4, "0")}-${"x".repeat(140)}.txt`), "");
    }

    const capped = await runTool(ls, { path: "wide", limit: 500 }, env);

    assert.equal(capped.isError, false);
    assert.match(capped.text, /50\.0KB limit reached/);
});

test("find matches globs, skips .git/node_modules and symlinks, and supports listFiles + fallback", async (t) => {
    const dir = makeTempDir("search-find-");
    const outside = makeTempDir("search-find-outside-");

    t.after(() => {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    });
    mkdirSync(join(dir, "src", "nested"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "src", "app.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "src", "nested", "util.ts"), "export const u = 2;\n");
    writeFileSync(join(dir, "src", "data.json"), "{}\n");
    writeFileSync(join(dir, "README.md"), "# hi\n");
    writeFileSync(join(dir, ".git", "HEAD"), "ref: main\n");
    writeFileSync(join(dir, "node_modules", "pkg", "index.ts"), "ignored\n");
    writeFileSync(join(outside, "secret.ts"), "should not recurse\n");
    symlinkSync(outside, join(dir, "src", "linked-dir"));
    symlinkSync(join(dir, "src"), join(dir, "src", "loop"));

    const env = new NodeExecutionEnv({ cwd: dir });
    const find = createFindTool();

    // NodeExecutionEnv lacks listFiles -> exercises recursive listDir fallback
    const tsFiles = await runTool(find, { pattern: "*.ts" }, env);

    assert.equal(tsFiles.isError, false);
    assert.equal(tsFiles.text, "src/app.ts\nsrc/nested/util.ts");

    const brace = await runTool(find, { pattern: "src/**/*.{ts,json}" }, env);

    assert.equal(brace.isError, false);
    assert.equal(brace.text, "src/app.ts\nsrc/data.json\nsrc/nested/util.ts");

    const limited = await runTool(find, { pattern: "*", limit: 2 }, env);

    assert.equal(limited.isError, false);
    assert.match(limited.text, /2 results limit reached/);

    // Explicit listFiles returning not_supported falls back cleanly
    const notSupportedEnv: ExecutionEnv = Object.assign(Object.create(env), {
        async listFiles() {
            return err(new FileError("not_supported", "old daemon"));
        },
    });
    const fallbackRes = await runTool(find, { pattern: "*.json" }, notSupportedEnv);

    assert.equal(fallbackRes.isError, false);
    assert.equal(fallbackRes.text, "src/data.json");

    // Native env.listFiles path is used when available
    let listFilesCalled = false;
    const withListFiles: ExecutionEnv = Object.assign(Object.create(env), {
        async listFiles() {
            listFilesCalled = true;

            return ok({
                entries: [
                    { path: "a.ts", kind: "file" as const },
                    { path: "sub", kind: "directory" as const },
                    { path: "sub/b.ts", kind: "file" as const },
                ],
                truncated: false,
            });
        },
    });
    const nativeRes = await runTool(find, { pattern: "*.ts" }, withListFiles);

    assert.equal(listFilesCalled, true);
    assert.equal(nativeRes.text, "a.ts\nsub/b.ts");
});

test("grep supports regex, literal, ignoreCase, glob, single file, context, safety guards, and bounds", async (t) => {
    const dir = makeTempDir("search-grep-");

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
        join(dir, "src", "code.ts"),
        "line1\nconst FooBar = 42;\nline3\nconst foo_bar = 99;\nline5\n",
    );
    writeFileSync(join(dir, "src", "code.test.ts"), "const FooBar = 'test';\n");
    writeFileSync(join(dir, "src", "regex.txt"), "price is $10.00 [exact]\n");
    writeFileSync(join(dir, "src", "long.txt"), `match:${"a".repeat(600)}\n`);
    writeFileSync(
        join(dir, "src", "binary.bin"),
        Buffer.from([0x66, 0x6f, 0x6f, 0x00, 0x46, 0x6f, 0x6f, 0x42, 0x61, 0x72]),
    );
    writeFileSync(join(dir, "secret.txt"), "FooBar in symlink target\n");
    symlinkSync(join(dir, "secret.txt"), join(dir, "src", "link.ts"));
    writeFileSync(join(dir, "src", "huge.txt"), `FooBar\n${"x".repeat(2 * 1024 * 1024 + 64)}`);

    const env = new NodeExecutionEnv({ cwd: dir });
    const grep = createGrepTool();

    // Case-sensitive regex with glob negation; binary, symlink, and >2MB file skipped
    const regexRes = await runTool(
        grep,
        { pattern: "Foo[A-Z]ar", path: "src", glob: "!*.test.ts" },
        env,
    );

    assert.equal(regexRes.isError, false);
    assert.match(regexRes.text, /^code\.ts:2: const FooBar = 42;/);
    assert.doesNotMatch(regexRes.text, /code\.test\.ts|binary\.bin|link\.ts|huge\.txt/);
    assert.match(regexRes.text, /Skipped 1 file larger than 2\.0MB/);

    // Case-insensitive + context lines
    const ctxRes = await runTool(
        grep,
        { pattern: "foo_?bar", path: "src/code.ts", ignoreCase: true, context: 1 },
        env,
    );

    assert.equal(ctxRes.isError, false);
    assert.equal(
        ctxRes.text,
        [
            "code.ts-1- line1",
            "code.ts:2: const FooBar = 42;",
            "code.ts-3- line3",
            "code.ts:4: const foo_bar = 99;",
            "code.ts-5- line5",
        ].join("\n"),
    );

    // Literal search with regex metacharacters
    const literalRes = await runTool(
        grep,
        { pattern: "$10.00 [exact]", path: "src", literal: true },
        env,
    );

    assert.equal(literalRes.isError, false);
    assert.match(literalRes.text, /^regex\.txt:1: price is \$10\.00 \[exact\]/);

    // Long line truncation
    const longRes = await runTool(grep, { pattern: "match:", path: "src/long.txt" }, env);

    assert.equal(longRes.isError, false);
    assert.match(longRes.text, /\.\.\. \[truncated\]/);
    assert.match(longRes.text, /Some lines truncated to 500 chars/);

    // Match limit notice
    const limitRes = await runTool(
        grep,
        { pattern: "foo", path: "src/code.ts", ignoreCase: true, limit: 1 },
        env,
    );

    assert.equal(limitRes.isError, false);
    assert.match(limitRes.text, /code\.ts:2: const FooBar = 42;/);
    assert.match(limitRes.text, /1 matches limit reached/);

    // Direct symlink path is refused (not followed)
    const symRes = await runTool(grep, { pattern: "FooBar", path: "src/link.ts" }, env);

    assert.equal(symRes.isError, true);
    assert.match(symRes.text, /symbolic link/i);

    // Invalid regex and catastrophic nested quantifier errors
    const badRegex = await runTool(grep, { pattern: "[unclosed" }, env);

    assert.equal(badRegex.isError, true);
    assert.match(badRegex.text, /Invalid regex/);

    const redos = await runTool(grep, { pattern: "(a+)+$" }, env);

    assert.equal(redos.isError, true);
    assert.match(redos.text, /nested quantifiers/);

    // grep uses replay: "unsafe" so interrupted regex calls are not replayed across restarts
    assert.equal(grep.replay, "unsafe");

    // Pathological alternation-in-quantifier and multiple unbounded wildcards are rejected cleanly
    for (const bad of ["(a|a)*$", ".*foo.*bar", ".+.+"]) {
        const res = await runTool(grep, { pattern: bad }, env);

        assert.equal(res.isError, true, `${bad} should be rejected`);
        assert.match(res.text, /literal: true/);
    }

    // Benign alternation and single unbounded wildcard remain allowed
    assert.equal(
        (await runTool(grep, { pattern: "(FooBar|foo_bar)", path: "src/code.ts" }, env)).isError,
        false,
    );
    assert.equal(
        (await runTool(grep, { pattern: "const .* = 42", path: "src/code.ts" }, env)).isError,
        false,
    );

    // 10 KB single-line file: skipped in regex mode with literal: true note, matched with literal: true
    writeFileSync(join(dir, "src", "minified.js"), `${"x".repeat(10 * 1024)}NEEDLE_TOKEN\n`);
    const longRegex = await runTool(
        grep,
        { pattern: "NEEDLE_TOKEN", path: "src/minified.js" },
        env,
    );

    assert.equal(longRegex.isError, false);
    assert.match(longRegex.text, /No matches found/);
    assert.match(longRegex.text, /Skipped 1 line longer than 4000 chars.*literal: true/);

    const longLiteral = await runTool(
        grep,
        { pattern: "NEEDLE_TOKEN", path: "src/minified.js", literal: true },
        env,
    );

    assert.equal(longLiteral.isError, false);
    assert.match(longLiteral.text, /^minified\.js:1: /);
    assert.match(longLiteral.text, /\.\.\. \[truncated\]/);

    // Aborted context throws abort error cleanly
    const aborted = new AbortController();

    aborted.abort();
    await assert.rejects(
        runTool(
            grep,
            { pattern: "FooBar", path: "src" },
            env,
            withAbortSignal(aborted.signal, context),
        ),
        /Operation aborted/,
    );
});

test("ToolPolicies, tool groups, and read-only checks recognize find, grep, ls", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "search-tools-policy"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const agentsDir = join(home, ".agents", "agents");

    mkdirSync(agentsDir, { recursive: true });

    const makeBot = async (name: string, frontmatter: string) => {
        const file = join(agentsDir, `${name}.md`);

        writeFileSync(
            file,
            `---\nname: ${name}\nnoidFolder: ${work}\nsystem: {mail: false, chatSearch: false, botSettings: false, sessionTools: false}\n${frontmatter}\n---\nTest bot.\n`,
        );
        await app.bots.syncAgentFiles();

        return app.bots.list().find(({ bot }) => bot.file === file)!.conversationId;
    };

    const offered = async (id: typeof readerId) =>
        (await (await app.conversation(id)).agent(context)).tools.map(({ name }) => name).sort();

    // 1. code-read group grants read + find + grep + ls without bash
    const readerId = await makeBot("search-reader", "toolGroups: [code-read]");

    assert.deepEqual(await offered(readerId), ["chat_search", "find", "grep", "ls", "read"]);

    // 2. Restricted bot (tools: [read]) does NOT gain find, grep, ls
    const restrictedId = await makeBot("search-restricted", "tools: [read]");

    assert.deepEqual(await offered(restrictedId), ["chat_search", "read"]);

    const restrictedAllows = await app.toolPolicies.allows(restrictedId, context);

    for (const tool of ["find", "grep", "ls"]) {
        assert.equal(restrictedAllows(tool), false);
        const diag = await app.toolPolicies.diagnose(owner(app), restrictedId, { tool, q: null });

        assert.ok("code" in diag, `${tool} diagnose returns single-tool result`);
        assert.notEqual(diag.code, "unknown", `${tool} must be known`);
        assert.equal(diag.code, "not_granted", `${tool} should report not_granted`);
    }

    // 3. Default working tools include find, grep, ls
    const defaultId = await makeBot("search-defaults", "");
    const defaultTools = await offered(defaultId);

    for (const tool of ["find", "grep", "ls"]) {
        assert.ok(defaultTools.includes(tool), `default bot includes ${tool}`);
    }

    // 4. Read-only classification
    const ro = app.readOnlyTools();

    for (const tool of ["find", "grep", "ls"]) {
        assert.ok(ro.has(tool), `app.readOnlyTools() includes ${tool}`);
    }
});

test("find and grep respect .gitignore, ancestor excludes, negations, and depth limits in fallback walk", async (t) => {
    const dir = makeTempDir("search-gitignore-");

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    mkdirSync(join(dir, "secrets"), { recursive: true });
    mkdirSync(join(dir, "sub", "nested"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, ".git", "info", "exclude"), "exclude-me.txt\n");
    writeFileSync(
        join(dir, ".gitignore"),
        [
            "# comment line",
            "",
            ".env",
            "*.env",
            "!important.env",
            "secrets/",
            "/root-only.txt",
            "\\#hash.txt",
            "sub/nested/hidden.txt",
        ].join("\n"),
    );
    writeFileSync(join(dir, ".env"), "SECRET_TOKEN=1\n");
    writeFileSync(join(dir, "important.env"), "SECRET_TOKEN=allowed\n");
    writeFileSync(join(dir, "secrets", "key.pem"), "SECRET_TOKEN=private\n");
    writeFileSync(join(dir, "root-only.txt"), "SECRET_TOKEN=root\n");
    writeFileSync(join(dir, "#hash.txt"), "SECRET_TOKEN=hash\n");
    writeFileSync(join(dir, "exclude-me.txt"), "SECRET_TOKEN=exclude\n");
    writeFileSync(join(dir, "sub", "root-only.txt"), "SECRET_TOKEN=sub-root-only\n");
    writeFileSync(join(dir, "sub", "nested", "hidden.txt"), "SECRET_TOKEN=nested-hidden\n");
    writeFileSync(join(dir, "sub", "nested", "visible.txt"), "SECRET_TOKEN=visible\n");

    const env = new NodeExecutionEnv({ cwd: dir });
    const find = createFindTool();
    const grep = createGrepTool();

    const found = await runTool(find, { pattern: "*" }, env);

    assert.equal(found.isError, false);
    assert.ok(found.text.includes("important.env"));
    assert.ok(found.text.includes("sub/root-only.txt"));
    assert.ok(found.text.includes("sub/nested/visible.txt"));
    assert.doesNotMatch(
        found.text,
        /(?:^|\n)(?:\.env|secrets|root-only\.txt|#hash\.txt|exclude-me\.txt|sub\/nested\/hidden\.txt)(?:\n|$)/,
    );

    const grepped = await runTool(grep, { pattern: "SECRET_TOKEN" }, env);

    assert.equal(grepped.isError, false);
    assert.match(grepped.text, /important\.env:1:/);
    assert.match(grepped.text, /sub\/root-only\.txt:1:/);
    assert.match(grepped.text, /sub\/nested\/visible\.txt:1:/);
    assert.doesNotMatch(
        grepped.text,
        /(?:^|\/)\.env:|secrets\/|#hash\.txt|exclude-me\.txt|hidden\.txt|^root-only\.txt/m,
    );

    // Searching inside a subdirectory honors ancestor .gitignore and .git/info/exclude
    writeFileSync(join(dir, "sub", "exclude-me.txt"), "SECRET_TOKEN=sub-exclude\n");
    const subFound = await runTool(find, { pattern: "*", path: "sub" }, env);

    assert.equal(subFound.isError, false);
    assert.ok(subFound.text.includes("root-only.txt"));
    assert.ok(subFound.text.includes("nested/visible.txt"));
    assert.doesNotMatch(subFound.text, /exclude-me\.txt|hidden\.txt/);

    // Depth limit skips deep subtree without aborting sibling branches or reporting 20,000 entries
    const deepRoot = join(dir, "deep-test");
    let deepPath = join(deepRoot, "a-deep");

    for (let i = 0; i < 66; i++) {
        deepPath = join(deepPath, `d${i}`);
    }

    mkdirSync(deepPath, { recursive: true });
    writeFileSync(join(deepPath, "too-deep.txt"), "DEPTH_TOKEN\n");
    mkdirSync(join(deepRoot, "z-sibling"), { recursive: true });
    writeFileSync(join(deepRoot, "z-sibling", "ok.txt"), "DEPTH_TOKEN\n");

    const deepFind = await runTool(find, { pattern: "*.txt", path: "deep-test" }, env);

    assert.equal(deepFind.isError, false);
    assert.match(deepFind.text, /z-sibling\/ok\.txt/);
    assert.doesNotMatch(deepFind.text, /too-deep\.txt/);
    assert.doesNotMatch(deepFind.text, /20000 entries/);
    assert.match(deepFind.text, /Skipped directories deeper than 64 levels/);
});
