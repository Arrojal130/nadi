/**
 * The owner's secret vault: API keys and tokens the owner pastes into a Secret box, kept out of the model's sight, and
 * put into a bot's `bash` by name. One JSON file in `<dataDir>/secrets/` (0600 in a 0700 folder on Unix):
 * plaintext under the OS user boundary, never sourced by a shell. Each secret lists the bots that may use it (`pi`: sessions with no bot).
 *
 * Every read and write is synchronous. The app is one process per data folder (`lock.ts`), so a caller that checks,
 * writes and answers without an await in between is the vault's lock.
 */
import {
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
    type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { BotProfile } from "../nadi/bots/bots.ts";

/** The id that stands for sessions with no bot in a secret's list. Bot ids are 8 hex digits, so it never clashes. */
export const PI_BOT = "pi";
/** Names are environment variable names. */
const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** Shorter values could not be redacted from output without hiding ordinary text. */
export const MIN_VALUE = 8;
const MAX_VALUE_BYTES = 16 * 1024;
const MAX_ENTRIES = 500;
const MAX_FILE_BYTES = 512 * 1024;

/** Most secrets one `bash` or `write_dotenv` call may name. */
export const MAX_NAMES = 20;

type StoredSecret = {
    kind: "secret";
    value: string;
    /** The bots that may use it: bot ids, or `pi`. */
    bots: string[];
    note?: string;
    updated: string;
    by: "box" | "settings";
    /** The Secret box call that stored it (`taskId:callId`): its replay after a restart knows it landed. */
    call?: string;
};

type WorkspaceEnv = {
    kind: "env";
    workspace: string;
    value: string;
    note?: string;
    updated: string;
    by: "tool" | "settings";
};

export type SecretEntry = StoredSecret | WorkspaceEnv;

type VaultFile = { version: 1; entries: Record<string, SecretEntry> };

const BLOCKED_ENV_NAMES = new Set([
    "PATH",
    "BASH_ENV",
    "ENV",
    "SHELL",
    "HOME",
    "IFS",
    "PS4",
    "PROMPT_COMMAND",
    "NODE_OPTIONS",
    "RUBYOPT",
]);
const BLOCKED_ENV_PREFIX = /^(LD_|DYLD_|PYTHON|PERL5|GIT_|SSH_)/;

/** A valid name for automatic workspace injection; named secrets have their own policy. */
export function isBotEnvName(name: unknown): name is string {
    return (
        typeof name === "string" &&
        NAME.test(name) &&
        !BLOCKED_ENV_NAMES.has(name) &&
        !BLOCKED_ENV_PREFIX.test(name)
    );
}

export function botEnvNameList(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || value.length > MAX_ENTRIES || !value.every(isBotEnvName)) {
        return undefined;
    }

    return [...new Set(value)];
}

/** A secret as a bot may see it: no value. */
export type SecretName = { name: string; kind: "secret"; note?: string; updated: string };

/** A vault entry as Settings may inspect it: never includes `value`. */
export type VaultSummary = {
    name: string;
    kind: "secret" | "env";
    bots: string[];
    note?: string;
    updated: string;
    by: "box" | "tool" | "settings";
    workspace?: string;
};

/** The vault's file can't be trusted: it is never rewritten from what could be read of it. */
export class VaultError extends Error {}

/** An invalid input rejected before changing the vault. */
export class VaultInputError extends VaultError {}

/** A name already belongs to a vault entry that this write cannot replace. */
export class VaultConflictError extends VaultError {}

/** The new file is in place but its folder could not be synced: it may or may not survive a crash. */
export class VaultUncertain extends Error {}

export const botKey = (bot: BotProfile | undefined) => bot?.id ?? PI_BOT;

/** Names of remembered browser sign-ins (`browser-logins.ts`): the browser's alone, never a bot's to use. */
export const BROWSER_LOGIN_PREFIX = "BROWSER_LOGIN_";

export const isBrowserLogin = (name: string) => name.startsWith(BROWSER_LOGIN_PREFIX);

export function checkName(name: unknown): string {
    if (typeof name !== "string" || !NAME.test(name)) {
        throw new Error(
            "A secret's name is an environment variable name: capitals, digits and _, up to 64.",
        );
    }

    return name;
}

function settingsNote(note: string | undefined, previous: string | undefined): string | undefined {
    const normalized =
        note === undefined ? previous : note.replace(/\s+/g, " ").trim() || undefined;

    if (normalized !== undefined && normalized.length > 400) {
        throw new VaultInputError("Note must be 400 characters or fewer.");
    }

    return normalized;
}

/** Why a value can't be stored, or undefined. Never says what the value is. */
export function valueProblem(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length < MIN_VALUE) {
        return `A secret has at least ${MIN_VALUE} characters.`;
    }

    return singleLineProblem(value, "A secret");
}

