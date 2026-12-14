// New bots are agent files: the `.md` other harnesses read too, written once and never over another file.
import {
    closeSync,
    constants,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import { HttpError } from "../../runtime/errors.ts";
import type { ToolSelection } from "../tools/policy-types.ts";
import { MAX_AGENT_FILE_BYTES } from "./agent-files.ts";
import { type FilePatch, NADI_SAVE, previewAgentFileEdit } from "./agent-file-edit.ts";

export type NewAgentFile = {
    name: string;
    role: string;
    instructions: string;
    selection?: ToolSelection;
    /** A Host bot's absolute working folder (`nadiFolder`); none makes a Computer bot. */
    hostFolder?: string;
    memoryInjection?: boolean;
};

function writeExclusive(target: string, source: string): void {
    const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);

    try {
        try {
            writeFileSync(fd, source);
        } finally {
            closeSync(fd);
        }
    } catch (error) {
        unlinkSync(target);

        throw error;
    }
}

function linkOrWrite(staged: string, target: string, source: string): void {
    try {
        linkSync(staged, target);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (!["EPERM", "EXDEV", "ENOTSUP"].includes(code ?? "")) {
            throw error;
        }

        writeExclusive(target, source);
    }
}

/**
 * Publish without overwriting an occupied name. Hard links publish atomically; the exclusive fallback
 * on filesystems without links can be visible during the write. False when the name is taken.
 */
export function publishAgentFile(folder: string, name: string, source: string): boolean {
    mkdirSync(folder, { recursive: true });
    const stage = mkdtempSync(join(folder, ".nadi-new-"));
    const path = join(stage, name);

    try {
        writeFileSync(path, source, { flag: "wx", mode: 0o600 });
        linkOrWrite(path, join(folder, name), source);

        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            return false;
        }

        throw error;
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

/** Take back a file this server just published, unless something has replaced it since. */
export function unpublishAgentFile(path: string, published: { dev: number; ino: number }): boolean {
    try {
        const now = lstatSync(path);

        if (now.dev !== published.dev || now.ino !== published.ino) {
            return false;
        }

        unlinkSync(path);

        return true;
    } catch {
        return false;
    }
}

/** The file's text for a new bot: its tools written the way the Tools sheet saves them, read back to the same choice. */
export function renderNewAgentFile(spec: NewAgentFile): string {
    const header = stringify({ name: spec.name, description: spec.role });
    const body = spec.instructions.trim();
    const blank = `---\n${header}---\n${body === "" ? "" : `\n${body}\n`}`;
    const patch: FilePatch = {
        ...selectionPatch(spec.selection ?? {}),
        ...(spec.hostFolder === undefined ? {} : { nadiFolder: spec.hostFolder }),
        ...(spec.memoryInjection === undefined ? {} : { memoryInjection: spec.memoryInjection }),
    };
    let rendered: ReturnType<typeof previewAgentFileEdit>;

    try {
        rendered = previewAgentFileEdit(blank, patch, NADI_SAVE);
    } catch (error) {
        const tooBig = Buffer.byteLength(blank) > MAX_AGENT_FILE_BYTES;

        throw new HttpError(tooBig ? 413 : 400, (error as Error).message);
    }

    const { next, policy } = rendered;

    // What the bot gets is what its file says: refuse a choice the file cannot carry exactly.
    if (!isDeepStrictEqual(comparable(policy.toolSelection), comparable(spec.selection ?? {}))) {
        throw new HttpError(
            500,
            "This tool choice cannot be written to an agent file exactly; nothing was made.",
        );
    }

    return next;
}

function selectionPatch(selection: ToolSelection): FilePatch {
    const { defaultTools, ...fields } = selection;
    const patch: FilePatch = {};

    for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) {
            Object.assign(patch, { [key]: value });
        }
    }

    // Default working tools minus some: the file says `tools: null` beside its `excludeTools`.
    if (defaultTools === true && (selection.excludeTools?.length ?? 0) > 0) {
        patch.tools = null;
    }

    return patch;
}

/** Defaults with no exclusions are plain defaults; absent and undefined read the same; delegate names ignore case. */
function comparable(selection: ToolSelection): ToolSelection {
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(selection)) {
        if (value !== undefined) {
            out[key] = value;
        }
    }

    if (out.defaultTools === true && (selection.excludeTools?.length ?? 0) === 0) {
        delete out.defaultTools;
    }

    if (Array.isArray(out.delegates)) {
        out.delegates = out.delegates.map((name: string) => name.toLowerCase());
    }

    return out as ToolSelection;
}
