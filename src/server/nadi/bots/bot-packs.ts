import { createHash, randomUUID } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import type { NadiApp } from "../../app.ts";
import { APP_ROOT } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { agentFileFolder, agentFrontmatter, readAgentSource } from "../agent-files/agent-files.ts";
import { publishAgentFile as publish } from "../agent-files/agent-file-create.ts";
import { mainAgentPath } from "../computer/host-cutover.ts";
import {
    allocateSetupHostWorkspace,
    SETUP_HOST_WORKSPACE_RULE,
    validateHostWorkspace,
} from "./bot-workspaces.ts";
import type { BotProfile } from "./bots.ts";
import { ownerOf } from "./owner.ts";

type Starter = { id: string; name: string; requiresBrowser?: true };
const assistant: Starter = { id: "assistant", name: "Assistant" };
const researcher: Starter = { id: "researcher", name: "Researcher", requiresBrowser: true };

type Pack = {
    id: string;
    name: string;
    workers: readonly Starter[];
    lead?: Starter;
    defaultSelected?: true;
};
const packs: ReadonlyMap<string, Pack> = new Map([
    [
        "skills",
        {
            id: "skills",
            name: "Skills",
            defaultSelected: true,
            lead: { id: "skill-curator", name: "Skill Curator" },
            workers: [{ id: "skill-finder", name: "Skill Finder", requiresBrowser: true }],
        },
    ],
    [
        "developer",
        {
            id: "developer",
            name: "Developer",
            lead: { id: "dev-coordinator", name: "Dev Coordinator" },
            workers: [
                { id: "scout", name: "Scout" },
                researcher,
                { id: "builder", name: "Builder" },
                { id: "reviewer", name: "Reviewer" },
            ],
        },
    ],
    [
        "marketing",
        {
            id: "marketing",
            name: "Marketing",
            lead: { id: "marketing-lead", name: "Marketing Lead" },
            workers: [researcher, { id: "writer", name: "Writer" }],
        },
    ],
    [
        "home",
        {
            id: "home",
            name: "Home",
            workers: [
                { id: "coach", name: "Coach" },
                { id: "watcher", name: "Watcher", requiresBrowser: true },
            ],
        },
    ],
]);

const filename = (id: string) => `nadi-starter-${id}.md`;

function entries(folder: string) {
    try {
        return readdirSync(folder);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
        }

        throw new HttpError(409, "Cannot check an agent-file folder for existing bots.");
    }
}

function inventory(app: NadiApp) {
    const folders = app.bots.agentFolders();
    const names = new Set(app.bots.agentFiles().map((file) => file.name.toLowerCase()));
    const files = new Set(folders.flatMap(entries).map((name) => name.toLowerCase()));

    const stored = app.bots.list({ archived: true }).map(({ bot }) => bot);

    for (const bot of stored) {
        names.add(bot.name.toLowerCase());

        // A missing file can still be claimed by an archived bot. Do not revive it through a pack.
        if (bot.file !== undefined && bot.fileClaimReleased !== true) {
            files.add(basename(bot.file).toLowerCase());
        }
    }

    return { folder: folders[0]!, names, files, stored };
}

type Inventory = ReturnType<typeof inventory>;

export function listBotPacks(app: NadiApp) {
    const { names, files } = inventory(app);

    return {
        packs: Array.from(packs, ([id, pack]) => {
            const bots = pack.lead === undefined ? pack.workers : [pack.lead, ...pack.workers];

            return {
                id,
                name: pack.name,
                defaultSelected: pack.defaultSelected === true,
                requiresBrowser: bots.some((bot) => bot.requiresBrowser === true),
                bots: bots.map((bot) => ({
                    name: bot.name,
                    requiresBrowser: bot.requiresBrowser === true,
                    nameExists: names.has(bot.name.toLowerCase()),
                    fileExists: files.has(filename(bot.id)),
                })),
            };
        }),
    };
}

