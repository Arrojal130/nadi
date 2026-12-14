/**
 * Secrets: the owner pastes API keys into a masked Secret box the model never sees, and bots use them in bash by name,
 * with their values redacted from the output. Turned off, nothing can ask for, list or use a secret.
 */

import { randomBytes } from "node:crypto";
import { defineExtension, defineTool, wrapTool } from "@earendil-works/pi-durable";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv, ShellExecOptions } from "@earendil-works/pi-durable/env";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { ExtensionWeb, NadiHost, SecretsHost } from "../extension-runtime/host.ts";
import { toolSection } from "../extension-runtime/host.ts";
import { denyInTime, NOBODY_IN_TIME } from "../nadi/tools/approvals.ts";
import { scrubValue } from "../nadi/mcp/grants.ts";
import { COMPUTER_ENV_ID } from "../nadi/computer/computer.ts";
import { HttpError } from "../runtime/errors.ts";
import { hostRealpath } from "../runtime/paths.ts";
import {
    botKey,
    checkName,
    isBotEnvName,
    isBrowserLogin,
    MAX_NAMES,
    Redactor,
    valueProblem,
    VaultConflictError,
    VaultError,
    VaultInputError,
    VaultUncertain,
    type SecretEntry,
} from "../access/secrets.ts";
import { DotenvError, writeDotenv } from "../access/write-dotenv.ts";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";

const REFUSED = "Secrets are only available in the owner's private sessions.";
const ELSEWHERE =
    "This command would not run on the session's current Host or Computer, so it gets no secrets.";
const HOST_ONLY =
    "write_dotenv and set_env are Host-only: nothing is saved on the shared Computer. There, pass a secret's name in bash `secrets`, and set a non-secret variable in the command itself.";
const WORKSPACE =
    "This tool needs the bot's current Host workspace, not a different session folder.";
const GUIDE =
    "Never ask for a key, token or password in plain text: call request_secret, then pass its name in bash `secrets`.";

/** One line: a card's words hold no line breaks. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** What `request_secret` gives back, kept in its memo: never the value. */
type Memo = { result: string };

async function requireVault(secrets: SecretsHost, api: ToolExecutionApi) {
    if (!(await secrets.allowed(api.conversationId, api.taskId))) {
        throw new Error(REFUSED);
    }
}

/** The vault's entry for `name` now, or undefined when it can't be read. */
function entryOf(secrets: SecretsHost, name: string) {
    try {
        return secrets.vault.read()[name];
    } catch {
        return undefined;
    }
}

/** What the vault's entry says. Only an entry marked with this call proves it was stored here. */
function outcome(entry: SecretEntry | undefined, name: string, call: string, mine: string): string {
    if (entry?.kind === "env") {
        return `conflict: ${name} is already held by a workspace env variable.`;
    }

    if (entry?.call === call) {
        return entry.bots.includes(mine)
            ? `stored: ${name}. Use bash secrets: ["${name}"]`
            : `stored: ${name} (not for this bot)`;
    }

    if (entry !== undefined) {
        return entry.bots.includes(mine)
            ? `exists: ${name} is already stored; run list_secrets to check which secrets this bot can use.`
            : `not allowed: ${name}`;
    }

    return "uncertain: the value may have been stored; ask the owner, or run list_secrets.";
}

