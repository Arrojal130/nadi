import nadiSkillOrganize from "../../../src/server/extensions/nadi-skill-organize.ts";
import type { ExtensionWeb, NadiHost } from "../../../src/server/extension-runtime/host.ts";
import type { ClassifyResult } from "../../../src/server/nadi/function-models/classify.ts";
import { writeOrganizeState } from "../../../src/server/nadi/skills/skill-categories.ts";
import {
    type Draft,
    type FolderSources,
    SkillOrganizer,
} from "../../../src/server/nadi/skills/skill-organize.ts";
import { loadSessionSkills, type SkillSources } from "../../../src/server/nadi/skills/skills.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { ClassifierAnswer } from "@earendil-works/pi-ai";

const made: string[] = [];

after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

type Request = { questions: Record<string, { type: string }>; state: unknown };

function sh(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function put(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
}

const ALPHA = [
    "---",
    "name: alpha",
    "description: Does alpha work.",
    "---",
    'Use [beta](../beta/SKILL.md#use "Beta") first.',
    "",
    "Example: `[x](../beta/SKILL.md)`",
    "",
    "```md",
    "[y](../beta/SKILL.md)",
    "```",
    "",
].join("\n");
const GAMMA = "---\nname: gamma\ndescription: Gamma work.\n---\nGamma.\n";

const BETA =
    "---\nname: beta\ndescription: Lists other skills.\n---\nSee [alpha](../alpha/SKILL.md).\n";

/**
 * A repository at `home/.agents` whose `skills/` folder is the root (so its paths have a prefix), with a foreign
 * staged file outside the root.
 */
function fixture(options: { git?: boolean; staleCatalogue?: boolean } = {}) {
    const dir = mkdtempSync("/tmp/sk1.");
    const home = join(dir, "home");
    const repo = join(home, ".agents");
    const root = join(repo, "skills");

    made.push(dir);
    put(join(root, "alpha", "SKILL.md"), ALPHA);
    put(join(root, "beta", "SKILL.md"), BETA);
    put(join(root, "beta", "references", "notes.md"), "Back to [alpha](../../alpha/SKILL.md).\n");
    put(join(root, "README.md"), "- [alpha](alpha/SKILL.md)\n- [beta](./beta/)\n");
    put(join(root, "COLLECTION.json"), '{ "beta": "beta/SKILL.md" }\n');

    if (options.git !== false) {
        sh(dir, "init", "-q", repo);
        sh(repo, "config", "user.name", "t");
        sh(repo, "config", "user.email", "t@example.com");
        sh(repo, "config", "commit.gpgsign", "false");
        put(join(repo, "notes.txt"), "one\n");
        sh(repo, "add", "-A");
        sh(repo, "commit", "-qm", "init");
        put(join(repo, "notes.txt"), "two\n");
        sh(repo, "add", "notes.txt");
    }

    const sources: SkillSources = {
        agentDir: join(dir, "agent"),
        home,
        settingsPaths: [`-${join(root, "beta", "SKILL.md")}`],
        defaultProjectTrust: "never",
    };
    const asked: Request[] = [];
    const folders: FolderSources = { extras: [], binds: [] };
    const organizer = new SkillOrganizer({
        dataDir: join(dir, "data"),
        sources: () => sources,
        folders: () => folders,
        // A stale catalogue keeps alpha at its old place, as a Pi setting pointing there would.
        catalogue: () =>
            options.staleCatalogue === true
                ? [{ name: "alpha", filePath: join(root, "alpha", "SKILL.md") }]
                : loadSessionSkills(home, { ...sources, settingsPaths: [] }),
        classify: async (request) => {
            asked.push(request as Request);

            return answer(request as Request);
        },
    });
    const rootId = async () => (await organizer.roots()).roots[0]!.id;

    return {
        dir,
        home,
        repo,
        root,
        sources,
        folders,
        organizer,
        rootId,
        asked,
        data: join(dir, "data"),
    };
}

function answer(request: Request): ClassifyResult {
    const answers: Record<string, ClassifierAnswer> = Object.fromEntries(
        Object.entries(request.questions).map(([key, question]) => [
            key,
            question.type === "bool"
                ? { type: "bool", probability: key === "r1" ? 0.9 : 0.1 }
                : {
                      type: "choice",
                      choice: "software-development",
                      probabilities: { "software-development": 0.8, web: 0.2 },
                      confidence: 0.8,
                  },
        ]),
    );

    return { status: "answered", model: "m", answers, refused: [] };
}

/** Everything that must not change: HEAD, the index, the work tree's status and every file's bytes. */
function snapshot(repo: string) {
    const files: Record<string, string> = {};

    const walk = (dir: string) => {
        for (const entry of readdirSync(join(repo, dir), { withFileTypes: true })) {
            const path = join(dir, entry.name);

            if (entry.name === ".git") {
                continue;
            }

            if (entry.isSymbolicLink()) {
                files[path] = `-> ${readlinkSync(join(repo, path))}`;
            } else if (entry.isDirectory()) {
                walk(path);
            } else {
                files[path] = readFileSync(join(repo, path), "latin1");
            }
        }
    };

    walk("");

    return {
        head: sh(repo, "rev-parse", "HEAD"),
        index: sh(repo, "ls-files", "-s"),
        status: sh(repo, "status", "--porcelain", "--untracked-files=all"),
        files,
    };
}

const MOVE: Draft = { skills: { alpha: { to: "dev" }, beta: { to: "routers", router: true } } };

async function applyMove(fx: ReturnType<typeof fixture>, draft = MOVE) {
    const root = await fx.rootId();
    const preview = await fx.organizer.preview(root, draft);

    return fx.organizer.apply(root, draft, preview.fingerprint);
}

test("the routes classify a root with the owner's ids plus other, from name, description and folder only", async () => {
    const fx = fixture();
    const routes = new Map<string, (request: object) => unknown>();
    const web = {
        route: (method: string, path: string, handle: (request: object) => unknown) =>
            routes.set(`${method} ${path}`, handle),
        client: () => {},
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    } as unknown as ExtensionWeb;
    const host = {
        dataDir: fx.data,
        agentDir: fx.sources.agentDir,
        skillPaths: () => fx.sources.settingsPaths,
        samskara: { ownerEnv: () => ({ home: fx.home }) },
        skills: () => [],
        skillFolderSources: () => ({ extras: [], binds: [] }),
        classify: async (request: Request) => answer(request),
    } as unknown as NadiHost;

    nadiSkillOrganize(host, web);
    const call = (key: string, request: object) =>
        routes.get(key)!({
            query: new URLSearchParams(),
            signal: new AbortController().signal,
            ...request,
        });
    const { roots } = (await call("GET roots", {})) as { roots: { id: string; kind: string }[] };

    assert.equal(roots[0]!.kind, "git");
    await call("PUT categories", {
        body: { categories: [{ id: "software-development", description: "Code." }] },
    });

    const result = (await call("POST classify", { body: { root: roots[0]!.id } })) as {
        rows: {
            skill: string;
            category: string;
            p: number;
            runnerUp: string;
            router: number;
            routerSuggested: boolean;
        }[];
    };

    assert.deepEqual(
        result.rows.map(({ skill, category, p, runnerUp, routerSuggested }) => [
            skill,
            category,
            p,
            runnerUp,
            routerSuggested,
        ]),
        [
            ["alpha", "software-development", 0.8, "web", false],
            ["beta", "software-development", 0.8, "web", true],
        ],
    );

    const direct = fixture();

    await direct.organizer.saveCategories([{ id: "software-development", description: "Code." }]);
    await direct.organizer.classify(await direct.rootId(), undefined, new AbortController().signal);
    const [request] = direct.asked;

    assert.deepEqual(
        Object.keys((request!.questions.s0 as unknown as { criteria: object }).criteria),
        ["software-development", "other"],
    );
    assert.ok(!JSON.stringify(request!.state).includes("Use [beta]"), "the body never leaves");
    await assert.rejects(
        Promise.resolve(call("POST apply", { body: { root: "nope", draft: { skills: {} } } })),
        { status: 404 },
    );
});

test("preview writes nothing, and its fingerprint binds a router toggle on a file whose links also change", async () => {
    const fx = fixture();
    const root = await fx.rootId();
    const before = snapshot(fx.repo);
    const moved = await fx.organizer.preview(root, { skills: { beta: { to: "routers" } } });
    const marked = await fx.organizer.preview(root, {
        skills: { beta: { to: "routers", router: true } },
    });

    assert.deepEqual(snapshot(fx.repo), before);
    assert.deepEqual(moved.blocked, []);
    assert.ok(moved.edits.some(({ final }) => final === "routers/beta/SKILL.md"));
    assert.notEqual(moved.fingerprint, marked.fingerprint);
    await assert.rejects(
        fx.organizer.apply(
            root,
            { skills: { beta: { to: "routers", router: true } } },
            moved.fingerprint,
        ),
        /preview it again/,
    );
    assert.deepEqual(snapshot(fx.repo), before);
});

test("apply makes one commit of exactly the previewed paths, keeps foreign staged work, and undo puts it back", async () => {
    const fx = fixture();
    const before = snapshot(fx.repo);
    const result = await applyMove(fx);
    const head = sh(fx.repo, "rev-parse", "HEAD").trim();

    assert.equal(result.record.status, "done");
    assert.equal(result.record.sha, head);
    assert.equal(sh(fx.repo, "rev-parse", "HEAD^"), before.head);
    assert.deepEqual(
        sh(fx.repo, "diff-tree", "-r", "--name-status", "--no-renames", "--no-commit-id", "HEAD")
            .trim()
            .split("\n")
            .sort(),
        [
            "A\tskills/dev/alpha/SKILL.md",
            "A\tskills/routers/beta/SKILL.md",
            "A\tskills/routers/beta/references/notes.md",
            "D\tskills/alpha/SKILL.md",
            "D\tskills/beta/SKILL.md",
            "D\tskills/beta/references/notes.md",
            "M\tskills/README.md",
        ],
    );
    assert.equal(sh(fx.repo, "diff", "--cached", "--name-only"), "notes.txt\n");

    const read = (path: string) => readFileSync(join(fx.root, path), "utf8");

    assert.equal(
        read("dev/alpha/SKILL.md"),
        ALPHA.replace('(../beta/SKILL.md#use "Beta")', '(../../routers/beta/SKILL.md#use "Beta")'),
    );
    assert.equal(
        read("routers/beta/SKILL.md"),
        "---\nname: beta\ndescription: Lists other skills.\nmetadata:\n  role: router\n---\nSee [alpha](../../dev/alpha/SKILL.md).\n",
    );
    assert.equal(
        read("routers/beta/references/notes.md"),
        "Back to [alpha](../../../dev/alpha/SKILL.md).\n",
    );
    assert.equal(read("README.md"), "- [alpha](dev/alpha/SKILL.md)\n- [beta](./routers/beta/)\n");
    assert.ok(result.warnings.some((line) => line.startsWith("COLLECTION.json names moved paths")));
    assert.ok(result.warnings.some((line) => line.includes("Pi's skills setting")));
    assert.deepEqual(result.vanished, []);
    assert.deepEqual(
        loadSessionSkills(fx.home, { ...fx.sources, settingsPaths: [] }).map(
            ({ name, filePath }) => [name, filePath],
        ),
        [
            ["alpha", join(fx.root, "dev", "alpha", "SKILL.md")],
            ["beta", join(fx.root, "routers", "beta", "SKILL.md")],
        ],
    );

    assert.deepEqual((await applyMove(fixture({ staleCatalogue: true }))).vanished, ["alpha"]);

    const undone = await fx.organizer.undo();
    const back = snapshot(fx.repo);

    assert.equal(undone.record.status, "done");
    assert.deepEqual(back.files, before.files);
    assert.equal(back.index, before.index);
    assert.equal(back.status, before.status);
    await assert.rejects(fx.organizer.undo(), /no finished Apply/);

    await applyMove(fx);
    commitFile(fx, "dev/alpha/extra.md");
    await assert.rejects(fx.organizer.undo(), /added to or removed from the moved folders/);
    put(join(fx.root, "dev", "alpha", "SKILL.md"), "changed\n");
    sh(fx.repo, "commit", "-qm", "later", "--", "skills");
    await assert.rejects(fx.organizer.undo(), /changed after the Apply/);
});

test("apply refuses, writing nothing, when any one check fails", async (t) => {
    const cases: [string, (fx: ReturnType<typeof fixture>) => void, RegExp][] = [
        ["dirty root", (fx) => put(join(fx.root, "README.md"), "edited\n"), /uncommitted changes/],
        ["clash", (fx) => commitFile(fx, "dev/alpha/SKILL.md"), /already exists/],
        [
            "symlink",
            (fx) => {
                mkdirSync(join(fx.dir, "elsewhere"));
                symlinkSync(join(fx.dir, "elsewhere"), join(fx.root, "dev"));
                sh(fx.repo, "add", "skills/dev");
                sh(fx.repo, "commit", "-qm", "link", "--", "skills/dev");
            },
            /dev is a link/,
        ],
        [
            "nested repository",
            (fx) => sh(fx.dir, "init", "-q", join(fx.root, "alpha", "vendor")),
            /alpha holds a nested repository/,
        ],
        [
            "gitlink",
            (fx) => {
                const blob = sh(fx.repo, "rev-parse", "HEAD").trim();

                sh(fx.repo, "update-index", "--add", "--cacheinfo", `160000,${blob},skills/dev`);
                sh(fx.repo, "commit", "-qm", "gitlink");
            },
            /dev is a nested repository/,
        ],
        [
            "ignored payload",
            (fx) => {
                commitFile(fx, ".gitignore", "*.log\n");
                put(join(fx.root, "alpha", "run.log"), "x\n");
            },
            /does not track would be moved: alpha\/run.log/,
        ],
        ["ignored destination", (fx) => commitFile(fx, ".gitignore", "dev/\n"), /Git would ignore/],
        [
            "unresolved record",
            (fx) =>
                writeOrganizeState(fx.data, {
                    lastApply: {
                        kind: "apply",
                        status: "unresolved",
                        rootId: "x",
                        root: fx.root,
                        repo: fx.repo,
                        headBefore: "0".repeat(40),
                        fingerprint: "",
                        moves: [],
                        edited: [],
                        changes: [["A", "skills/gone.md"]],
                    },
                }),
            /not resolved yet/,
        ],
    ];

    for (const [name, breakIt, refusal] of cases) {
        await t.test(name, async () => {
            const fx = fixture();

            breakIt(fx);
            const before = snapshot(fx.repo);

            await assert.rejects(applyMove(fx), refusal);
            assert.deepEqual(snapshot(fx.repo), before);
        });
    }

    await t.test("not a git root", async () => {
        const fx = fixture({ git: false });
        const preview = await fx.organizer.preview(await fx.rootId(), MOVE);

        assert.ok(preview.blocked.includes("Preview only: not a git repository."));
        await assert.rejects(applyMove(fx), /Preview only/);
    });
});

function commitFile(fx: ReturnType<typeof fixture>, path: string, text = "x\n") {
    put(join(fx.root, path), text);
    sh(fx.repo, "add", "-f", join("skills", path));
    sh(fx.repo, "commit", "-qm", path, "--", join("skills", path));
}

test("a failing commit hook puts the tree and index back; a committed but unmarked Apply settles as done", async () => {
    const fx = fixture();
    const hook = join(fx.repo, ".git", "hooks", "pre-commit");

    put(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const before = snapshot(fx.repo);

    await assert.rejects(applyMove(fx), /everything was put back/);
    assert.deepEqual(snapshot(fx.repo), before);
    assert.equal((await fx.organizer.roots()).lastApply?.status, "rolled-back");

    rmSync(hook);
    const { record } = await applyMove(fx);

    writeOrganizeState(fx.data, { lastApply: { ...record, status: "applying", sha: undefined } });
    const settled = (await fx.organizer.roots()).lastApply;

    assert.equal(settled?.status, "done");
    assert.equal(settled?.sha, record.sha);
});

test("a failed Undo keeps the Apply it undoes, so Undo can run again", async () => {
    const fx = fixture();
    const { record } = await applyMove(fx);
    const hook = join(fx.repo, ".git", "hooks", "pre-commit");

    put(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    await assert.rejects(fx.organizer.undo(), /everything was put back/);
    assert.deepEqual((await fx.organizer.roots()).lastApply, JSON.parse(JSON.stringify(record)));

    rmSync(hook);
    assert.equal((await fx.organizer.undo()).record.status, "done");
});

test("files Organize cannot put back are warned about, never edited", async () => {
    const fx = fixture();
    const latin = Buffer.from("caf\xe9 [alpha](alpha/SKILL.md)\n", "latin1");

    commitFile(fx, ".gitignore", "scratch.md\n");
    put(join(fx.root, "scratch.md"), "[alpha](alpha/SKILL.md)\n");
    commitFile(fx, "old/gamma/SKILL.md", "---\nname: gamma\ndescription: g\n---\n[up](../)\n");
    commitFile(fx, "index.md", "[old](old/)\n");
    commitFile(fx, "latin.md");
    writeFileSync(join(fx.root, "latin.md"), latin);
    symlinkSync("../../README.md", join(fx.root, "alpha", "common"));
    sh(fx.repo, "add", "-A", "skills");
    sh(fx.repo, "commit", "-qm", "more", "--", "skills");

    const draft: Draft = { skills: { alpha: { to: "dev" }, "old/gamma": { to: "dev" } } };
    const preview = await fx.organizer.preview(await fx.rootId(), draft);

    assert.deepEqual(preview.blocked, []);
    assert.deepEqual(
        preview.warnings.filter((line) => /UTF-8|track|removes|moves,/.test(line)).sort(),
        [
            "The link alpha/common moves, and its relative target would not follow.",
            "index.md: link to old/ leads to a folder Apply removes; not changed.",
            "latin.md: not valid UTF-8; not changed.",
            "old/gamma/SKILL.md: link to ../ leads to a folder Apply removes; not changed.",
            "scratch.md: git does not track it; not changed.",
        ],
    );

    await applyMove(fx, draft);
    assert.equal(readFileSync(join(fx.root, "scratch.md"), "utf8"), "[alpha](alpha/SKILL.md)\n");
    assert.deepEqual(readFileSync(join(fx.root, "latin.md")), latin);
});

test("a root at a staged gitlink (a submodule with no checkout of its own) is not offered", async () => {
    const fx = fixture();
    const head = sh(fx.repo, "rev-parse", "HEAD").trim();

    sh(fx.repo, "rm", "-r", "-q", "--cached", "skills");
    sh(fx.repo, "update-index", "--add", "--cacheinfo", `160000,${head},skills`);
    assert.deepEqual((await fx.organizer.roots()).roots, []);
});

test("roots: Pi's folders, repositories of their own and the extra folders, never a single skill or a folder inside a root", async () => {
    const dir = mkdtempSync("/tmp/sk2c.");
    const home = join(dir, "home");
    const skills = join(home, ".agents", "skills");

    const init = (repo: string, commit: boolean) => {
        sh(dir, "init", "-q", repo);
        sh(repo, "config", "user.name", "t");
        sh(repo, "config", "user.email", "t@example.com");
        sh(repo, "config", "commit.gpgsign", "false");

        if (commit) {
            sh(repo, "add", "-A");
            sh(repo, "commit", "-qm", "init");
        }
    };

    made.push(dir);
    put(join(skills, "alpha", "SKILL.md"), ALPHA);
    put(join(skills, "plain", "two", "SKILL.md"), BETA);
    init(join(home, ".agents"), true);
    // At the deepest place a move can put it (three categories), still found (F4).
    put(join(skills, "shared", "a", "b", "c", "one", "SKILL.md"), BETA);
    init(join(skills, "shared"), true);
    put(join(dir, "single", "SKILL.md"), BETA);
    put(join(dir, "extra", "e", "SKILL.md"), BETA);
    put(join(dir, "extra", "inner", "i", "SKILL.md"), BETA);
    put(join(dir, "builder", "c", "SKILL.md"), BETA);
    init(join(dir, "builder"), false);

    const organizer = new SkillOrganizer({
        dataDir: join(dir, "data"),
        sources: () => ({
            agentDir: join(dir, "agent"),
            home,
            settingsPaths: [join(dir, "single"), join(skills, "plain")],
            defaultProjectTrust: "never",
        }),
        folders: () => ({
            extras: [
                { path: join(dir, "extra"), source: "global" },
                { path: join(dir, "builder"), source: "bot", bot: "Builder" },
                // A bot's own folder inside the global one is still its own root (F5).
                { path: join(dir, "extra", "inner"), source: "bot", bot: "Ann" },
            ],
            binds: [{ source: join(dir, "builder"), target: "/opt/profile-skills/builder" }],
        }),
        catalogue: () => [],
        classify: async (request) => answer(request as Request),
    });
    const { roots } = await organizer.roots();

    assert.deepEqual(
        roots.map(({ label, source, bot, kind, reason, skills: count, computer }) => [
            label.replace(dir, ""),
            source,
            bot,
            kind,
            reason,
            count,
            computer?.dir,
        ]),
        [
            ["~/.agents/skills", "home", undefined, "git", undefined, 2, undefined],
            ["~/.agents/skills/shared", "repo", undefined, "git", undefined, 1, undefined],
            [
                "/extra",
                "global",
                undefined,
                "preview-only",
                "Preview only: not a git repository.",
                2,
                undefined,
            ],
            [
                "/builder",
                "bot",
                "Builder",
                "preview-only",
                "Not committed to git yet",
                1,
                "/opt/profile-skills/builder",
            ],
            [
                "/extra/inner",
                "bot",
                "Ann",
                "preview-only",
                "Preview only: not a git repository.",
                1,
                undefined,
            ],
        ],
    );

    // Depth counts from the folder the Computer mounts; a root it cannot see gets no warning.
    const deep = async (rootId: string, skill: string) =>
        (await organizer.preview(rootId, { skills: { [skill]: { to: "a/b/c" } } })).warnings.some(
            (line) => line.includes("deeper than"),
        );

    assert.equal(await deep(roots[3]!.id, "c"), true);
    assert.equal(await deep(roots[2]!.id, "e"), false);
});

test("a nested Apply moves exactly what it previewed, and Undo puts it back byte for byte, even after its root left the list", async () => {
    const fx = fixture();
    const before = snapshot(fx.repo);
    const draft: Draft = { skills: { alpha: { to: "tools/git" } } };
    const preview = await fx.organizer.preview(await fx.rootId(), draft);

    assert.deepEqual(preview.blocked, []);
    assert.deepEqual(preview.moves, [{ from: "alpha", to: "tools/git/alpha" }]);
    await fx.organizer.apply(await fx.rootId(), draft, preview.fingerprint);

    const committed = sh(
        fx.repo,
        "diff-tree",
        "-r",
        "--name-only",
        "--no-renames",
        "--no-commit-id",
        "HEAD",
    )
        .trim()
        .split("\n")
        .sort();
    const expected = [
        "skills/alpha/SKILL.md",
        "skills/tools/git/alpha/SKILL.md",
        ...preview.edits.map(({ final }) => `skills/${final}`),
    ];

    assert.deepEqual(committed, [...new Set(expected)].sort());

    // The root leaves the list (here: Pi looks in another home); Undo rebuilds it from the record.
    fx.sources.home = join(fx.dir, "elsewhere");
    mkdirSync(fx.sources.home);
    assert.deepEqual((await fx.organizer.roots()).roots, []);
    await fx.organizer.undo();
    assert.deepEqual(snapshot(fx.repo).files, before.files);
    assert.equal(snapshot(fx.repo).index, before.index);
});

test("a category path inside a skill or a file is refused before anything is written", async () => {
    const fx = fixture();
    const before = snapshot(fx.repo);

    for (const to of ["beta/sub", "README.md/sub", "routers-x/../x", "a/b/c/d"]) {
        const draft: Draft = { skills: { alpha: { to } } };
        const preview = await fx.organizer.preview(await fx.rootId(), draft);

        assert.equal(preview.blocked.length, 1, to);
        await assert.rejects(fx.organizer.apply(await fx.rootId(), draft, preview.fingerprint));
    }

    // Two skills may not nest under each other through the same draft either.
    const draft: Draft = { skills: { alpha: { to: "x" }, beta: { to: "x/alpha" } } };

    assert.ok((await fx.organizer.preview(await fx.rootId(), draft)).blocked.length > 0);
    assert.deepEqual(snapshot(fx.repo), before);
});

test("classify never proposes a move up a skill's own branch: the row is flagged and stays, unless the draft asks", async () => {
    const fx = fixture();

    put(join(fx.root, "software-development", "web", "gamma", "SKILL.md"), GAMMA);
    sh(fx.repo, "add", "skills");
    sh(fx.repo, "commit", "-qm", "gamma", "--", "skills");
    await fx.organizer.saveCategories([{ id: "software-development", description: "Code." }]);

    const { categories, limits } = await fx.organizer.categories(await fx.rootId());

    assert.deepEqual(
        categories.map(({ id, existing, saved }) => [id, existing, saved]),
        [
            ["software-development/web", true, false],
            ["software-development", false, true],
        ],
    );
    assert.deepEqual(limits, { depth: 3, segment: 40, saved: 40 });

    const { rows } = await fx.organizer.classify(
        await fx.rootId(),
        undefined,
        new AbortController().signal,
    );
    const gamma = rows.find(({ skill }) => skill === "software-development/web/gamma")!;

    assert.equal(gamma.category, "software-development");
    assert.equal(gamma.up, true);
    assert.equal(gamma.flag, "up");
    assert.equal(gamma.description, "Gamma work.");
    assert.equal(rows.find(({ skill }) => skill === "alpha")!.up, undefined);

    const draft: Draft = {
        skills: { "software-development/web/gamma": { to: "software-development" } },
    };
    const preview = await fx.organizer.preview(await fx.rootId(), draft);

    assert.deepEqual(preview.moves, [
        { from: "software-development/web/gamma", to: "software-development/gamma" },
    ]);
});

test("Undo checks the folders it moves skills back to, before it writes anything (F1)", async () => {
    const fx = fixture();

    await applyMove(fx, { skills: { alpha: { to: "old" } } });
    await applyMove(fx, { skills: { "old/alpha": { to: "new" } } });
    commitFile(fx, "old", "now a file\n");
    const state = readFileSync(join(fx.data, "noid-skill-organize", "state.json"), "utf8");
    const before = snapshot(fx.repo);

    await assert.rejects(fx.organizer.undo(), /inside a skill or a file \(old\)/);
    assert.equal(readFileSync(join(fx.data, "noid-skill-organize", "state.json"), "utf8"), state);
    assert.deepEqual(snapshot(fx.repo), before);
});

test("a folder whose SKILL.md is a link is a skill: never moved, and nothing moves inside it (F2)", async () => {
    const fx = fixture();

    mkdirSync(join(fx.root, "alias"));
    symlinkSync("../beta/SKILL.md", join(fx.root, "alias", "SKILL.md"));
    sh(fx.repo, "add", "skills/alias");
    sh(fx.repo, "commit", "-qm", "alias", "--", "skills/alias");
    const draft: Draft = { skills: { alpha: { to: "alias/sub" } } };

    assert.match(
        (await fx.organizer.preview(await fx.rootId(), draft)).blocked.join(" "),
        /inside a skill or a file \(alias\)/,
    );
});

test("existing folders: kept names are usable, too-deep ones are never offered, and their links are listed (F6, F7)", async () => {
    const fx = fixture();

    put(join(fx.root, "Languages", "C#", "csharp", "SKILL.md"), GAMMA.replace("gamma", "csharp"));
    put(join(fx.root, "a", "b", "c", "d", "deep", "SKILL.md"), GAMMA.replace("gamma", "deep"));
    sh(fx.repo, "add", "skills");
    sh(fx.repo, "commit", "-qm", "more", "--", "skills");
    const root = await fx.rootId();
    const ids = (await fx.organizer.categories(root)).categories.map(({ id }) => id);

    assert.ok(ids.includes("Languages/C#"));
    assert.ok(!ids.includes("a/b/c/d"));
    await assert.rejects(
        fx.organizer.saveCategories([{ id: "Languages/C#/guide", description: "C#." }]),
        { status: 400 },
    );
    await fx.organizer.saveCategories([{ id: "Languages/C#/guide", description: "C#." }], root);

    const preview = await fx.organizer.preview(root, { skills: { alpha: { to: "Languages/C#" } } });

    assert.deepEqual(preview.blocked, []);
    assert.ok(preview.warnings.some((line) => line.includes("would need URL escapes")));
    assert.ok(!preview.edits.some(({ final }) => final === "README.md"));
});