function selectedPacks(ids: unknown): Pack[] {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && packs.has(id))) {
        throw new HttpError(
            400,
            "packs must be an array of skills, developer, marketing or home IDs.",
        );
    }

    return [...new Set<string>(ids)].map((id) => packs.get(id)!);
}

type StarterWorkspace = { folder?: string; notes?: string };
type WorkspaceFor = (bot: Starter) => StarterWorkspace;

function sourceFor(bot: Starter, { folder, notes }: StarterWorkspace) {
    const source = readFileSync(new URL(`starter-packs/${bot.id}.md`, import.meta.url), "utf8");

    const { frontmatter, body } = agentFrontmatter(source);
    const header = {
        ...frontmatter,
        name: bot.name,
        nadiStarter: bot.id,
        ...(folder === undefined ? {} : { nadiFolder: folder }),
    };

    return renderStarter(header, `\n${body}${notes === undefined ? "" : `\n\n${notes}\n`}`);
}

function existing({ names, files }: Inventory, bot: Starter) {
    if (names.has(bot.name.toLowerCase())) {
        return "name";
    }

    return files.has(filename(bot.id)) ? "file" : undefined;
}

function install(state: Inventory, bot: Starter, workspace: WorkspaceFor) {
    const reason = existing(state, bot);

    if (reason !== undefined) {
        return reason;
    }

    const target = workspace(bot);

    try {
        if (!publish(state.folder, filename(bot.id), sourceFor(bot, target))) {
            return "file";
        }
    } catch {
        throw new HttpError(
            409,
            `Cannot write the starter file for ${bot.name}. Check the agent folder's permissions and hard-link support.`,
        );
    }

    state.names.add(bot.name.toLowerCase());
    state.files.add(filename(bot.id));
}

// Pack choices and Om setup share one publication/activation turn per running app.
const tails = new WeakMap<NadiApp, Promise<unknown>>();

function enqueue<T>(app: NadiApp, run: () => Promise<T>): Promise<T> {
    const result = (tails.get(app) ?? Promise.resolve()).then(run);

    tails.set(
        app,
        result.catch(() => {}),
    );

    return result;
}

function starterPath(folder: string, bot: Starter) {
    return join(folder, filename(bot.id));
}

// A filename on its own does not make an owner-authored bot a pack member.
function matchesStarter(folder: string, bot: Starter): boolean {
    try {
        const { frontmatter } = agentFrontmatter(readAgentSource(starterPath(folder, bot)));

        return frontmatter.nadiStarter === bot.id && frontmatter.name === bot.name;
    } catch {
        return false;
    }
}

function needsActivation(state: Inventory, bot: Starter): boolean {
    const path = starterPath(state.folder, bot);
    const occupied = state.stored.some(
        (existing) =>
            existing.name.toLowerCase() === bot.name.toLowerCase() ||
            (existing.file === path && existing.fileClaimReleased !== true),
    );

    return !occupied && state.files.has(filename(bot.id)) && matchesStarter(state.folder, bot);
}

function availableWorker(bot: BotProfile): boolean {
    return bot.main !== true && bot.paused?.delegations !== true;
}

function isActiveStarter(app: NadiApp, folder: string, starter: Starter, forDelegation = false) {
    const matches = app.bots
        .list()
        .filter(({ bot }) => bot.name.toLowerCase() === starter.name.toLowerCase());
    const found = matches.length === 1 ? matches[0]?.bot : undefined;

    return (
        found?.file === starterPath(folder, starter) &&
        found.fileClaimReleased !== true &&
        (!forDelegation || availableWorker(found)) &&
        matchesStarter(folder, starter)
    );
}

type Receipt = {
    installed: string[];
    skipped: (
        | { name: string; reason: "name" | "file" }
        | { name: string; reason: "dependency"; workers: string[] }
    )[];
};