function requestTool(host: NadiHost, secrets: SecretsHost) {
    return defineTool({
        name: "request_secret",
        description:
            "Ask the owner to paste a key, token or password into a masked box. You never see the value, only whether it was stored.",
        parameters: obj(
            {
                name: str({
                    description: "Env var name, e.g. OPENAI_API_KEY",
                }),
                title: str({ minLength: 1, maxLength: 120, description: "What it is, in a line" }),
                guide: opt(
                    str({ maxLength: 400, description: "Where the owner finds it, in a line" }),
                ),
            },
            { open: true },
        ),
        // The card's id comes from the call: after a restart it asks again, unless the memo or the vault has the answer.
        replay: "safe",
        execute: async (args, api, context) => {
            await requireVault(secrets, api);
            const name = botSecretName(args.name);
            const kept = await api.memo<Memo>("pocket.secret", context);
            const bot = host.botOf(api.conversationId);
            const mine = botKey(bot);
            // Choices omit retired bots, including the bot behind a fresh chat.
            const bots = secrets.botChoices(api.conversationId);

            if (!bots.some((each) => each.id === mine)) {
                throw new Error("This bot is retired. Restore it before requesting a secret.");
            }

            if (kept !== undefined) {
                return { output: [{ type: "text" as const, text: kept.result }] };
            }

            const id = `${api.taskId}:${api.callId}`;
            const existing = secrets.vault.read()[name];
            let result: string;

            if (existing !== undefined) {
                result = outcome(existing, name, id, mine);
            } else {
                // A bot often runs with nobody watching: its box waits as long as its approvals do.
                const timer = bot === undefined ? undefined : denyInTime(host.approvals, id);
                let answer;

                try {
                    answer = await host.approvals.request(
                        {
                            id,
                            conversationId: api.conversationId,
                            taskId: api.taskId,
                            callId: api.callId,
                            tool: "request_secret",
                            ownerOnly: true,
                            subject: `Secret ${name}`,
                            reason: flat(args.title),
                            createdAt: Date.now(),
                            secret: {
                                name,
                                ...(args.guide === undefined || args.guide.trim() === ""
                                    ? {}
                                    : { guide: flat(args.guide) }),
                                // New on every display: a card shown before a restart can't store under this one.
                                nonce: randomBytes(16).toString("hex"),
                                bot: mine,
                                bots,
                            },
                        },
                        context,
                    );
                } finally {
                    clearTimeout(timer);
                }

                result = answer.allow
                    ? outcome(entryOf(secrets, name), name, id, mine)
                    : answer.by === NOBODY_IN_TIME
                      ? "skipped: nobody answered in time. Go on without it, and say so."
                      : "skipped: the owner did not store it. Do not ask again at once.";
            }

            const memo = await api.memo<Memo>("pocket.secret", { result }, context);

            return { output: [{ type: "text" as const, text: memo.result }] };
        },
    });
}

function listTool(host: NadiHost, secrets: SecretsHost) {
    return defineTool({
        name: "list_secrets",
        description: "List the secrets this bot may use in bash `secrets`.",
        parameters: obj({}, { open: true }),
        execute: async (_args, api) => {
            await requireVault(secrets, api);
            const names = secrets.vault.list(botKey(host.botOf(api.conversationId)));
            const text =
                names.length === 0
                    ? "No secrets for this bot. Ask the owner with request_secret."
                    : names
                          .map((each) => `${each.name}${each.note ? ` — ${each.note}` : ""}`)
                          .join("\n");

            return { output: [{ type: "text" as const, text }] };
        },
    });
}

function namesOf(requested: unknown, label: string): string[] {
    if (!Array.isArray(requested) || requested.length === 0 || requested.length > MAX_NAMES) {
        throw new Error(`${label} is a list of 1 to ${MAX_NAMES} names.`);
    }

    return requested.map(botSecretName);
}

/** A name a bot may ask for or use: remembered browser sign-ins are the Browser panel's alone. */
function botSecretName(raw: unknown): string {
    const name = checkName(raw);

    if (isBrowserLogin(name)) {
        throw new Error(`not allowed: ${name}`);
    }

    return name;
}

/** Resolve all names against one checked vault snapshot, never treating an env entry as a secret. */
function resolve(secrets: SecretsHost, mine: string, names: string[]): Record<string, string> {
    const entries = secrets.vault.read();
    const named: Record<string, string> = {};

    for (const name of names) {
        const entry = entries[name];

        if (entry?.kind !== "secret") {
            throw new Error(`${name} is not stored; call request_secret`);
        }

        if (!entry.bots.includes(mine) || isBrowserLogin(name)) {
            throw new Error(`not allowed: ${name}`);
        }

        named[name] = entry.value;
    }

    return named;
}

