import { HttpError } from "../runtime/errors.ts";
import { detectHistory } from "../nadi/external-history/detect.ts";
import { probeSource } from "../nadi/external-history/engine.ts";
import {
    botGrants,
    deleteSource,
    grantSources,
    grantSourcesVerified,
    putSource,
} from "../nadi/external-history/connectors/registry.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const notFound = () => new HttpError(404, "Unknown API route");

function requireOwner({ app, user }: ApiRequest) {
    if (
        user.role !== "owner" ||
        user.sessions !== undefined ||
        !app.config.users.some(({ role, id }) => role === "owner" && id === user.id)
    ) {
        throw new HttpError(403, "Only the owner can manage external history.");
    }
}

async function testSource(route: ApiRequest, id: string) {
    const { app, response } = route;
    const source = app.config.externalHistory.sources.find((source) => source.id === id);

    if (!source) {
        throw notFound();
    }

    const controller = new AbortController();
    const abort = () => controller.abort();

    response.once("close", abort);

    try {
        const result = await probeSource(source, app.dataDir, controller.signal);

        requireOwner(route);

        if (
            !app.config.externalHistory.sources.some(
                ({ id, revision }) => id === source.id && revision === source.revision,
            )
        ) {
            throw new HttpError(409, "External history source changed during the test.");
        }

        return json(response, 200, result);
    } finally {
        response.removeListener("close", abort);
    }
}

async function sourceRoutes(route: ApiRequest, [id, action, extra]: string[]) {
    const { app, request, response } = route;

    if (id === undefined && request.method === "GET") {
        return json(response, 200, {
            sources: app.config.externalHistory.sources,
            extensionEnabled: app.loader.enabled("nadi-external-history.ts"),
        });
    }

    if (id === undefined && request.method === "POST") {
        const input = await readJson<Record<string, unknown>>(request);

        requireOwner(route);

        return json(response, 201, {
            source: putSource(app.config, app.dataDir, input, { createOnly: true }),
        });
    }

    if (id === undefined || extra !== undefined) {
        throw notFound();
    }

    if (action === "test" && request.method === "POST") {
        return testSource(route, id);
    }

    if (action !== undefined) {
        throw notFound();
    }

    if (request.method === "PUT") {
        const input = await readJson<Record<string, unknown>>(request);

        requireOwner(route);

        return json(response, 200, {
            source: putSource(app.config, app.dataDir, { ...input, id }),
        });
    }

    if (request.method === "DELETE") {
        deleteSource(app.config, id);

        return json(response, 200, { ok: true });
    }

    throw notFound();
}

async function grantRoutes(route: ApiRequest, id: string) {
    const { app, request, response } = route;

    if (!app.bots.list({ archived: true }).some(({ bot }) => bot.id === id)) {
        throw notFound();
    }

    if (request.method === "GET") {
        return json(response, 200, { grants: botGrants(app.config.externalHistory, id) });
    }

    if (request.method === "PUT") {
        const body = await readJson<{ sourceIds?: unknown; grants?: unknown }>(request);

        requireOwner(route);

        const grants =
            body?.grants !== undefined
                ? grantSourcesVerified(app.config, id, body.grants)
                : grantSources(app.config, id, body?.sourceIds);

        return json(response, 200, { grants });
    }

    throw notFound();
}

export async function externalHistoryRoutes(
    route: ApiRequest,
    [prefix, resource, id, action, ...extra]: string[],
) {
    if (prefix !== "external-history") {
        throw notFound();
    }

    requireOwner(route);

    if (resource === "detect" && id === undefined && route.request.method === "GET") {
        return json(route.response, 200, {
            candidates: detectHistory(route.app),
            extensionEnabled: route.app.loader.enabled("nadi-external-history.ts"),
        });
    }

    if (resource === "sources") {
        return sourceRoutes(
            route,
            [id, action, ...extra].filter((part): part is string => part !== undefined),
        );
    }

    if (resource === "bots" && id !== undefined && action === "grants" && extra.length === 0) {
        return grantRoutes(route, id);
    }

    throw notFound();
}
