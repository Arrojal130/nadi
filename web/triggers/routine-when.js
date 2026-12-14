// A routine's time as the page edits it: a shape (every day, weekdays, chosen days, every N minutes or hours, cron, or
// once), the phrase the server reads (`src/server/runtime/when.ts`), and a preview of the next times for clock shapes.

export const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Monday first, as the chips show them. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0];
const WEEKDAYS = [1, 2, 3, 4, 5];

export const KIND_OPTIONS = [
    ["daily", "Every day"],
    ["weekdays", "Weekdays"],
    ["days", "Chosen days"],
    ["every", "Every few minutes or hours"],
    ["cron", "Cron"],
    ["once", "Once"],
];

/** Common times, one tap each. */
export const COMMON = [
    ["Weekdays 08:45", { kind: "weekdays", at: "08:45" }],
    ["Every day 09:00", { kind: "daily", at: "09:00" }],
    ["Mon, Thu 18:00", { kind: "days", at: "18:00", days: [1, 4] }],
    ["Every 2 hours", { kind: "every", n: "2", unit: "h" }],
    ["Every 30 minutes", { kind: "every", n: "30", unit: "m" }],
    ["1st of the month 09:00", { kind: "cron", cron: "0 9 1 * *" }],
];

const pad = (n) => String(n).padStart(2, "0");
const sortDays = (days) => [...days].sort((a, b) => WEEK.indexOf(a) - WEEK.indexOf(b));
const sameDays = (a, b) => a.length === b.length && sortDays(a).join() === sortDays(b).join();

/** The editor's shape of a stored repeat (`{ minutes }`, `{ at, days? }` or `{ cron }`); none means once. */
export function shapeOf(every) {
    if (every === undefined) {
        return { kind: "once", phrase: "" };
    }

    if ("cron" in every) {
        return { kind: "cron", cron: every.cron };
    }

    if ("minutes" in every) {
        const { minutes } = every;

        return minutes % 60 === 0
            ? { kind: "every", n: String(minutes / 60), unit: "h" }
            : { kind: "every", n: String(minutes), unit: "m" };
    }

    if (every.days === undefined || every.days.length === 7) {
        return { kind: "daily", at: every.at };
    }

    return sameDays(every.days, WEEKDAYS)
        ? { kind: "weekdays", at: every.at }
        : { kind: "days", at: every.at, days: [...every.days] };
}

/** What the server reads for a shape; empty while it is not complete. */
export function phraseOf(shape) {
    const at = shape.at ?? "";

    switch (shape.kind) {
        case "daily":
            return at && `every day ${at}`;
        case "weekdays":
            return at && `every weekday ${at}`;
        case "days":
            return at && shape.days?.length
                ? `every ${sortDays(shape.days)
                      .map((day) => DAY_SHORT[day].toLowerCase())
                      .join(",")} ${at}`
                : "";
        case "every":
            return Number(shape.n) > 0 ? `every ${Number(shape.n)}${shape.unit}` : "";
        case "cron":
            return shape.cron?.trim() ? `cron ${shape.cron.trim()}` : "";
        default:
            return shape.phrase?.trim() ?? "";
    }
}

/** A problem the editor can tell before saving; the server checks the rest. */
export function shapeProblem(shape) {
    if (shape.kind === "every" && shape.unit === "m" && Number(shape.n) < 10) {
        return "At least every 10 minutes.";
    }

    if (shape.kind === "days" && !shape.days?.length) {
        return "Pick at least one day.";
    }

    return phraseOf(shape) === "" ? "Say when." : "";
}

/** The next `count` times of a clock or interval shape after `from` (this device's clock); none for cron and once. */
export function previewTimes(shape, count, from = Date.now()) {
    if (shapeProblem(shape) !== "") {
        return [];
    }

    if (shape.kind === "every") {
        const step = Number(shape.n) * (shape.unit === "h" ? 3_600_000 : 60_000);

        return Array.from({ length: count }, (_, index) => from + step * (index + 1));
    }

    if (shape.kind !== "daily" && shape.kind !== "weekdays" && shape.kind !== "days") {
        return [];
    }

    const [hour, minute] = shape.at.split(":").map(Number);
    const days = shape.kind === "daily" ? null : shape.kind === "weekdays" ? WEEKDAYS : shape.days;
    const times = [];
    const day = new Date(from);

    day.setHours(hour, minute, 0, 0);

    for (let tries = 0; times.length < count && tries < 15; tries += 1) {
        if (day.getTime() > from && (days === null || days.includes(day.getDay()))) {
            times.push(day.getTime());
        }

        day.setDate(day.getDate() + 1);
    }

    return times;
}

/** A time as `HH:MM`, for a time field. */
export const clockOf = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
