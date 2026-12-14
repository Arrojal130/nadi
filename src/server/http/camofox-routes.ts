import { HttpError } from "../runtime/errors.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

export async function camofoxRoutes({ app, request, response, user }: ApiRequest, parts: string[]) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can do that.");
    }

    switch (`${request.method} ${parts.join("/")}`) {
        case "GET camofox":
            return json(response, 200, await app.camofoxStatus());

        case "POST camofox/install": {
            const status = await app.startCamofoxInstall();

            return json(response, status.state === "installing" ? 202 : 200, status);
        }

        case "POST camofox/cancel":
            app.camofox.cancel();

            return json(response, 200, await app.camofoxStatus());
        case "DELETE camofox":
            return json(response, 200, await app.removeCamofoxRuntime(user));
        case "GET camofox/settings":
            return json(response, 200, app.camofox.settings());

        case "PUT camofox/settings": {
            const { disableDefaultAddons, isolateBots } = await readJson<{
                disableDefaultAddons?: unknown;
                isolateBots?: unknown;
            }>(request, 64 * 1024);

            if (typeof disableDefaultAddons !== "boolean") {
                throw new HttpError(400, "disableDefaultAddons must be true or false.");
            }

            if (
                !Array.isArray(isolateBots) ||
                isolateBots.some((id) => typeof id !== "string" || id.length === 0)
            ) {
                throw new HttpError(400, "isolateBots must be an array of nonempty bot IDs.");
            }

            return json(
                response,
                200,
                await app.setCamofoxSettings({
                    disableDefaultAddons,
                    isolateBots: [...new Set(isolateBots)],
                }),
            );
        }

        default:
            throw new HttpError(404, "Unknown Camofox route.");
    }
}
