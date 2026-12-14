/** A file a tool reads for the model from a session: its workspace, or an upload this conversation received. */
import type { Context } from "@earendil-works/chord/context";
import { posix, win32 } from "node:path";
import type { Agent, ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { NadiHost } from "../../extension-runtime/host.ts";
import { MAX_IMAGE_BYTES } from "./env-files.ts";

/** The largest file such a tool reads: uploads are capped to the same size when they are stored. */
export const MAX_TOOL_FILE_BYTES = MAX_IMAGE_BYTES;

export function unwrap<T>(
    result: { ok: true; value: T } | { ok: false; error: Error },
    path: string,
): T {
    if (!result.ok) {
        throw new Error(`Could not read ${path}: ${result.error.message}`);
    }

    return result.value;
}

/**
 * Effective read: the bot's tool policy allows it, and this session's agent has it (a subagent's own tool list, say, is
 * on the agent, not in the bot's policy).
 */
export async function mayRead(
    host: Pick<NadiHost, "toolsAllowed">,
    api: { conversationId: ConversationId; agent(context: Context): Promise<Agent> },
    context: Context,
): Promise<boolean> {
    if (!(await host.toolsAllowed(api.conversationId, context))("read")) {
        return false;
    }

    const agent = await api.agent(context);

    return [...agent.tools, ...agent.callable].some(({ name }) => name === "read");
}

type Paths = typeof posix;
type WorkspaceHost = Pick<NadiHost, "onHost" | "cwdOf" | "dataDir" | "conversationUpload"> &
    Partial<Pick<NadiHost, "hasConversationEnv">>;

function inside(path: string, folder: string, paths: Paths): boolean {
    const prefix = paths === win32 && folder.endsWith(paths.sep) ? folder : folder + paths.sep;

    return path === folder || path.startsWith(prefix);
}

// A case variant is private too on Windows. Use this only to restrict access, never to admit workspace reads.
function inUploadTree(path: string, folder: string, paths: Paths): boolean {
    if (paths === win32) {
        const part = paths.relative(folder, path);

        return part !== ".." && !part.startsWith("..\\") && !paths.isAbsolute(part);
    }

    return inside(path, folder, paths);
}

/** A regular workspace file's bytes, through the session's environment, never following a final link. */
async function workspaceBytes(env: ExecutionEnv, file: string, tooLarge: string, context: Context) {
    const reader = unwrap(await env.openBinaryReader(file, { noFollow: true }, context), file);

    try {
        const info = unwrap(await reader.info(context), file);

        if (info.kind !== "file" || info.size > MAX_TOOL_FILE_BYTES) {
            throw new Error(tooLarge);
        }

        // At most one byte beyond the limit, even when the file grows after its size was read.
        const bytes = unwrap(await reader.read(0, MAX_TOOL_FILE_BYTES + 1, context), file);

        if (bytes.length > MAX_TOOL_FILE_BYTES) {
            throw new Error(tooLarge);
        }

        return bytes;
    } finally {
        await reader.close(context);
    }
}

/** An upload of this conversation, by its unique name: the server's record, never just the file on disk. */
async function attachment(
    host: WorkspaceHost,
    env: ExecutionEnv,
    id: ConversationId,
    file: string,
    path: string,
    tooLarge: string,
    context: Context,
    paths: Paths,
): Promise<Uint8Array> {
    const upload = await host.conversationUpload(id, paths.basename(file));

    if (upload !== undefined) {
        return upload;
    }

    // An upload the store would not return may only be too large: say so, not that it is absent.
    const info = await env.fileInfo(file, context);

    if (info.ok && info.value.kind === "file" && info.value.size > MAX_TOOL_FILE_BYTES) {
        throw new Error(tooLarge);
    }

    throw new Error(`${path} is not an attachment of this conversation.`);
}

/**
 * On Host, an attachment stays where the server stored it: directly in this conversation's upload folder ("own"). Any
 * other file in the server's upload store is another conversation's ("other"), even inside a broad workspace.
 */
async function hostUpload(
    host: WorkspaceHost,
    env: ExecutionEnv,
    id: ConversationId,
    file: string,
    context: Context,
    paths: Paths,
): Promise<"own" | "other" | undefined> {
    if (!host.onHost(id)) {
        return undefined;
    }

    const data = await env.canonicalPath(host.dataDir, context);

    if (!data.ok || !inUploadTree(file, paths.join(data.value, "uploads"), paths)) {
        return undefined;
    }

    return paths.dirname(file) === paths.join(data.value, "uploads", String(id)) ? "own" : "other";
}

function isWorkspaceUpload(file: string, root: string, paths: Paths): boolean {
    const workspaceUploads = paths === win32 ? paths.join(root, "uploads") : `${root}/uploads`;
    const cachedUploads =
        paths === win32 ? paths.join(root, ".cache", "uploads") : `${root}/.cache/uploads`;

    return inUploadTree(file, workspaceUploads, paths) || inUploadTree(file, cachedUploads, paths);
}

/**
 * The file's bytes, from inside the session's workspace after every link is resolved (or anywhere the session's
 * environment can read when `rules.allowOutsideWorkspace` is set, for off-Host sandboxes). Other conversations in the
 * same folder upload to its upload folder too: a file there counts only when this conversation received the same upload
 * (the server's record, not message text), and its bytes come from that record. On Host, uploads are not copied into
 * the workspace, so a file directly in this conversation's own upload folder counts the same way, and no other file in
 * the server's upload store does. Eval trials read exclusively from their trial environment and never consult the
 * server upload store. `accept` throws for a file of the wrong kind, before anything is read.
 */
export async function workspaceFile(
    host: WorkspaceHost,
    env: ExecutionEnv,
    id: ConversationId,
    path: string,
    rules: { accept(file: string): void; tooLarge: string; allowOutsideWorkspace?: boolean },
    context: Context,
): Promise<{ file: string; bytes: Uint8Array }> {
    const absolute = unwrap(await env.absolutePath(path, context), path);
    const file = unwrap(await env.canonicalPath(absolute, context), path);
    const cwd = host.cwdOf(id);
    const isTrial = cwd.startsWith("eval://") || host.hasConversationEnv?.(id) === true;
    const root = unwrap(await env.canonicalPath(isTrial ? env.cwd : cwd, context), "the workspace");
    // Choose the canonical workspace's path dialect, not its logical placement. Remote POSIX roots stay POSIX.
    const paths =
        process.platform === "win32" && /^(?:[a-z]:[/\\]|\\\\)/i.test(root) ? win32 : posix;

    const upload = isTrial ? undefined : await hostUpload(host, env, id, file, context, paths);

    if (upload === "other") {
        throw new Error(`${path} is not an attachment of this conversation.`);
    }

    if (upload === "own") {
        rules.accept(file);

        return {
            file,
            bytes: await attachment(host, env, id, file, path, rules.tooLarge, context, paths),
        };
    }

    if (!rules.allowOutsideWorkspace && !inside(file, root, paths)) {
        throw new Error(`${path} is outside this session's workspace.`);
    }

    rules.accept(file);

    if (isTrial || !isWorkspaceUpload(file, root, paths)) {
        return { file, bytes: await workspaceBytes(env, file, rules.tooLarge, context) };
    }

    return {
        file,
        bytes: await attachment(host, env, id, file, path, rules.tooLarge, context, paths),
    };
}