async function installWave(
    app: NadiApp,
    candidates: readonly Starter[],
    workspace: WorkspaceFor,
    receipt: Receipt,
) {
    if (candidates.length === 0) {
        return;
    }

    const state = inventory(app);
    const pending = [];

    for (const bot of candidates) {
        const reason = needsActivation(state, bot) ? undefined : install(state, bot, workspace);

        if (reason === undefined) {
            pending.push(bot);
        } else {
            receipt.skipped.push({ name: bot.name, reason });
        }
    }

    if (pending.length === 0) {
        return;
    }

    await app.bots.resyncAgentFiles();
    const inactive = pending.filter((bot) => !isActiveStarter(app, state.folder, bot));

    if (inactive.length > 0) {
        const names = inactive.map(({ name }) => name).join(", ");

        throw new HttpError(
            409,
            `Starter files saved but bots did not load: ${names}. Check agent-file warnings.`,
        );
    }

    receipt.installed.push(...pending.map(({ name }) => name));
}

function readyLeads(app: NadiApp, chosen: Pack[], receipt: Receipt): Starter[] {
    const folder = app.bots.agentFolders()[0]!;
    const leads = [];

    for (const { lead, workers } of chosen) {
        if (lead === undefined) {
            continue;
        }

        const unavailable = workers.filter((bot) => !isActiveStarter(app, folder, bot, true));

        if (unavailable.length > 0) {
            receipt.skipped.push({
                name: lead.name,
                reason: "dependency",
                workers: unavailable.map(({ name }) => name),
            });
        } else {
            leads.push(lead);
        }
    }

    return leads;
}

type PackRequest = { packs?: unknown; setupOm?: unknown; folder?: unknown; placement?: unknown };

async function packWorkspace(
    app: NadiApp,
    { folder, placement }: PackRequest,
): Promise<WorkspaceFor> {
    if (placement === undefined) {
        const existing = folder === undefined ? undefined : validateHostWorkspace(app, folder);

        return () => ({ folder: existing });
    }

    if (folder !== undefined || (placement !== "host" && placement !== "docker")) {
        throw new HttpError(400, "Choose host or docker placement without a custom folder.");
    }

    if (placement === "host") {
        return (bot) => ({
            folder: allocateSetupHostWorkspace(app, bot.id),
            notes: SETUP_HOST_WORKSPACE_RULE,
        });
    }

    if (!(await app.computer.linuxEngineReachable())) {
        throw new HttpError(
            409,
            "Docker is not available. Start Docker with Linux containers or choose Host.",
        );
    }

    return () => ({});
}

function uniqueStarters(starters: readonly Starter[]): Starter[] {
    const seen = new Set<string>();

    return starters.filter((bot) => {
        if (seen.has(bot.id)) {
            return false;
        }

        seen.add(bot.id);

        return true;
    });
}

export async function installBotPacks(app: NadiApp, request: PackRequest) {
    const chosen = selectedPacks(request.packs);
    const receipt: Receipt = { installed: [], skipped: [] };

    return enqueue(app, async () => {
        const workspace = await packWorkspace(app, request);
        const workers = uniqueStarters(chosen.flatMap((pack) => pack.workers));

        if (request.setupOm === true) {
            await setupStarterOm(app);
            workers.unshift(assistant);
        } else if (workers.length === 0) {
            return receipt;
        }

        await app.bots.syncAgentFiles();
        await installWave(app, workers, workspace, receipt);
        const leads = readyLeads(app, chosen, receipt);

        await installWave(app, leads, workspace, receipt);

        const owner = ownerOf(app);

        if (owner !== undefined && receipt.installed.length > 0) {
            const installedNames = new Set(receipt.installed.map((name) => name.toLowerCase()));
            const activeBots = app.bots.list();

            for (const pack of chosen) {
                const members =
                    pack.lead === undefined ? pack.workers : [pack.lead, ...pack.workers];
                const ids = members
                    .filter((member) => installedNames.has(member.name.toLowerCase()))
                    .map(
                        (member) =>
                            activeBots.find(
                                ({ bot }) => bot.name.toLowerCase() === member.name.toLowerCase(),
                            )?.bot.id,
                    )
                    .filter((botId): botId is string => botId !== undefined);

                if (ids.length > 0) {
                    await app.sidebarLayout.ensurePackFolder(owner, pack.id, pack.name, ids);
                }
            }
        }

        return receipt;
    });
}