function envValueProblem(value: unknown): string | undefined {
    if (typeof value !== "string" || value === "") {
        return "A workspace env value must not be empty.";
    }

    return singleLineProblem(value, "A workspace env value");
}

function singleLineProblem(value: string, label: string): string | undefined {
    if (Buffer.byteLength(value) > MAX_VALUE_BYTES) {
        return `${label} has at most 16 KB.`;
    }

    if (/[\0\r\n]/.test(value)) {
        return `${label} is one line, without NUL.`;
    }

    return undefined;
}

function isWorkspace(value: unknown): value is string {
    return (
        typeof value === "string" &&
        isAbsolute(value) &&
        !value.includes("\0") &&
        resolve(value) === value
    );
}

function validStoredSecret(entry: Partial<StoredSecret>): boolean {
    return (
        valueProblem(entry.value) === undefined &&
        Array.isArray(entry.bots) &&
        entry.bots.every((bot) => typeof bot === "string") &&
        (entry.by === "box" || entry.by === "settings") &&
        (entry.call === undefined || typeof entry.call === "string")
    );
}

function validEntry(entry: unknown): entry is SecretEntry {
    if (typeof entry !== "object" || entry === null) {
        return false;
    }

    const each = entry as Partial<SecretEntry>;

    if (
        typeof each.updated !== "string" ||
        (each.note !== undefined && typeof each.note !== "string")
    ) {
        return false;
    }

    switch (each.kind) {
        case "secret":
            return validStoredSecret(each);
        case "env":
            return (
                envValueProblem(each.value) === undefined &&
                isWorkspace(each.workspace) &&
                (each.by === "tool" || each.by === "settings")
            );
        default:
            return false;
    }
}

/** The whole file, checked: anything else is a `VaultError`, and the file stays as it is. */
function parseVault(text: string): VaultFile {
    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch {
        throw new VaultError("The secret vault is not valid JSON.");
    }

    const file = parsed as Partial<VaultFile> | null;
    const entries = file?.entries;

    if (
        file?.version !== 1 ||
        typeof entries !== "object" ||
        entries === null ||
        Array.isArray(entries) ||
        Object.entries(entries).some(([name, entry]) => !NAME.test(name) || !validEntry(entry))
    ) {
        throw new VaultError("The secret vault has an entry it does not understand.");
    }

    return { version: 1, entries };
}

export class SecretVault {
    readonly #dir: string;
    readonly #file: string;
    readonly #log: (line: string) => void;

    constructor(dataDir: string, log: (line: string) => void) {
        this.#dir = join(dataDir, "secrets");
        this.#file = join(this.#dir, "vault.json");
        this.#log = log;
    }

    /** The entries, read and checked whole. No file is an empty vault. */
    read(): Record<string, SecretEntry> {
        let fd: number;
        let before: Stats | undefined;

        try {
            this.#requireDirectory();
            before = this.#windowsFile();
            fd = openSync(
                this.#file,
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return {};
            }

            if (error instanceof VaultError) {
                throw error;
            }

            throw new VaultError(
                `The secret vault cannot be opened (${String((error as NodeJS.ErrnoException).code)}).`,
            );
        }

        try {
            const stat = fstatSync(fd);

            if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
                throw new VaultError("The secret vault is not a regular file of a usable size.");
            }

            if (before && (stat.dev !== before.dev || stat.ino !== before.ino)) {
                throw new VaultError("The secret vault changed while opening it.");
            }

            if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
                fchmodSync(fd, 0o600);
                this.#log(`secrets: made ${this.#file} private (0600)`);
            }

