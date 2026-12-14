import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import {
    checkedSpeed,
    supportsFast,
    type RequestSpeed,
} from "../models/providers/request-speed.ts";
import {
    checkDelegationPair,
    parseProfileModel,
    sameDelegationSelector,
    type DelegationSelector,
} from "../nadi/bots/profile-model.ts";
import { HttpError } from "../runtime/errors.ts";
import type { Schedule } from "../storage/docs.ts";
import { runChatOf } from "./routine-delivery.ts";

export type RoutineModel = Required<DelegationSelector> & { speed: RequestSpeed };

export function parseRoutineModel(value: unknown): RoutineModel | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(400, "Expected a model choice or null to reset it.");
    }

    const body = value as Record<string, unknown>;
    const { model, thinkingLevel } = parseProfileModel(body);
    const speed = checkedSpeed(body.speed);

    if (model === undefined || thinkingLevel === undefined || speed === undefined) {
        throw new HttpError(400, "Choose an exact routine model, thinking level and speed.");
    }

    return { model: `${model.provider}/${model.modelId}`, thinking: thinkingLevel, speed };
}

export function validateRoutineModel(
    app: NadiApp,
    choice: RoutineModel | undefined,
    fresh: boolean,
) {
    if (!choice) {
        return;
    }

    if (!fresh) {
        throw new HttpError(409, "A routine model choice requires a new chat for each run.");
    }

    const { model } = parseProfileModel(choice);

    checkRoutineSpeed(checkDelegationPair(app, model!, choice.thinking), choice.speed);
}

export function checkRoutineSpeed(model: Parameters<typeof supportsFast>[0], speed: RequestSpeed) {
    if (speed === "fast" && !supportsFast(model)) {
        throw new HttpError(400, "Fast is not available for the chosen routine model.");
    }

    return speed;
}

/** Absence keeps the original per-run pin, not a possibly unrelated current bot preference. */
export function routineSelector(schedule: Schedule): Required<DelegationSelector> | undefined {
    const choice = schedule.modelChoice;

    return choice === undefined
        ? schedule.perRun?.selector
        : { model: choice.model, thinking: choice.thinking };
}

export type RoutineModelSnapshot = Pick<Schedule, "perRun" | "modelChoice">;

/** Both a due reservation and manual admission must still match the original pin and override. */
export function sameRoutineModel(a: RoutineModelSnapshot, b: RoutineModelSnapshot) {
    return (
        sameDelegationSelector(a.perRun?.selector, b.perRun?.selector) &&
        sameDelegationSelector(a.modelChoice, b.modelChoice) &&
        a.modelChoice?.speed === b.modelChoice?.speed
    );
}

export async function retainedRoutineModel(app: NadiApp, home: ConversationId, item: Schedule) {
    if (!item.perRun && !item.script) {
        const { model } = (await app.agentState(runChatOf(app, home, item))) ?? {};

        return model ? `${model.provider}/${model.modelId}` : "No model";
    }
}

/** Model-only, or an explicit atomic switch to fresh delivery for a legacy routine. */
export async function saveRoutineModel(
    app: NadiApp,
    home: ConversationId,
    id: string,
    body: Record<string, unknown>,
) {
    const fresh = body.perRun === true;
    const choice = parseRoutineModel(body.modelChoice);

    if (Object.keys(body).length !== (fresh ? 2 : 1) || (fresh && !choice)) {
        throw new HttpError(400, "Send only the model choice and optional fresh chat switch.");
    }

    return app.schedules.configureRun(home, id, { fresh, modelChoice: choice ?? null });
}