async function setupStarterOm(app: NadiApp) {
    const id = app.sessionTools.mainBotSession();
    const bot = id === undefined ? undefined : app.sessionMeta(id)?.bot;

    if (id === undefined || bot?.main !== true) {
        throw new HttpError(404, "No such main bot.");
    }

    if (syncStarterOmFile(app, bot)) {
        await app.bots.resyncAgentFiles();
        const current = app.sessionMeta(id)?.bot;

        if (current?.file === mainAgentPath(app.home)) {
            await app.toolPolicies.applyStarterMainPolicy(id, current);
        }
    }
}

function isRegularExistingFile(path: string): boolean {
    try {
        return lstatSync(path).isFile();
    } catch {
        return false;
    }
}

function isSymlinkPath(path: string): boolean {
    try {
        return lstatSync(path).isSymbolicLink();
    } catch {
        return false;
    }
}

const STARTER_TOOL_KEYS = [
    "tools",
    "toolGroups",
    "excludeTools",
    "defaultTools",
    "template",
    "templateMode",
    "templateOverrides",
] as const;

function stripStarterToolKeys(record: Record<string, unknown>): Record<string, unknown> {
    const next = { ...record };

    for (const key of STARTER_TOOL_KEYS) {
        delete next[key];
    }

    return next;
}

function hasAnyKey(
    keys: readonly string[],
    ...records: (Record<string, unknown> | undefined)[]
): boolean {
    return records.some(
        (record) => record !== undefined && keys.some((key) => Object.hasOwn(record, key)),
    );
}

function mergeStarterSystem(
    templateSystem: Record<string, unknown> | undefined,
    ...existing: (Record<string, unknown> | undefined)[]
): Record<string, unknown> | undefined {
    const current = existing.reduce<Record<string, unknown>>((acc, record) => {
        const system = asPlainObject(record?.system);

        return system === undefined ? acc : { ...acc, ...system };
    }, {});

    if (templateSystem === undefined) {
        return Object.keys(current).length > 0 ? current : undefined;
    }

    return { ...templateSystem, ...current };
}

