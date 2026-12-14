import { withAbortSignal, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { posix } from "node:path";
import { answerChecks, type FrozenConfig } from "./config.ts";
import type { ToolTrace } from "./run-record.ts";
import type { EvalSpec, TraceStep } from "./template.ts";

const matchesTraceTarget = (call: ToolTrace, { tool, resultKind }: TraceStep) =>
    call.tool === tool && (resultKind === undefined || resultKind === call.resultKind);

function missingTraceStep(order: TraceStep[], trace: ToolTrace[]) {
    let after = -1;

    for (const [index, step] of order.entries()) {
        after = trace.findIndex(
            (call, i) =>
                i > after &&
                matchesTraceTarget(call, step) &&
                (!step.args || answerChecks([step.args], call.args)[0]!.passed),
        );

        if (after < 0) {
            return `Ordered trace step ${index + 1} (${step.tool}) not found`;
        }
    }
}

type Source = { tool: string } & (
    | { sessionId: number; entryId: number; end: number; id?: string }
    | { id: string; unavailable: true }
);

function readSource(source: Source, trace: ToolTrace[]) {
    const key =
        "sessionId" in source ? (source.id ?? `${source.sessionId}/${source.entryId}`) : source.id;

    if (trace.some((c) => c.tool !== source.tool || !c.recall || c.resultKind !== "text")) {
        return false;
    }

    const found = trace.find((c) => c.turn > 0 && c.recall?.hits?.includes(key))?.turn ?? Infinity;
    const later = trace.filter((c) => c.turn > found).map((c) => c.recall!);

    if ("unavailable" in source) {
        return later.some((page) => page.unavailable === key);
    }

    const read = [source.id, source.sessionId, source.entryId].join("/");
    const pages = later.flatMap(({ page }) => (page?.read === read ? [page] : []));
    let end = 0;

    for (const page of pages.sort((a, b) => a.offset - b.offset)) {
        if (page.offset <= end) {
            end = Math.max(end, page.end);
        }
    }

    return source.end > 0 && end >= source.end;
}

export function traceChecks(rules: EvalSpec["traceChecks"], trace: ToolTrace[] | undefined) {
    return (rules ?? []).map((check) => {
        if (trace === undefined) {
            return { ...check, passed: false, detail: "trace unavailable" };
        }

        if ("source" in check) {
            return { ...check, passed: readSource(check.source, trace) };
        }

        if ("order" in check) {
            const detail = missingTraceStep(check.order, trace);

            return { ...check, passed: detail === undefined, ...(detail ? { detail } : {}) };
        }

        const { max, min = max === undefined ? 1 : 0 } = check;
        const count = trace.filter((call) => matchesTraceTarget(call, check)).length;

        return { ...check, count, passed: count >= min && (max === undefined || count <= max) };
    });
}

// Workspace verification runs checks inside the isolated trial environment.
export const ASSERTION_BYTES = 1024 ** 2;
const LOG_BYTES = 32 * 1024;
const DIFF_BYTES = 8 * 1024 ** 2;

export const VERIFICATION_TIMEOUT = "Trial wall-clock limit elapsed before verification completed.";

// The caller's signal is cancellation. Only this check's deadline should become a timeout entry.
async function verifyWithinDeadline<T>(
    context: Context,
    remainingSeconds: (() => number) | undefined,
    verify: (ctx: Context, left?: number) => Promise<T>,
): Promise<T | undefined> {
    const stop = context.abortSignal;

    stop?.throwIfAborted();

    const left = remainingSeconds?.();

    if (left === undefined) {
        return verify(context);
    }

    if (left <= 0) {
        return undefined;
    }

    const deadline = AbortSignal.timeout(Math.ceil(left * 1000));
    const signal = stop === undefined ? deadline : AbortSignal.any([stop, deadline]);

    try {
        const result = await verify(withAbortSignal(signal, context), left);

        stop?.throwIfAborted();

        return deadline.aborted ? undefined : result;
    } catch (error) {
        stop?.throwIfAborted();

        if (!deadline.aborted) {
            throw error;
        }

        return undefined;
    }
}

export const textSnippet = (text: string, bytes: number) => {
    const body = Buffer.from(text);

    return new TextDecoder().decode(body.subarray(0, bytes), { stream: body.length > bytes });
};

export async function capture(
    env: ExecutionEnv,
    command: string | string[],
    seconds: number,
    maxBytes: number,
    context: Context,
    stdoutOnly = false,
) {
    const chunks: Buffer[] = [];
    let remaining = maxBytes;
    let truncated = false;
    const result = await env.exec(
        command,
        {
            timeout: seconds,
            onOutput(text, _ctx, { stream }) {
                if (stdoutOnly && stream !== "stdout") {
                    return;
                }

                const chunk = Buffer.from(text);
                const kept = chunk.subarray(0, remaining);

                remaining -= kept.length;
                truncated ||= kept.length < chunk.length;

                if (kept.length) {
                    chunks.push(kept);
                }
            },
        },
        context,
    );

    return {
        exitCode: result.ok ? result.value.exitCode : null,
        log: new TextDecoder().decode(Buffer.concat(chunks), { stream: truncated }),
        truncated,
        ...(result.ok
            ? {}
            : {
                  error: result.error.message,
                  executionError:
                      result.error.code === "timeout" ? ("limit" as const) : ("tool call" as const),
              }),
    };
}

export type CommandCheck = Awaited<ReturnType<typeof capture>> & {
    command: string;
    commandTrust?: "evaluator" | "workspace"; // Older receipts may say "evaluator".
    frozenEntry?: boolean;
};
export type FileAssertion = FrozenConfig["assertions"][number] & {
    passed: boolean;
    detail?: string;
};

// This identifies the entry point, not what the launcher reads or executes.
const GRADER_ENTRY =
    /^(?:(?:sh|bash|python3) )?(?:\/home\/nadi\/evaluator|\$NADI_EVALUATOR)(?:\/[\w][\w.-]*)+$/;

export async function commandChecks(
    env: ExecutionEnv,
    config: FrozenConfig,
    ctx: Context,
    remainingSeconds?: () => number,
) {
    const results: CommandCheck[] = [];

    for (const { command, seconds } of config.checks) {
        const result = await verifyWithinDeadline(ctx, remainingSeconds, (checkCtx, left) => {
            const cap = Math.min(seconds ?? 30, config.effective.sandbox.timeoutSeconds);
            const timeout = left === undefined ? cap : Math.max(1, Math.min(cap, Math.ceil(left)));

            return capture(env, command, timeout, LOG_BYTES, checkCtx);
        });

        results.push({
            command,
            commandTrust: "workspace",
            frozenEntry: Boolean(config.graderHash && GRADER_ENTRY.test(command.trim())),
            ...(result ?? {
                exitCode: null,
                log: "",
                truncated: false,
                error: VERIFICATION_TIMEOUT,
                executionError: "limit",
            }),
        });
    }

    return results;
}

export async function regularFile(env: ExecutionEnv, path: string, context: Context) {
    const full = posix.join(env.cwd, path);
    const canonical = await env.canonicalPath(full, context);

    if (!canonical.ok) {
        return { state: canonical.error.code === "not_found" ? "missing" : "unavailable" } as const;
    }

    if (canonical.value !== full) {
        return { state: "unavailable" } as const;
    }

    const stat = await env.fileInfo(full, context);

    if (!stat.ok || stat.value.kind !== "file") {
        return { state: "unavailable" } as const;
    }

    return { state: "file", full, bytes: stat.value.size } as const;
}

export async function boundedFile(
    env: ExecutionEnv,
    full: string,
    bytes: number,
    maxBytes: number,
    context: Context,
) {
    if (bytes > maxBytes) {
        return undefined;
    }

    const opened = await env.openBinaryReader(full, { noFollow: true }, context);

    if (!opened.ok) {
        return undefined;
    }

    const reader = opened.value;

    try {
        const chunks: Uint8Array[] = [];
        let offset = 0;

        // Remote readers bound a single request; keep the total bound here as well.
        while (offset <= bytes) {
            const part = await reader.read(
                offset,
                Math.min(bytes + 1 - offset, 512 * 1024),
                context,
            );

            if (!part.ok) {
                return undefined;
            }

            if (!part.value.length) {
                break;
            }

            offset += part.value.length;
            chunks.push(part.value);
        }

        return offset === bytes ? Buffer.concat(chunks) : undefined;
    } finally {
        await reader.close(withoutAbortSignal(context));
    }
}

async function assertFile(
    env: ExecutionEnv,
    assertion: FrozenConfig["assertions"][number],
    context: Context,
): Promise<FileAssertion> {
    const file = await regularFile(env, assertion.path, context);
    const expected = assertion.exists ?? true;

    if (file.state !== "file") {
        return {
            ...assertion,
            passed: file.state === "missing" && !expected && assertion.contains === undefined,
            detail:
                file.state === "missing"
                    ? "File not found."
                    : "File is not a readable regular file inside the trial.",
        };
    }

    if (!expected || assertion.contains === undefined) {
        return { ...assertion, passed: expected };
    }

    const body = await boundedFile(env, file.full, file.bytes, ASSERTION_BYTES, context);

    return {
        ...assertion,
        passed: body?.toString("utf8").includes(assertion.contains) ?? false,
        ...(body ? {} : { detail: "Could not read the file within the 1 MiB assertion limit." }),
    };
}

export async function fileAssertions(
    env: ExecutionEnv,
    config: FrozenConfig,
    context: Context,
    remainingSeconds?: () => number,
) {
    const results: FileAssertion[] = [];

    for (const assertion of config.assertions) {
        const result = await verifyWithinDeadline(context, remainingSeconds, (checkCtx) =>
            assertFile(env, assertion, checkCtx),
        );

        results.push(result ?? { ...assertion, passed: false, detail: VERIFICATION_TIMEOUT });
    }

    return results;
}

const nameList = (log: string, truncated: boolean) => {
    const paths = log.split("\0");

    if (truncated) {
        paths.pop();
    }

    return paths.filter(Boolean);
};

// `git add` fails when an exclusion names a path that .gitignore already ignores (`:!node_modules`); these do not.
const omit = [".agents", "node_modules"].map((name) => `:(exclude,glob)**/${name}/**`);

/** The changes so far as one patch, while the trial works: a temporary index leaves the trial's own alone. */
export async function changesSoFar(env: ExecutionEnv, baseRef: string, ctx: Context) {
    const script = `base=$1; shift
export GIT_INDEX_FILE="$(mktemp)"
trap 'rm -f "$GIT_INDEX_FILE"' EXIT
cp "$(git rev-parse --git-dir)/index" "$GIT_INDEX_FILE" && git add -A -- . "$@" &&
    git diff --cached --no-ext-diff --binary "$base" -- . "$@"`;
    const result = await capture(
        env,
        ["sh", "-c", script, "sh", baseRef, ...omit],
        30,
        DIFF_BYTES,
        ctx,
        true,
    );

    return result.exitCode === 0 && !result.truncated ? result.log : "";
}

export async function finalChanges(env: ExecutionEnv, baseRef: string, ctx: Context) {
    const ref = /^[a-f0-9]{40}$/.test(baseRef) ? baseRef : "HEAD";
    const tracked = await capture(
        env,
        ["git", "diff", "--name-only", "-z", ref, "--", ".", ...omit],
        20,
        512 * 1024,
        ctx,
        true,
    );
    const untracked = await capture(
        env,
        ["git", "ls-files", "--others", "--exclude=node_modules", "-z", "--", ".", ...omit],
        20,
        512 * 1024,
        ctx,
        true,
    );
    const paths = [
        ...new Set([
            ...nameList(tracked.log, tracked.truncated),
            ...nameList(untracked.log, untracked.truncated),
        ]),
    ];
    const add = await capture(env, ["git", "add", "-N", "--", ".", ...omit], 20, 4096, ctx);

    if (add.exitCode !== 0) {
        return {
            paths,
            diff: "Diff unavailable: the trial's Git baseline could not be read.\n",
            truncated: false,
        };
    }

    const diff = await capture(
        env,
        ["git", "diff", "--no-ext-diff", "--binary", ref, "--", ".", ...omit],
        30,
        DIFF_BYTES,
        ctx,
        true,
    );

    return {
        paths,
        diff:
            diff.exitCode === 0
                ? diff.log
                : "Diff unavailable: the trial's Git baseline could not be read.\n",
        truncated: diff.truncated,
    };
}
