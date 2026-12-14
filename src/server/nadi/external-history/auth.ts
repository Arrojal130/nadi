import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { HttpError } from "../../runtime/errors.ts";
import type { NadiHost } from "../../extension-runtime/host.ts";
import { invalidHandle, MAX_TOKEN } from "./bounds.ts";
import { botGrants } from "./connectors/registry.ts";
import type { HistorySettings, HistorySource } from "./types.ts";

const key = randomBytes(32);
const turnDenied = () =>
    new HttpError(
        403,
        "External history requires a private owner bot turn (not a guest, shared, ineligible fork, or non-bot chat).",
    );

function grantsDenied(settings: HistorySettings, bot: string, ids?: string[]) {
    const grants = botGrants(settings, bot);
    const byId = new Map(settings.sources.map((source) => [source.id, source]));

    if (grants.length === 0) {
        return new HttpError(
            403,
            "This bot has no current source grants. Add the source in Settings → External history, then grant it in Edit bot → Tools → External history sources.",
        );
    }

    const matched = grants.filter(
        ({ sourceId, pathDigest }) => byId.get(sourceId)?.pathDigest === pathDigest,
    );

    if (matched.length === 0) {
        return new HttpError(
            403,
            "This bot's current source grants need re-confirmation in Edit bot → Tools → External history sources after a source changed.",
        );
    }

    if (!matched.some(({ sourceId }) => byId.get(sourceId)?.enabled)) {
        return new HttpError(
            403,
            "This bot has no active current source grants because its granted sources are disabled in Settings → External history.",
        );
    }

    if (ids && ids.length > 0) {
        return new HttpError(
            403,
            "Requested source is not in this bot's current source grants. If external_history_search is available, use it with listSources: true alone to discover authorized IDs. Otherwise, check Edit bot → Tools → External history sources.",
        );
    }

    return new HttpError(
        403,
        "This bot has no current source grants. Check Edit bot → Tools → External history sources.",
    );
}

type Scope = {
    bot: string;
    settings: HistorySettings;
};

export type HistoryTurnAccess = Pick<NadiHost["externalHistory"], "botForTurn" | "settings">;

export async function authorize(host: HistoryTurnAccess, api: ToolExecutionApi): Promise<Scope> {
    const bot = await host.botForTurn(api.conversationId, api.taskId);

    if (!bot) {
        throw turnDenied();
    }

    return { bot, settings: host.settings() };
}

export function sourcesFor({ settings, bot }: Scope, ids?: string[]) {
    const grants = botGrants(settings, bot);
    const sources = settings.sources.filter(
        (source) =>
            source.enabled &&
            grants.some(
                ({ sourceId, pathDigest }) =>
                    sourceId === source.id && pathDigest === source.pathDigest,
            ),
    );

    if (ids?.some((id) => !sources.some((source) => source.id === id)) || sources.length === 0) {
        throw grantsDenied(settings, bot, ids);
    }

    return sources
        .filter(({ id }) => ids === undefined || ids.includes(id))
        .sort((a, b) => a.id.localeCompare(b.id));
}

export async function recheck(
    host: HistoryTurnAccess,
    api: ToolExecutionApi,
    bot: string,
    sources: HistorySource[],
) {
    const scope = await authorize(host, api);
    const current = sourcesFor(
        scope,
        sources.map(({ id }) => id),
    );

    if (
        scope.bot !== bot ||
        sources.some(
            (source) =>
                !current.some(
                    ({ id, revision }) => id === source.id && revision === source.revision,
                ),
        )
    ) {
        throw grantsDenied(scope.settings, bot);
    }
}

/** Encryption also hides filenames, filesystem offsets, and native session IDs from tool consumers. */
export function seal(value: string, scope: unknown) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);

    cipher.setAAD(Buffer.from(JSON.stringify(scope)));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);

    return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

export function unseal(token: string, scope: unknown) {
    if (token.length > MAX_TOKEN || !/^[A-Za-z0-9_-]+$/.test(token)) {
        throw invalidHandle();
    }

    const raw = Buffer.from(token, "base64url");

    try {
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));

        decipher.setAAD(Buffer.from(JSON.stringify(scope)));
        decipher.setAuthTag(raw.subarray(12, 28));

        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString(
            "utf8",
        );
    } catch {
        throw invalidHandle();
    }
}

export const sessionScope = (bot: string, source: HistorySource) => [
    "session",
    bot,
    source.id,
    source.pathDigest,
];