/** Preserve owner `preloadSkills`, `memoryInjection` and explicit `system` capability settings. */
function templateNadiFor(
    templateNadi: Record<string, unknown>,
    current: Record<string, unknown> | undefined,
    existingNadi: Record<string, unknown> | undefined,
    existingNoid: Record<string, unknown> | undefined,
): Record<string, unknown> {
    const next = { ...templateNadi };

    if (hasAnyKey(["preloadSkills"], current, existingNoid, existingNadi)) {
        delete next.preloadSkills;
    }

    if (hasAnyKey(["memoryInjection"], current, existingNoid, existingNadi)) {
        delete next.memoryInjection;
    }

    const system = mergeStarterSystem(
        asPlainObject(next.system),
        current,
        existingNoid,
        existingNadi,
    );

    if (system !== undefined) {
        next.system = system;
    }

    return next;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

// Only setup can seed Om. Leave unmarked owner files and symlinks untouched.
function syncStarterOmFile(app: NadiApp, bot: BotProfile): boolean {
    const canonical = mainAgentPath(app.home);
    const legacy = mainAgentPath(app.home, "noid.md");
    const templateSource = readFileSync(new URL("starter-packs/om.md", import.meta.url), "utf8");
    const { frontmatter: templateFm, body: templateBody } = agentFrontmatter(templateSource);

    if (isSymlinkPath(canonical)) {
        return false;
    }

    if (!existsSync(canonical) && existsSync(legacy)) {
        return false;
    }

    let existingFm: Record<string, unknown> | undefined;

    if (existsSync(canonical)) {
        if (!isRegularExistingFile(canonical)) {
            return false;
        }

        try {
            const parsed = agentFrontmatter(readAgentSource(canonical));

            if (parsed.frontmatter.nadiStarter !== "om") {
                return false;
            }

            existingFm = parsed.frontmatter;
        } catch {
            return false;
        }
    }

    const cleanedExisting = existingFm === undefined ? {} : stripStarterToolKeys(existingFm);
    const existingNadi = stripStarterToolKeys(asPlainObject(existingFm?.nadi) ?? {});
    const existingNoid = asPlainObject(existingFm?.noid);
    const templateNadi = templateNadiFor(
        asPlainObject(templateFm.nadi) ?? {},
        existingFm,
        existingNadi,
        existingNoid,
    );
    const merged: Record<string, unknown> = {
        ...cleanedExisting,
        ...templateFm,
        nadi: {
            ...existingNadi,
            ...templateNadi,
        },
    };

    if (existingNoid !== undefined) {
        const cleanedNoid = stripStarterToolKeys(existingNoid);

        delete cleanedNoid.system;

        if (Object.keys(cleanedNoid).length > 0) {
            merged.noid = cleanedNoid;
        } else {
            delete merged.noid;
        }
    }

    const parsedFolder = agentFileFolder(merged);

    if (bot.kind === "host") {
        if (parsedFolder.folder === undefined && bot.workspacePath !== undefined) {
            merged.nadiFolder = bot.workspacePath;
            delete merged.noidFolder;
        }
    } else if (parsedFolder.folder !== undefined) {
        delete merged.nadiFolder;
        delete merged.noidFolder;
    }

    const nextContent = renderStarter(merged, `\n${templateBody}`);
    const folder = dirname(canonical);

    mkdirSync(folder, { recursive: true });

    if (existingFm === undefined) {
        try {
            return publish(folder, basename(canonical), nextContent);
        } catch {
            throw new HttpError(
                409,
                `Cannot write ${basename(canonical)}. Check the agent folder's permissions and try again.`,
            );
        }
    }

    replaceStarter(canonical, nextContent);

    return true;
}

/**
 * Keep a Nadi-managed starter `om.md`'s `nadiFolder` aligned after setup moves Om between Computer and Host.
 * Never creates a file, never replaces a symlink, and never edits an owner-authored `om.md` lacking `nadiStarter: om`.
 */
export function syncStarterOmFolder(app: NadiApp, bot: BotProfile): boolean {
    const canonical = mainAgentPath(app.home);

    if (!isRegularExistingFile(canonical)) {
        return false;
    }

    let parsed: ReturnType<typeof agentFrontmatter>;
    let source: string;

    try {
        source = readAgentSource(canonical);
        parsed = agentFrontmatter(source);
    } catch {
        return false;
    }

    if (parsed.frontmatter.nadiStarter !== "om") {
        return false;
    }

    const nextFm: Record<string, unknown> = { ...parsed.frontmatter };
    const parsedFolder = agentFileFolder(nextFm);

    if (bot.kind === "host") {
        if (bot.workspacePath === undefined) {
            return false;
        }

        nextFm.nadiFolder = bot.workspacePath;
        delete nextFm.noidFolder;
    } else if (parsedFolder.folder !== undefined) {
        delete nextFm.nadiFolder;
        delete nextFm.noidFolder;
    } else {
        return false;
    }

    const clean = starterHash(source) === parsed.frontmatter.nadiStarterHash;

    replaceStarter(
        canonical,
        clean ? renderStarter(nextFm, parsed.body) : markdown(nextFm, parsed.body),
    );

    return true;
}

const markdown = (fm: Record<string, unknown>, body: string) => `---\n${stringify(fm)}---${body}`;
const hashLine = /^nadiStarterHash: ["']?[0-9a-f]{16}["']?\r?\n/m;
const withoutHash = (source: string) =>
    source.replace(/^---\r?\n[^]*?^---[ \t]*$/m, (header) => header.replace(hashLine, ""));
const starterHash = (source: string) =>
    createHash("sha256").update(withoutHash(source)).digest("hex").slice(0, 16);

function renderStarter(fm: Record<string, unknown>, body: string) {
    const { nadiStarterHash: _old, ...header } = fm;

    return markdown({ ...header, nadiStarterHash: starterHash(markdown(header, body)) }, body);
}

function replaceStarter(path: string, source: string) {
    const stage = mkdtempSync(join(dirname(path), ".nadi-starter-"));
    const staged = join(stage, basename(path));

    try {
        writeFileSync(staged, source, { flag: "wx", mode: 0o600 });
        renameSync(staged, path);
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

function packWorkersForLead(leadId: string): readonly Starter[] {
    for (const pack of packs.values()) {
        if (pack.lead?.id === leadId) {
            return pack.workers;
        }
    }

    return [];
}

function isActiveStarterForUpdate(app: StarterApp, starter: Starter): boolean {
    if (app.bots.list === undefined) {
        return false;
    }

    const matches = app.bots
        .list()
        .filter(({ bot }) => bot.name.toLowerCase() === starter.name.toLowerCase());
    const found = matches.length === 1 ? matches[0]?.bot : undefined;

    if (found === undefined || found.fileClaimReleased === true || !availableWorker(found)) {
        return false;
    }

    return [...new Set(app.bots.agentFolders())].some(
        (folder) =>
            found.file === starterPath(folder, starter) &&
            isRegularExistingFile(found.file) &&
            matchesStarter(folder, starter),
    );
}

function verifiedTemplateDelegates(
    app: StarterApp,
    templateId: string,
    templateDelegates: readonly unknown[],
    currentDelegates: readonly unknown[] = [],
): string[] {
    const templateNames = templateDelegates.filter(
        (name): name is string => typeof name === "string",
    );
    const templateKeys = new Set(templateNames.map((name) => name.trim().toLowerCase()));
    const existingByKey = new Map<string, string>();
    const extras: string[] = [];

    for (const entry of currentDelegates) {
        if (typeof entry !== "string") {
            continue;
        }

        const key = entry.trim().toLowerCase();

        if (!existingByKey.has(key)) {
            existingByKey.set(key, entry);

            if (!templateKeys.has(key)) {
                extras.push(entry);
            }
        }
    }

    const workers = packWorkersForLead(templateId);
    const merged: string[] = [];

    for (const entry of templateNames) {
        const key = entry.trim().toLowerCase();
        const existing = existingByKey.get(key);

        if (existing !== undefined) {
            merged.push(existing);
            continue;
        }

        const worker = workers.find((starter) => starter.name.toLowerCase() === key);

        if (worker !== undefined && isActiveStarterForUpdate(app, worker)) {
            merged.push(entry);
        }
    }

    return [...merged, ...extras];
}

function mergeStarterDelegates(
    app: StarterApp,
    templateId: string,
    current: Record<string, unknown>,
    templateDelegates: unknown,
    clean: boolean,
): { present: boolean; value: unknown } {
    const hasCurrent = Object.hasOwn(current, "delegates");
    const hasNamespaceDelegates = hasAnyKey(
        ["delegates"],
        asPlainObject(current.nadi),
        asPlainObject(current.noid),
    );

    if (hasNamespaceDelegates || templateDelegates === undefined) {
        return { present: hasCurrent, value: current.delegates };
    }

    if (hasCurrent) {
        if (
            !clean ||
            current.delegates === "all" ||
            templateDelegates === "all" ||
            !Array.isArray(current.delegates) ||
            !Array.isArray(templateDelegates)
        ) {
            return { present: true, value: current.delegates };
        }

        return {
            present: true,
            value: verifiedTemplateDelegates(app, templateId, templateDelegates, current.delegates),
        };
    }

    if (!Array.isArray(templateDelegates)) {
        return { present: true, value: templateDelegates };
    }

    return {
        present: true,
        value: verifiedTemplateDelegates(app, templateId, templateDelegates),
    };
}

function templateHeaderFor(
    templateFm: Record<string, unknown>,
    keepTools: boolean,
    clean: boolean,
    ...existing: (Record<string, unknown> | undefined)[]
): Record<string, unknown> {
    const next = keepTools ? stripStarterToolKeys(templateFm) : { ...templateFm };

    if (!clean) {
        if (hasAnyKey(["skills", "excludeSkills"], ...existing)) {
            delete next.skills;
        }

        if (hasAnyKey(["mcp"], ...existing)) {
            delete next.mcp;
        }
    }

    return next;
}

function isKnownStarterId(id: unknown): boolean {
    return (
        id === assistant.id ||
        [...packs.values()].some(
            ({ lead, workers }) => lead?.id === id || workers.some((worker) => worker.id === id),
        )
    );
}

function starterTemplateId(file: string, fm: Record<string, unknown>): string | undefined {
    const id = fm.nadiStarter;

    if (typeof id !== "string" || typeof fm.name !== "string") {
        return;
    }

    if (id === "om" && file === "om.md") {
        return id;
    }

    if (file !== filename(id)) {
        return;
    }

    return isKnownStarterId(id) ? id : /^generalist(?:-\d+)?$/.test(id) ? assistant.id : undefined;
}

function mergeStarterHeader(
    app: StarterApp,
    template: string,
    current: Record<string, unknown>,
    templateFm: Record<string, unknown>,
    clean: boolean,
) {
    const currentNadi = asPlainObject(current.nadi);
    const currentNoid = asPlainObject(current.noid);
    const keepTools = !clean && hasAnyKey(STARTER_TOOL_KEYS, current, currentNadi, currentNoid);
    const preservedTop = keepTools ? { ...current } : stripStarterToolKeys(current);
    const preservedNadi = keepTools
        ? { ...(currentNadi ?? {}) }
        : stripStarterToolKeys(currentNadi ?? {});
    const templateNadi = templateNadiFor(
        asPlainObject(templateFm.nadi) ?? {},
        current,
        preservedNadi,
        currentNoid,
    );
    const mergedNadi = { ...preservedNadi, ...templateNadi };
    const templateHeader = templateHeaderFor(
        templateFm,
        keepTools,
        clean,
        current,
        currentNadi,
        currentNoid,
    );
    const delegates = mergeStarterDelegates(app, template, current, templateFm.delegates, clean);
    const header: Record<string, unknown> = {
        ...preservedTop,
        ...templateHeader,
        name: current.name,
        nadiStarter: current.nadiStarter,
        ...(Object.keys(mergedNadi).length > 0 ? { nadi: mergedNadi } : {}),
    };

    if (delegates.present) {
        header.delegates = delegates.value;
    } else {
        delete header.delegates;
    }

    const keepUnsigned =
        !clean &&
        (keepTools ||
            !isDeepStrictEqual(header.delegates, templateFm.delegates) ||
            !isDeepStrictEqual(mergedNadi.system, asPlainObject(templateFm.nadi)?.system));

    return { header, keepUnsigned };
}

function candidate(app: StarterApp, file: string, source: string) {
    const { frontmatter: fm, body } = agentFrontmatter(source);
    const template = starterTemplateId(file, fm);

    if (template === undefined) {
        return;
    }

    const next = agentFrontmatter(
        readFileSync(new URL(`starter-packs/${template}.md`, import.meta.url), "utf8"),
    );
    const { nadiStarterHash: baseline, ...current } = fm;
    const clean = baseline === starterHash(source);
    const { header, keepUnsigned } = mergeStarterHeader(
        app,
        template,
        current,
        next.frontmatter,
        clean,
    );
    const notes = body.endsWith(`\n\n${SETUP_HOST_WORKSPACE_RULE}\n`)
        ? `\n\n${SETUP_HOST_WORKSPACE_RULE}\n`
        : "";
    const nextBody = `\n${next.body}${notes}`;

    if (isDeepStrictEqual(current, header) && body.trimStart() === nextBody.trimStart()) {
        return;
    }

    return {
        name: fm.name as string,
        next: keepUnsigned ? markdown(header, nextBody) : renderStarter(header, nextBody),
        clean,
    };
}

type StarterApp = Pick<NadiApp, "home"> & {
    bots: Pick<NadiApp["bots"], "agentFolders" | "resyncAgentFiles"> &
        Partial<Pick<NadiApp["bots"], "list">>;
};

function* starterChanges(app: StarterApp) {
    for (const folder of new Set(app.bots.agentFolders())) {
        for (const file of entries(folder)) {
            const path = join(folder, file);

            if (!/^(om|nadi-starter-[\w-]+)\.md$/.test(file) || !isRegularExistingFile(path)) {
                continue;
            }

            try {
                const source = readAgentSource(path);
                const update = candidate(app, file, source);

                if (update) {
                    const { clean, ...bot } = update;
                    const id = createHash("sha256")
                        .update(path)
                        .update("\0")
                        .update(source)
                        .update("\0")
                        .update(update.next)
                        .digest("hex");

                    yield {
                        ...bot,
                        source,
                        file,
                        path,
                        id,
                        status: clean ? ("clean" as const) : ("modified" as const),
                    };
                }
            } catch {
                // Unreadable/invalid agent files are already reported by the agent loader.
            }
        }
    }
}

export function listStarterUpdates(app: StarterApp, root = APP_ROOT) {
    const local = join(app.home, ".agents", "skills");
    const hasSkill = (dir: string) => existsSync(join(dir, "SKILL.md"));
    const skills = join(root, "skills");
    const shadowedSkills = entries(skills).filter(
        (name) => hasSkill(join(skills, name)) && hasSkill(join(local, name)),
    );
    const bots = [...starterChanges(app)].map(({ source, next, ...bot }) => {
        const lines = (text: string) => withoutHash(text).split("\n");
        const before = lines(source);
        const after = lines(next);
        const removed = before.filter((line) => !after.includes(line));
        const added = after.filter((line) => !before.includes(line));
        const diff = [
            ...removed.slice(0, 59).map((line) => `- ${line}`),
            ...added.slice(0, 59).map((line) => `+ ${line}`),
        ];

        return { ...bot, diff: diff.join("\n") || "Line order or formatting changed." };
    });

    return { bots, shadowedSkills };
}

export async function applyStarterUpdates(app: StarterApp, ids: string[]) {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
        throw new HttpError(400, "ids must be an array of starter update IDs.");
    }

    const updated: string[] = [];
    const backups: string[] = [];

    try {
        for (const bot of starterChanges(app)) {
            if (!ids.includes(bot.id)) {
                continue;
            }

            if (bot.status === "modified") {
                let backup = `${bot.path}.bak`;

                try {
                    writeFileSync(backup, bot.source, { flag: "wx", mode: 0o600 });
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                        throw error;
                    }

                    backup = `${bot.path}.${randomUUID()}.bak`;
                    writeFileSync(backup, bot.source, { flag: "wx", mode: 0o600 });
                }

                backups.push(backup);
            }

            replaceStarter(bot.path, bot.next);
            updated.push(bot.id);
        }
    } finally {
        if (updated.length > 0) {
            await app.bots.resyncAgentFiles();
        }
    }

    return { updated, backups };
}