/** Call only after checking owner-turn authority. Match both live placement and the captured execution env. */
function workspaceOf(
    host: NadiHost,
    secrets: SecretsHost,
    api: ToolExecutionApi,
): string | undefined {
    if (!(api.env instanceof NodeExecutionEnv) || !host.onHost(api.conversationId)) {
        return undefined;
    }

    const workspace = secrets.workspaceOf(api.conversationId);

    try {
        if (workspace !== undefined && hostRealpath(api.env.cwd) === workspace) {
            return workspace;
        }
    } catch {
        // A missing execution folder never authorizes a fallback.
    }

    return undefined;
}

function requireWorkspace(host: NadiHost, secrets: SecretsHost, api: ToolExecutionApi) {
    if (!host.onHost(api.conversationId)) {
        throw new Error(HOST_ONLY);
    }

    const workspace = workspaceOf(host, secrets, api);

    if (workspace === undefined) {
        throw new Error(WORKSPACE);
    }

    return workspace;
}

function writeDotenvTool(host: NadiHost, secrets: SecretsHost) {
    return defineTool({
        name: "write_dotenv",
        description:
            "Write named, allowed vault secrets into the bot's Host workspace .env without seeing their values. The file is plaintext and readable by workspace processes and tools. Do not source it as shell code or commit it to Git.",
        parameters: obj({
            path: opt(
                str({ description: "Workspace-root .env or .env.<suffix>. Defaults to .env." }),
            ),
            names: arr(str(), { maxItems: MAX_NAMES }),
        }),
        replay: "unsafe",
        execute: async (args, api, context) => {
            const names = namesOf(args.names, "names");

            if (new Set(names).size !== names.length) {
                throw new Error("Name each secret once.");
            }

            await requireVault(secrets, api);
            context.abortSignal?.throwIfAborted();
            const workspace = requireWorkspace(host, secrets, api);
            const values = resolve(secrets, botKey(host.botOf(api.conversationId)), names);
            let written;

            try {
                written = writeDotenv(workspace, args.path, values);
            } catch (error) {
                if (error instanceof DotenvError) {
                    throw error;
                }

                throw new Error(
                    "Could not update the dotenv file safely. Check the workspace and file.",
                );
            }

            const { path, git } = written;
            const summary = JSON.stringify({ wrote: names, path, git });
            const warning = git === "unignored" ? `\nWarning: ${path} is not ignored by Git` : "";

            return { output: [{ type: "text" as const, text: summary + warning }] };
        },
    });
}

function setEnvTool(host: NadiHost, secrets: SecretsHost) {
    return defineTool({
        name: "set_env",
        description:
            "Set a non-secret env variable for bash in this Host workspace. The owner must allow the name. Values can appear in chat and command output; never put API keys, passwords or tokens here.",
        parameters: obj({ name: str(), value: str(), note: opt(str({ maxLength: 400 })) }),
        replay: "unsafe",
        execute: async (args, api, context) => {
            await requireVault(secrets, api);
            context.abortSignal?.throwIfAborted();
            const workspace = requireWorkspace(host, secrets, api);
            const name = checkName(args.name);

            if (!isBotEnvName(name) || !secrets.botEnvNames().includes(name)) {
                throw new Error("This name is not allowed for workspace env variables.");
            }

            try {
                secrets.vault.setEnv(name, {
                    workspace,
                    value: args.value,
                    by: "tool",
                    note: args.note,
                });
            } catch (error) {
                if (error instanceof VaultUncertain) {
                    throw new Error(
                        "uncertain: the workspace env was set, but the vault directory could not be synced.",
                    );
                }

                if (error instanceof VaultError) {
                    throw error;
                }

                throw new Error("Could not save the workspace env variable.");
            }

            return { output: [{ type: "text" as const, text: `Set ${name} for workspace bash.` }] };
        },
    });
}

/**
 * The call's environment, with the secrets added to every command and its output redacted before `api.output` sees
 * it. No spill file (it would hold the raw output) and no output window (it would cut where redaction can't see), so
 * the base tool streams the whole output through here. Each stream's held-back tail is flushed before `exec` returns,
 * that is before the tool reads its retained output.
 */
