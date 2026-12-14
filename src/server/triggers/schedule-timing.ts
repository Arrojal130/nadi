/**
 * The owner's hold on a repeating schedule's times: Pause, skipping one time (or running it early instead), and moving
 * when it goes out. One rule decides whether a due time sends: `dueNow`. The schedule task checks it when it wakes and
 * again in the commit that admits or delivers, so an edit that lands while a time is being sent wins.
 */
import { defineSignal, type SignalKey } from "@earendil-works/pi-durable";
import { num, obj } from "@earendil-works/pi-schema";
import type { Schedule } from "../storage/docs.ts";
import { nextRepeat } from "../runtime/when.ts";

/** Wakes a schedule's sleeping task when the owner moved its time: value is the new timing revision. */
export const ScheduleTiming = defineSignal({
    name: "pocket.schedule.timing",
    version: 1,
    schema: obj({ revision: num() }),
});

/** How many upcoming times the owner may skip or run early, counted from the next one. */
export const SKIP_AHEAD = 20;

/** The key a schedule's task sleeps on: new for each sleep, so a key that expired at an earlier wake is never reused. */
export function timingKey(
    item: Pick<Schedule, "timing" | "next">,
): SignalKey<{ revision: number }> {
    return ScheduleTiming.key(`${String(item.timing ?? 0)}:${String(item.next)}`);
}

/**
 * How far a skipped time may be from the due one and still be it. Interval repeats drift by how long each run took to
 * settle, so a time picked from the list matches within half an interval; clock and cron times match exactly.
 */
function tolerance(item: Schedule): number {
    return item.every !== undefined && "minutes" in item.every ? item.every.minutes * 30_000 : 0;
}

/** The stored owner skip that stands for time `at`, if any: the one rule the scheduler, the page and Undo share. */
export function skippedAs(item: Schedule, at: number): number | undefined {
    const near = tolerance(item);

    return item.ownerSkips?.find((each) => Math.abs(each - at) <= near);
}

/** The owner skip that stands for the schedule's current due time, if any. */
export function skipOfDue(item: Schedule): number | undefined {
    return skippedAs(item, item.next);
}

/** Whether the schedule's current time should send now: due, not paused, and not skipped by the owner. */
export function dueNow(item: Schedule, now: number): boolean {
    return (
        !item.program?.trigger &&
        item.next <= now &&
        item.paused === undefined &&
        skipOfDue(item) === undefined
    );
}

/** The next `count` times of a schedule, from its next one; one for a schedule that does not repeat. */
export function upcomingTimes(item: Schedule, count: number): number[] {
    if (item.program?.trigger) {
        return [];
    }

    if (item.every === undefined) {
        return [item.next];
    }

    const times = [item.next];

    while (times.length < count) {
        times.push(nextRepeat(item.every, times.at(-1)!, item.zone));
    }

    return times;
}

/** Drop skips of times already behind the due one; `keep` true keeps the one that stands for it. */
export function pruneSkips(item: Schedule, keepDue: boolean): void {
    if (item.ownerSkips === undefined) {
        return;
    }

    const near = tolerance(item);
    const kept = item.ownerSkips.filter((at) =>
        keepDue ? at >= item.next - near : at > item.next + near,
    );

    if (kept.length === 0) {
        delete item.ownerSkips;
    } else {
        item.ownerSkips = kept;
    }
}

/**
 * Let a paused or skipped due time pass without sending: no gate, model or counters. A gate decision taken for this
 * time and not yet admitted belonged to it and goes too. Returns false when the time was not one to let pass.
 */
export function passOwnerHeld(item: Schedule, now: number): boolean {
    if (item.program?.trigger || item.next > now || dueNow(item, now)) {
        return false;
    }

    // Only repeats are paused or skipped; one that became a one-time just goes out.
    if (item.every === undefined) {
        delete item.paused;
        delete item.ownerSkips;

        return true;
    }

    passDueTime(item, now);

    return true;
}

/**
 * Let a repeat's due time go by unsent: its gate decision for that time goes too, and so do skips behind it. Counters
 * (`runs`, `gateTicks`) stay, so no request id moves.
 */
export function passDueTime(item: Schedule, now: number): void {
    if (item.every === undefined) {
        return;
    }

    forgetUndecidedTime(item);
    pruneSkips(item, false);
    item.next = nextRepeat(item.every, now, item.zone);
    pruneSkips(item, true);
}

/**
 * A run of a routine with `times` went out: one fewer left. The last keeps its chat and request, to see how it ends,
 * and is looked at again `checkMs` from now.
 */
export function countRun(
    item: Schedule,
    chat: number,
    requestId: string,
    now: number,
    checkMs: number,
): void {
    if (item.times === undefined || item.times === 0) {
        return;
    }

    item.times -= 1;

    if (item.times === 0) {
        item.finalRun = { chat, requestId };
        item.next = now + checkMs;
    }
}

/** Whether a routine with `times` has none left: it runs no more, whatever its time says. */
export const runsUsed = (item: Schedule): boolean =>
    item.finished !== undefined || item.times === 0;

/** A gate decision taken for the current time and not yet admitted belonged to that time: it goes with it. */
export function forgetUndecidedTime(item: Schedule): void {
    const decision = item.gateDecision;

    if (decision?.phase === "decided" && decision.key === String(item.gateTicks ?? 0)) {
        delete item.gateDecision;
    }
}

/** A finalizer's next time: the following one while the current is due; an owner edit that moved it ahead stays. */
export function advanceDue(item: Schedule, now: number): void {
    // Its last run is out: its time is now when that run is looked at, not its next repeat.
    if (item.every !== undefined && item.next <= now && !runsUsed(item)) {
        item.next = nextRepeat(item.every, now, item.zone);
    }
}

/** Whether `at` is one of a repeat's next times the owner may skip or run early. */
export function isUpcoming(item: Schedule, at: number): boolean {
    return item.every !== undefined && upcomingTimes(item, SKIP_AHEAD).includes(at);
}

/** Mark one upcoming time to pass without sending. */
export function addOwnerSkip(item: Schedule, at: number): void {
    const skips = new Set(item.ownerSkips ?? []);

    skips.add(at);
    item.ownerSkips = [...skips].sort((a, b) => a - b).slice(0, SKIP_AHEAD);
}

/** Undo the skip that stands for one upcoming time. */
export function removeOwnerSkip(item: Schedule, at: number): void {
    const skip = skippedAs(item, at);
    const kept = (item.ownerSkips ?? []).filter((each) => each !== skip);

    if (kept.length === 0) {
        delete item.ownerSkips;
    } else {
        item.ownerSkips = kept;
    }
}
