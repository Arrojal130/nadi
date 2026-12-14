import type { Schedule } from "../storage/docs.ts";
import { dueNow } from "./schedule-timing.ts";

/** An owner edit can move a time even while its task is awake. */
export function stillDue(item: Schedule, observed: Schedule, now: number): boolean {
    return (
        (item.timing ?? 0) === (observed.timing ?? 0) &&
        item.next === observed.next &&
        dueNow(item, now)
    );
}

/** The prepared message includes the prompt and possibly context from this gate. */
export function samePrompt(item: Schedule, observed: Schedule): boolean {
    return (
        item.content === observed.content &&
        item.text === observed.text &&
        item.gate === observed.gate &&
        item.gateRevision === observed.gateRevision
    );
}