function credentialedEnv(env: ExecutionEnv, named: Record<string, string>, redactor: Redactor) {
    const exec: ExecutionEnv["exec"] = async (command, options, context) => {
        const { spill: _spill, window: _window, onOutput, ...rest } = options ?? {};

        const forward = (text: string, info: Parameters<NonNullable<typeof onOutput>>[2]) => {
            if (text !== "") {
                onOutput?.(text, context, { stream: info.stream });
            }
        };

        const withSecrets: ShellExecOptions = {
            ...rest,
            env: { ...rest.env, ...named },
            onOutput: (text, _context, info) => forward(redactor.push(info.stream, text), info),
        };

        try {
            return await env.exec(command, withSecrets, context);
        } finally {
            for (const stream of redactor.streams()) {
                forward(redactor.flush(stream), { stream: stream as "stdout" | "stderr" });
            }
        }
    };

    return withExec(env, exec);
}

function withExec(env: ExecutionEnv, exec: ExecutionEnv["exec"]) {
    return new Proxy(env, {
        get: (target, key) => {
            if (key === "exec") {
                return exec;
            }

            const value = Reflect.get(target, key, target) as unknown;

            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

/** An empty list or a list of blank placeholders asks for no secrets. */
function blankSecretSelection(value: unknown): boolean {
    return (
        Array.isArray(value) &&
        value.every((each) => typeof each === "string" && each.trim() === "")
    );
}

function workspaceEnv(host: NadiHost, secrets: SecretsHost, api: ToolExecutionApi) {
    const allowed = secrets.botEnvNames();

    if (allowed.length === 0) {
        return {};
    }

    const workspace = workspaceOf(host, secrets, api);

    if (workspace === undefined) {
        return {};
    }

    try {
        return Object.fromEntries(
            Object.entries(secrets.vault.listEnv(workspace)).filter(
                ([name]) => isBotEnvName(name) && allowed.includes(name),
            ),
        );
    } catch {
        // A broken vault supplies nothing to ordinary bash; explicit secret use still refuses.
        return {};
    }
}

function plainBashEnv(env: ExecutionEnv, named: Record<string, string>) {
    return withExec(env, (command, options, context) =>
        env.exec(command, { ...options, env: { ...options?.env, ...named } }, context),
    );
}

/**
 * Where the call's captured env runs, when the session's live placement agrees. Any other env, such as an eval's
 * container or an extension's remote machine, is no place for a secret.
 */
function placeOf(host: NadiHost, { env, conversationId }: ToolExecutionApi) {
    if (host.onHost(conversationId)) {
        return env instanceof NodeExecutionEnv ? "host" : undefined;
    }

    return env instanceof RemoteExecutionEnv && env.id === COMPUTER_ENV_ID ? "computer" : undefined;
}

async function bashEnv(
    host: NadiHost,
    secrets: SecretsHost,
    api: ToolExecutionApi,
    requested: unknown,
) {
    const explicit = requested !== undefined && !blankSecretSelection(requested);
    const env = api.env;
    const place = placeOf(host, api);

    // Workspace env is Host-only: on the Computer a command gets only the secrets it names.
    if (!explicit && (place !== "host" || secrets.botEnvNames().length === 0)) {
        return undefined;
    }

    if (env === undefined || place === undefined) {
        throw new Error(ELSEWHERE);
    }

    if (!(await secrets.allowed(api.conversationId, api.taskId))) {
        if (explicit) {
            throw new Error(REFUSED);
        }

        return undefined;
    }

    // The session may have moved during the check.
    if (placeOf(host, api) !== place) {
        if (explicit) {
            throw new Error(ELSEWHERE);
        }

        return undefined;
    }

    const vars = place === "host" ? workspaceEnv(host, secrets, api) : {};

    if (!explicit) {
        return Object.keys(vars).length === 0 ? undefined : { env: plainBashEnv(env, vars) };
    }

    const named = resolve(
        secrets,
        botKey(host.botOf(api.conversationId)),
        namesOf(requested, "secrets"),
    );
    const values = Object.values(named);
    const redactor = new Redactor(values);

    return { env: credentialedEnv(env, { ...vars, ...named }, redactor), redactor, values };
}

/** Inject opted-in workspace env; only explicitly selected secrets need the no-spill redacting path. */
function wrapBash(host: NadiHost, secrets: SecretsHost) {
    return wrapTool({ name: "bash" } as ToolRegistration, (tool) => {
        const parameters = tool.parameters as { properties?: Record<string, unknown> };

        return {
            ...tool,
            description: `${tool.description} \`secrets\`: stored secrets to set as env vars; their values show as [redacted].`,
            parameters: {
                ...parameters,
                properties: {
                    ...parameters.properties,
                    secrets: arr(str(), {
                        maxItems: MAX_NAMES,
                    }),
                },
            } as typeof tool.parameters,
            execute: async (args, api, context) => {
                const requested = (args as { secrets?: unknown } | undefined)?.secrets;

                const scoped = await bashEnv(host, secrets, api, requested);

                if (scoped === undefined) {
                    return tool.execute(args, api, context);
                }

                const { env, redactor, values } = scoped;

                if (redactor === undefined) {
                    return tool.execute(args, { ...api, env }, context);
                }

                try {
                    const returned = await tool.execute(args, { ...api, env }, context);

                    return scrubValue(returned, values);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);

                    if (values.some((value) => message.includes(value))) {
                        throw new Error(redactor.scrub(message));
                    }

                    throw error;
                }
            },
        };
    });
}

function serverEnvNames(): string[] {
    return Object.entries(process.env)
        .filter(([key, value]) => value !== undefined && /_(?:KEY|TOKEN|SECRET)$/.test(key))
        .map(([key]) => key)
        .sort();
}

function requireOwner(secrets: SecretsHost, web: ExtensionWeb, userId: string): void {
    if (!secrets.isOwner(userId)) {
        throw web.error(403, "Only the owner can manage secrets.");
    }
}

function parseEntryName(raw: string | undefined, web: ExtensionWeb): string {
    try {
        return checkName(raw);
    } catch (error) {
        throw web.error(400, (error as Error).message);
    }
}

function validateOwnerBots(secrets: SecretsHost, web: ExtensionWeb, selection: unknown): string[] {
    const bots = Array.isArray(selection) ? [...new Set(selection)] : [];

    if (bots.length === 0) {
        throw web.error(400, "Tick at least one bot that may use it.");
    }

    const known = new Set(secrets.botChoices().map((each) => each.id));

    if (!bots.every((bot) => typeof bot === "string" && known.has(bot))) {
        throw web.error(
            400,
            "One of the selected bots was retired or removed; untick it and try again.",
        );
    }

    return bots as string[];
}

function saveEntryFromRoute(
    secrets: SecretsHost,
    web: ExtensionWeb,
    rawName: string | undefined,
    body: Record<string, unknown>,
    createOnly: boolean,
) {
    const name = parseEntryName(rawName, web);
    const bots = validateOwnerBots(secrets, web, body.bots);

    if (body.value !== undefined && typeof body.value !== "string") {
        throw web.error(400, valueProblem(body.value) ?? "Invalid secret value.");
    }

    if (body.note !== undefined && typeof body.note !== "string") {
        throw web.error(400, "Note must be text.");
    }

    try {
        secrets.vault.saveSecret(
            name,
            {
                ...(body.value === undefined ? {} : { value: body.value }),
                bots,
                ...(body.note === undefined ? {} : { note: body.note }),
            },
            createOnly,
        );
    } catch (error) {
        if (error instanceof VaultConflictError) {
            throw web.error(409, error.message);
        }

        if (error instanceof VaultInputError) {
            throw web.error(400, error.message);
        }

        if (error instanceof VaultUncertain) {
            throw web.error(500, "It may have been stored; reload Secrets before saving again.");
        }

        if (error instanceof VaultError) {
            throw web.error(500, error.message);
        }

        throw web.error(500, "The secret could not be stored. Nothing was saved.");
    }

    return { ok: true, name };
}

function deleteEntryFromRoute(
    secrets: SecretsHost,
    web: ExtensionWeb,
    rawName: string | undefined,
) {
    const name = parseEntryName(rawName, web);

    try {
        return { ok: true, deleted: secrets.vault.deleteEntry(name) };
    } catch (error) {
        if (error instanceof VaultInputError) {
            throw web.error(400, error.message);
        }

        if (error instanceof VaultUncertain) {
            throw web.error(500, "It may have been deleted; reload Secrets to check.");
        }

        if (error instanceof VaultError) {
            throw web.error(500, error.message);
        }

        throw web.error(500, "Could not delete the vault entry.");
    }
}

function parseBotEnvName(web: ExtensionWeb, raw: unknown): string {
    let name: string;

    try {
        name = checkName(raw);
    } catch (error) {
        throw web.error(400, (error as Error).message);
    }

    if (!isBotEnvName(name)) {
        throw web.error(400, `${name} is on the security denylist and cannot be injected by bots.`);
    }

    return name;
}

function updateBotEnvNamesFromRoute(
    secrets: SecretsHost,
    web: ExtensionWeb,
    { botEnvNames, add, remove }: Record<string, unknown>,
) {
    let names: string[];

    if (add !== undefined || remove !== undefined) {
        if (botEnvNames !== undefined || (add !== undefined && remove !== undefined)) {
            throw web.error(400, "Send either botEnvNames, add, or remove.");
        }

        const name = parseBotEnvName(web, add !== undefined ? add : remove);
        // Read and persist in the same synchronous route call, not from the browser's snapshot.
        const live = secrets.botEnvNames();

        names =
            add !== undefined
                ? [...new Set([...live, name])]
                : live.filter((each) => each !== name);
    } else {
        if (!Array.isArray(botEnvNames)) {
            throw web.error(400, "botEnvNames must be a list of env variable names.");
        }

        names = botEnvNames.map((name) => parseBotEnvName(web, name));
    }

    try {
        return { ok: true, botEnvNames: secrets.setBotEnvNames(names) };
    } catch (error) {
        if (error instanceof HttpError) {
            throw web.error(error.status, error.message);
        }

        throw web.error(400, "Could not save allowed workspace env names.");
    }
}

function registerSecretRoutes(secrets: SecretsHost, web: ExtensionWeb): void {
    const ownerOnly = { access: "owner" } as const;

    web.route(
        "GET",
        "list",
        (request) => {
            requireOwner(secrets, web, request.user.id);

            try {
                return {
                    secrets: secrets.vault.summaries(),
                    bots: secrets.allBots(),
                    botEnvNames: [...secrets.botEnvNames()],
                    serverEnvNames: serverEnvNames(),
                };
            } catch (error) {
                if (error instanceof VaultError) {
                    throw web.error(500, error.message);
                }

                throw web.error(500, "Could not read the secret vault.");
            }
        },
        ownerOnly,
    );

    for (const method of ["POST", "PUT"] as const) {
        web.route(
            method,
            "entry/:name",
            (request) => {
                requireOwner(secrets, web, request.user.id);

                return saveEntryFromRoute(
                    secrets,
                    web,
                    request.params.name,
                    request.body ?? {},
                    method === "POST",
                );
            },
            ownerOnly,
        );
    }

    web.route(
        "DELETE",
        "entry/:name",
        (request) => {
            requireOwner(secrets, web, request.user.id);

            return deleteEntryFromRoute(secrets, web, request.params.name);
        },
        ownerOnly,
    );
    web.route(
        "PUT",
        "env-names",
        (request) => {
            requireOwner(secrets, web, request.user.id);

            return updateBotEnvNamesFromRoute(secrets, web, request.body ?? {});
        },
        ownerOnly,
    );
    web.client("secrets.js", ownerOnly);
}

export default function createSecrets(host: NadiHost, web?: ExtensionWeb) {
    const secrets = host.secrets;

    // A server started before the vault existed: nothing until it restarts.
    if (secrets === undefined) {
        return undefined;
    }

    if (web !== undefined) {
        registerSecretRoutes(secrets, web);
    }

    const annotations = { readOnlyHint: true };

    return defineExtension({
        name: "noid-secrets",
        tools: [
            Object.assign(requestTool(host, secrets), { annotations }),
            Object.assign(listTool(host, secrets), { annotations }),
            writeDotenvTool(host, secrets),
            setEnvTool(host, secrets),
        ],
        wraps: [wrapBash(host, secrets)],
        sections: [toolSection("secrets", "request_secret", () => GUIDE)],
    });
}
