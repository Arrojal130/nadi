import type { NadiApp } from "../app.ts";
import type { User } from "../runtime/config.ts";
import { HttpError } from "../runtime/errors.ts";
import type { BindEdit } from "../nadi/computer/computer-binds.ts";
import { PACKAGE_REQUEST_BYTES } from "../nadi/computer/computer-packages.ts";
import { requireOwner } from "../nadi/bots/owner.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

export async function computerRoutes(
    app: NadiApp,
    user: User,
    request: ApiRequest["request"],
    response: ApiRequest["response"],
    action: string | undefined,
): Promise<void> {
    requireOwner(user, "Only the owner can manage the computer.");

    if (request.method === "GET") {
        if (action === undefined) {
            return json(response, 200, await app.computer.status());
        }

        if (action === "installed-tools") {
            return json(response, 200, await app.computer.installedTools());
        }
    }

    if (request.method === "PUT" && action === "binds") {
        return json(response, 200, await app.computer.saveBinds(await readJson<BindEdit>(request)));
    }

    if (request.method === "PUT" && action === "packages") {
        const edit = await readJson<Record<string, unknown>>(request, PACKAGE_REQUEST_BYTES);

        return json(response, 200, app.computer.savePackages(edit));
    }

    if (request.method === "POST" && action === "rebuild") {
        const { revision } = await readJson<{ revision?: unknown }>(request, 256);

        return json(response, 202, app.computer.requestRebuild(revision));
    }

    if (request.method === "POST" && (action === "restart" || action === "recreate")) {
        return json(response, 202, app.computer.requestMaintenance(action));
    }

    if (request.method === "DELETE" && action === "waiting") {
        app.computer.cancelMaintenance();

        return json(response, 200, { ok: true });
    }

    throw new HttpError(404, "Unknown computer route");
}

export async function desktopRoutes(
    app: NadiApp,
    user: User,
    request: ApiRequest["request"],
    response: ApiRequest["response"],
    action: string | undefined,
): Promise<void> {
    requireOwner(user, "Only the owner can see or use the desktop.");

    if (request.method === "GET" && action === undefined) {
        return json(
            response,
            200,
            await app.computer.use("the desktop", () => app.desktop.view(user)),
        );
    }

    if (request.method !== "POST") {
        throw new HttpError(404, "Unknown desktop route");
    }

    const body = await readJson<Record<string, unknown>>(request);

    return app.computer.use("the desktop", async () => {
        if (action === "teach") {
            await app.desktop.teach(user, body);

            return json(response, 200, { ok: true });
        }

        if (action === "learned") {
            return json(response, 200, await app.desktop.learned(user, body.save === true));
        }

        if (action === "input") {
            return json(response, 200, { ok: true, ...(await app.desktop.act(user, body)) });
        }

        throw new HttpError(404, "Unknown desktop route");
    });
}
