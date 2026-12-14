import { randomBytes, randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
    type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import {
    arr,
    compile,
    int,
    lit,
    obj,
    opt,
    str,
    union,
    type Static,
} from "@earendil-works/pi-schema";
import {
    classifyFeedback,
    type FeedbackClassification,
    type FeedbackClassifier,
    type SanitizedFeedbackInput,
} from "./feedback-classifier.ts";
import { CALL_ID, TOOL_NAME, safeFeedbackIdentifier } from "./feedback-redact.ts";

const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REPORTS = 500;
const MAX_UPDATES = 10;
const STORE_ERROR = "Feedback store is unreadable or corrupt; report was not saved.";
const CAP_ERROR = "Feedback report exceeds the store limit; report was not saved.";

export const TURN_ERROR = "Feedback requires a live owner turn in a private session.";

const count = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const route = union([lit("direct"), lit("codemode"), lit("unknown")]);
const evidence = {
    error: str({ maxLength: 4_000 }),
    context: str({ maxLength: 1_000 }),
    fieldNames: arr(str({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
};
const reportSchema = obj({
    id: str({ pattern: "^fb_[0-9a-f]{12}$" }),
    createdAt: count,
    updatedAt: count,
    sessionId: str({ pattern: "^[1-9][0-9]*$" }),
    sessionLink: str({ pattern: "^/s/[1-9][0-9]*$" }),
    tool: str({ pattern: TOOL_NAME.source }),
    route,
    manual: union([lit(true), lit(false)]),
    verifiedCall: union([lit(true), lit(false)]),
    callId: opt(str({ pattern: CALL_ID.source })),
    ...evidence,
    updates: arr(obj({ at: count, ...evidence }), { maxItems: MAX_UPDATES }),
    classification: union([
        obj({ status: lit("pending"), reason: opt(lit("classifier unavailable")) }),
        obj({
            status: lit("classified"),
            verdict: union([lit("corregir"), lit("no_corregir")]),
            reason: str({ minLength: 1, maxLength: 300 }),
        }),
    ]),
});
const ledgerDefinition = obj({
    version: lit(1),
    reports: arr(reportSchema, { maxItems: MAX_REPORTS }),
    stats: obj({ prunedExpired: count, droppedByCap: count, omittedUpdates: count }),
});
const ledgerSchema = compile(ledgerDefinition);
const reportValidator = compile(reportSchema);

type Ledger = Static<typeof ledgerDefinition>;
type Report = Static<typeof reportSchema>;
type Authorize = () => Promise<boolean>;

// Reloads share the queue; different processes are excluded by the app's existing harness.lock.
const queueKey = Symbol.for("noid.feedback.queues");
const globals = globalThis as typeof globalThis & { [queueKey]?: Map<string, Promise<unknown>> };
const queues = (globals[queueKey] ??= new Map());

function enqueue<T>(path: string, write: () => Promise<T>): Promise<T> {
    const next = (queues.get(path) ?? Promise.resolve()).then(write);
    const tail = next.catch(() => {});

    queues.set(path, tail);
    void tail.then(() => {
        if (queues.get(path) === tail) {
            queues.delete(path);
        }
    });

    return next;
}

function emptyLedger(): Ledger {
    return {
        version: 1,
        reports: [],
        stats: { prunedExpired: 0, droppedByCap: 0, omittedUpdates: 0 },
    };
}

function missing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function privateDirectory(directory: string, create: boolean): boolean {
    if (create) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
    }

    const info = lstatSync(directory, { throwIfNoEntry: false });

    if (info === undefined) {
        return false;
    }

    if (!info.isDirectory() || !privateMode(info, 0o700)) {
        throw new Error(STORE_ERROR);
    }

    return true;
}

function privateMode(info: Stats, mode: number) {
    return process.platform === "win32" || (info.mode & 0o777) === mode;
}

function openReport(path: string) {
    if (process.platform === "win32" && !lstatSync(path).isFile()) {
        throw new Error(STORE_ERROR);
    }

    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

function matchesReportPath(path: string, open: Stats) {
    if (process.platform !== "win32") {
        return true;
    }

    const current = lstatSync(path);

    return current.isFile() && current.ino === open.ino && current.dev === open.dev;
}

function readBytes(path: string, limit: number): string | undefined {
    let fd: number;

    try {
        fd = openReport(path);
    } catch (error) {
        if (missing(error)) {
            return undefined;
        }

        throw error;
    }

    try {
        const info = fstatSync(fd);

        if (
            !info.isFile() ||
            !privateMode(info, 0o600) ||
            info.size > limit ||
            !matchesReportPath(path, info)
        ) {
            throw new Error(STORE_ERROR);
        }

        const buffer = Buffer.alloc(info.size + 1);
        const size = readSync(fd, buffer, 0, buffer.length, 0);

        if (size !== info.size) {
            throw new Error(STORE_ERROR);
        }

        return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    } finally {
        closeSync(fd);
    }
}

function validReport(report: Report): boolean {
    return (
        report.sessionLink === `/s/${report.sessionId}` &&
        report.updatedAt >= report.createdAt &&
        report.manual !== report.verifiedCall &&
        (report.callId === undefined) === report.manual &&
        (report.manual || report.route !== "unknown") &&
        safeFeedbackIdentifier(report.tool, 128) &&
        (report.callId === undefined || safeFeedbackIdentifier(report.callId, 261)) &&
        [report, ...report.updates].every(
            ({ error, context, fieldNames }) =>
                safeFeedbackIdentifier(error, 4_000) &&
                safeFeedbackIdentifier(context, 1_000) &&
                fieldNames.every((name) => safeFeedbackIdentifier(name, 128)),
        ) &&
        (report.classification.reason === undefined ||
            safeFeedbackIdentifier(report.classification.reason, 300))
    );
}

function readLedger(path: string, maxBytes: number, create = false): Ledger {
    try {
        const body = privateDirectory(dirname(path), create)
            ? readBytes(path, maxBytes + 1_048_576)
            : undefined;

        if (body === undefined) {
            return emptyLedger();
        }

        const parsed: unknown = JSON.parse(body);

        if (!ledgerSchema.check(parsed) || !parsed.reports.every(validReport)) {
            throw new Error(STORE_ERROR);
        }

        return parsed;
    } catch {
        // Preserve any existing bytes, and never let a parser error quote them.
        throw new Error(STORE_ERROR);
    }
}

function atomicWrite(path: string, body: string): void {
    const temp = join(dirname(path), `.reports-${randomUUID()}.tmp`);
    let created = false;

    try {
        const fd = openSync(temp, "wx", 0o600);

        created = true;

        try {
            writeFileSync(fd, body);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }

        renameSync(temp, path);
    } catch {
        if (created) {
            try {
                rmSync(temp, { force: true });
            } catch {
                // A failed cleanup must not expose the path or mask the write diagnostic.
            }
        }

        throw new Error(STORE_ERROR);
    }
}

function retained(ledger: Ledger, now: number): Ledger {
    const reports = ledger.reports.filter((report) => now - report.updatedAt < RETENTION_MS);

    return {
        ...ledger,
        reports,
        stats: {
            ...ledger.stats,
            prunedExpired: ledger.stats.prunedExpired + ledger.reports.length - reports.length,
        },
    };
}

function addEvidence(ledger: Ledger, input: SanitizedFeedbackInput, now: number) {
    const { error, context, fieldNames } = input;
    const prior = input.verifiedCall
        ? ledger.reports.find(
              (report) => report.sessionId === input.sessionId && report.callId === input.callId,
          )
        : undefined;

    if (prior !== undefined) {
        if (prior.updates.length === MAX_UPDATES) {
            prior.updates.shift();
            ledger.stats.omittedUpdates++;
        }

        prior.updates.push({ at: now, error, context, fieldNames: [...fieldNames] });
        prior.updatedAt = Math.max(prior.updatedAt, now);

        return { report: prior, enriched: true };
    }

    const report: Report = {
        ...input,
        id: `fb_${randomBytes(6).toString("hex")}`,
        fieldNames: [...fieldNames],
        createdAt: now,
        updatedAt: now,
        sessionLink: `/s/${input.sessionId}`,
        updates: [],
        classification: { status: "pending" },
    };

    ledger.reports.push(report);

    return { report, enriched: false };
}

function fit(ledger: Ledger, protectedId: string, maxBytes: number, maxReports: number): string {
    ledger.reports.sort((left, right) => left.updatedAt - right.updatedAt);
    let body = JSON.stringify(ledger);

    while (ledger.reports.length > maxReports || Buffer.byteLength(body) > maxBytes) {
        const index = ledger.reports.findIndex(({ id }) => id !== protectedId);

        if (index < 0) {
            throw new Error(CAP_ERROR);
        }

        ledger.reports.splice(index, 1);
        ledger.stats.droppedByCap++;
        body = JSON.stringify(ledger);
    }

    return body;
}

export function feedbackStore(
    dataDir: string,
    options: {
        now?: () => number;
        maxBytes?: number;
        maxReports?: number;
        classifier?: FeedbackClassifier;
    } = {},
) {
    const path = join(realpathSync(dataDir), "feedback", "reports.json");
    const { maxBytes = MAX_BYTES, maxReports = MAX_REPORTS, now = Date.now, classifier } = options;

    async function updateClassification(
        id: string,
        classification: FeedbackClassification,
        authorize: Authorize,
    ) {
        await enqueue(path, async () => {
            // The pending report was already saved; don't perform another write if the turn has since ended.
            if (!(await authorize())) {
                return;
            }

            const ledger = retained(readLedger(path, maxBytes), now());
            const report = ledger.reports.find((entry) => entry.id === id);

            if (report !== undefined) {
                report.classification = classification;
                atomicWrite(path, fit(ledger, id, maxBytes, maxReports));
            }
        });
    }

    return {
        read() {
            const { reports, stats } = retained(readLedger(path, maxBytes), now());

            return { reports, stats, retentionDays: RETENTION_DAYS, maxBytes, maxReports };
        },
        async save(input: SanitizedFeedbackInput, authorize: Authorize) {
            const result = await enqueue(path, async () => {
                if (!(await authorize())) {
                    throw new Error(TURN_ERROR);
                }

                const at = now();
                const ledger = retained(readLedger(path, maxBytes, true), at);
                const { report, enriched } = addEvidence(ledger, input, at);

                if (!reportValidator.check(report) || !validReport(report)) {
                    throw new Error(STORE_ERROR);
                }

                atomicWrite(path, fit(ledger, report.id, maxBytes, maxReports));

                return { id: report.id, enriched };
            });

            if (classifier !== undefined && !result.enriched) {
                const classification = await classifyFeedback(classifier, input);

                try {
                    await updateClassification(result.id, classification, authorize);
                } catch {
                    // The pending report is already committed. A failed optional update is not a failed save.
                }
            }

            return result;
        },
    };
}