            return parseVault(readFileSync(fd, "utf8")).entries;
        } finally {
            closeSync(fd);
        }
    }

    #windowsFile(): Stats | undefined {
        // Node does not expose O_NOFOLLOW on Windows. Do not follow a vault or folder link.
        if (process.platform !== "win32") {
            return undefined;
        }

        const file = lstatSync(this.#file);

        if (!file.isFile()) {
            throw new VaultError("The secret vault must be a regular file, not a link.");
        }

        return file;
    }

    #requireDirectory() {
        if (!lstatSync(this.#dir).isDirectory()) {
            throw new VaultError("The secret vault folder must be a directory, not a link.");
        }
    }

    /** The names `bot` may use, without values. */
    list(bot: string): SecretName[] {
        return Object.entries(this.read()).flatMap(([name, entry]) =>
            entry.kind === "secret" && entry.bots.includes(bot) && !isBrowserLogin(name)
                ? [
                      {
                          name,
                          kind: entry.kind,
                          ...(entry.note === undefined ? {} : { note: entry.note }),
                          updated: entry.updated,
                      },
                  ]
                : [],
        );
    }

    /** Every vault entry for owner Settings inspection, sorted by name and never carrying values. */
    summaries(): VaultSummary[] {
        return Object.entries(this.read())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, entry]) => {
                const { note, value } = entry;
                const safeNote = note !== undefined && (value === "" || !note.includes(value));

                return {
                    name,
                    kind: entry.kind,
                    bots: entry.kind === "secret" ? [...entry.bots] : [],
                    ...(safeNote ? { note } : {}),
                    updated: entry.updated,
                    by: entry.by,
                    ...(entry.kind === "env" ? { workspace: entry.workspace } : {}),
                };
            });
    }

    /** Save from Settings without overwriting workspace env entries; Add cannot replace any entry. */
    saveSecret(
        name: string,
        entry: { value?: string; bots: string[]; note?: string },
        createOnly = false,
    ): void {
        try {
            checkName(name);
        } catch (error) {
            throw new VaultInputError((error as Error).message);
        }

        const bots = [...new Set(entry.bots)];

        if (isBrowserLogin(name)) {
            throw new VaultInputError(
                "A browser sign-in is for the Browser panel only. Delete it to forget it.",
            );
        }

        if (bots.length === 0) {
            throw new VaultInputError("Tick at least one bot that may use it.");
        }

        if (entry.note !== undefined && typeof entry.note !== "string") {
            throw new VaultInputError("Note must be text.");
        }

        const entries = this.read();
        const existing = Object.hasOwn(entries, name) ? entries[name] : undefined;

        if (existing !== undefined && existing.kind !== "secret") {
            throw new VaultConflictError(`${name} is already held by a workspace env variable.`);
        }

        if (createOnly && existing !== undefined) {
            throw new VaultConflictError(`${name} is already stored. Open it to edit it.`);
        }

        if (existing === undefined || entry.value !== undefined) {
            const problem = valueProblem(entry.value);

            if (problem !== undefined) {
                throw new VaultInputError(problem);
            }
        }

        const note = settingsNote(entry.note, existing?.note);

        if (existing === undefined && Object.keys(entries).length >= MAX_ENTRIES) {
            throw new VaultError("The secret vault is full.");
        }

        entries[name] = {
            kind: "secret",
            value: entry.value !== undefined ? entry.value : (existing as StoredSecret).value,
            bots,
            ...(note === undefined ? {} : { note }),
            updated: new Date().toISOString(),
            by: "settings",
        };
        this.#write({ version: 1, entries });
    }

    /** Store or replace a remembered browser sign-in (`BROWSER_LOGIN_…`): never a bot's to use. */
    storeUnshared(name: string, value: string, note: string): void {
        if (!isBrowserLogin(checkName(name))) {
            throw new VaultInputError("Only a browser sign-in is stored without bots.");
        }

        const problem = valueProblem(value);

        if (problem !== undefined) {
            throw new VaultInputError(problem);
        }

        const entries = this.read();
        const existing = Object.hasOwn(entries, name) ? entries[name] : undefined;

        if (existing !== undefined && existing.kind !== "secret") {
            throw new VaultConflictError(`${name} is already held by a workspace env variable.`);
        }

        if (existing === undefined && Object.keys(entries).length >= MAX_ENTRIES) {
            throw new VaultError("The secret vault is full.");
        }

        entries[name] = {
            kind: "secret",
            value,
            bots: [],
            note,
            updated: new Date().toISOString(),
            by: "settings",
        };
        this.#write({ version: 1, entries });
    }

    /** Remove a `kind: "secret"` or `kind: "env"` entry from the vault. */
    deleteEntry(name: string): boolean {
        try {
            checkName(name);
        } catch (error) {
            throw new VaultInputError((error as Error).message);
        }

        const entries = this.read();

        if (!Object.hasOwn(entries, name)) {
            return false;
        }

        delete entries[name];
        this.#write({ version: 1, entries });

        return true;
    }

    /**
     * Store a new secret without taking an existing name. Synchronous from the read to the rename.
     */
    create(
        name: string,
        entry: Pick<StoredSecret, "value" | "bots" | "by" | "call" | "note">,
    ): "stored" | "exists" | "env-conflict" {
        const entries = this.read();
        const existing = entries[name];

        if (isBrowserLogin(name)) {
            throw new VaultInputError("That name is kept for the Browser panel's sign-ins.");
        }

        if (existing !== undefined) {
            return existing.kind === "secret" ? "exists" : "env-conflict";
        }

        if (Object.keys(entries).length >= MAX_ENTRIES) {
            throw new VaultError("The secret vault is full.");
        }

        entries[name] = { kind: "secret", ...entry, updated: new Date().toISOString() };
        this.#write({ version: 1, entries });

        return "stored";
    }

    /** Non-secret values for exactly this canonical workspace. Callers must still apply live injection policy. */
    listEnv(workspace: string): Record<string, string> {
        const values: Record<string, string> = {};

        for (const [name, entry] of Object.entries(this.read())) {
            if (entry.kind === "env" && entry.workspace === workspace) {
                values[name] = entry.value;
            }
        }

        return values;
    }

    /** Update a workspace env value, but never take a name owned by a secret or another workspace. */
    setEnv(name: string, entry: Pick<WorkspaceEnv, "workspace" | "value" | "note" | "by">): void {
        const problem = envValueProblem(entry.value);

        if (!isBotEnvName(name) || !isWorkspace(entry.workspace)) {
            throw new VaultError("That workspace env name or scope is not allowed.");
        }

        if (problem !== undefined) {
            throw new VaultError(problem);
        }

        const entries = this.read();
        const existing = entries[name];

        if (
            existing !== undefined &&
            (existing.kind !== "env" || existing.workspace !== entry.workspace)
        ) {
            throw new VaultError(`${name} is already held by a secret or another workspace.`);
        }

        if (existing === undefined && Object.keys(entries).length >= MAX_ENTRIES) {
            throw new VaultError("The secret vault is full.");
        }

        entries[name] = {
            ...entry,
            ...(entry.note === undefined && existing?.note !== undefined
                ? { note: existing.note }
                : {}),
            kind: "env",
            updated: new Date().toISOString(),
        };
        this.#write({ version: 1, entries });
    }

    /** Sync the staged file and rename it; sync the directory too on Unix. */
    #write(file: VaultFile): void {
        const text = `${JSON.stringify(file, null, 2)}\n`;

        if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
            throw new VaultError("The secret vault is full.");
        }

        const dir = this.#openDir();
        const temp = join(this.#dir, `.vault.${randomBytes(6).toString("hex")}.tmp`);

        try {
            const fd = openSync(
                temp,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                0o600,
            );

            try {
                // Every byte or a throw: a short write never gets renamed over the vault.
                writeFileSync(fd, text);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }

            renameSync(temp, this.#file);
        } catch (error) {
            rmSync(temp, { force: true });

            if (dir !== undefined) {
                closeSync(dir);
            }

            throw error;
        }

        if (dir === undefined) {
            return;
        }

        try {
            fsyncSync(dir);
        } catch (error) {
            throw new VaultUncertain(`The secret vault's folder was not synced: ${String(error)}`);
        } finally {
            closeSync(dir);
        }
    }

    /** Windows relies on the data directory's inherited permissions, not chmod or directory descriptors. */
    #openDir(): number | undefined {
        mkdirSync(this.#dir, { recursive: true, mode: 0o700 });

        if (process.platform === "win32") {
            this.#requireDirectory();

            return undefined;
        }

        const fd = openSync(
            this.#dir,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );

        if ((fstatSync(fd).mode & 0o077) !== 0) {
            fchmodSync(fd, 0o700);
            this.#log(`secrets: made ${this.#dir} private (0700)`);
        }

        return fd;
    }
}

/**
 * Replaces every stored value in output with `[redacted]`, one stream at a time. A value can arrive split across
 * chunks, so each stream holds back its last `longest - 1` characters until more comes or it is flushed: no part of a
 * value is let out before the whole of it could be matched.
 */
export class Redactor {
    readonly #values: string[];
    readonly #hold: number;
    readonly #held = new Map<string, string>();

    constructor(values: readonly string[]) {
        // Longest first: a value that starts another must not leave the other's rest behind.
        this.#values = [...new Set(values)].sort((a, b) => b.length - a.length);
        this.#hold = Math.max(0, (this.#values[0]?.length ?? 0) - 1);
    }

    scrub(text: string): string {
        return this.#values.reduce((out, value) => out.split(value).join("[redacted]"), text);
    }

    /** What of `stream`'s output so far may be shown now. */
    push(stream: string, text: string): string {
        const whole = this.scrub((this.#held.get(stream) ?? "") + text);
        let cut = Math.max(0, whole.length - this.#hold);

        // Never between the halves of a surrogate pair.
        if (cut > 0 && cut < whole.length && /[\uDC00-\uDFFF]/.test(whole[cut]!)) {
            cut--;
        }

        this.#held.set(stream, whole.slice(cut));

        return whole.slice(0, cut);
    }

    /** The rest of `stream`, at its end. */
    flush(stream: string): string {
        const rest = this.#held.get(stream) ?? "";

        this.#held.delete(stream);

        return this.scrub(rest);
    }

    streams(): string[] {
        return [...this.#held.keys()];
    }
}
