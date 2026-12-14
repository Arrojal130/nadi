/**
 * What Nadi writes into stored conversations: the kinds of its own entries, and the markers it puts into message
 * text. Stored entries and the web app depend on these exact values: never change them.
 */

import type { EntryRecord } from "@earendil-works/pi-durable";

/** A new model context after inactivity. This is not a reset of the searchable transcript. */
export const COLD_RESUME_ENTRY = "nadi.cold-resume";
export const COLD_RESUME_PROMPT =
    "Context refreshed after inactivity. Only recent dialogue is in context.";

/** A published image: the bytes live in the bot's workspace, not in the model's context or SQLite. */
export const GENERATED_IMAGE_ENTRY = "nadi.generated-image";
export const GENERATED_IMAGE_NAME =
    /^image-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|webp)$/;

type GeneratedImageData = { file: string; sha256: string };

export function generatedImageData(entry: EntryRecord | undefined): GeneratedImageData | undefined {
    if (entry?.kind !== GENERATED_IMAGE_ENTRY) {
        return undefined;
    }

    const data = entry.data as Partial<GeneratedImageData> | undefined;

    if (
        typeof data?.file === "string" &&
        GENERATED_IMAGE_NAME.test(data.file) &&
        typeof data.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(data.sha256)
    ) {
        return { file: data.file, sha256: data.sha256 };
    }

    return undefined;
}

/** How a file sent along with a message starts (`<file name="path">`): such parts show as the file's name only. */
export const FILE_BLOCK = '<file name="';
/** The entry kind of a note about what a person did (`Commands.note`). */
export const NOTE_ENTRY = "pocket.note";

export type GateOutput = { stdout: string; stderr: string };

/** A gate failure note's diagnostics are projected only for the owner. Never copy them into the public text. */
export type GateNoticeData = { name: string; text: string; gateOutput: GateOutput };

/**
 * A script-only routine's output. Unlike failure diagnostics it is the delivered message: everyone who sees the chat
 * sees it, and its model message carries it fenced as data.
 */
export type ScriptNoteData = { name: string; text: string; scriptOutput: string };

export function gateOutputText({ stdout, stderr }: GateOutput): string {
    return `stdout: ${stdout || "(empty)"}\n\nstderr: ${stderr || "(empty)"}`;
}

/** The speaker prefix Nadi adds to messages when several people share the server. */
export const FROM_PREFIX = /^\[from: ([^\]\n]{1,60})\] /;

/** What separates a message from the list of files attached to it. The web app splits messages on it too. */
export const ATTACHMENTS_HEADING = "\n\nAttached files (saved on the server):\n";

/**
 * A message shown to people (its speaker taken off) in two: what they wrote, and the list of attached files if any. One
 * of files alone sent before 0.14.0 has the heading without the blank line before it.
 */
export function splitAttachments(text: string): [written: string, files: string | undefined] {
    const whole = text.startsWith(ATTACHMENTS_HEADING.trimStart()) ? `\n\n${text}` : text;
    const [written = "", files] = whole.split(ATTACHMENTS_HEADING);

    return [written, files];
}

/** The entry kind of a command someone ran. */
export const SHELL_ENTRY = "pocket.shell";

/**
 * The entry kind that ends a session continued from Pi in the terminal: what comes before it is Pi's. It gives the model
 * nothing; it carries the context edits Pi had made to that history.
 */
export const FROM_PI_ENTRY = "pocket.from-pi";

/** What that entry holds: the Pi session's id, its title, and its file. */
export type FromPiData = { session: string; title: string; file: string };
/** The entry kind of an extension command's card: text for the people here, never in Pi's context. */
export const COMMAND_ENTRY = "pocket.extension-command";

export type CommandData = {
    command: string;
    by: string;
    name: string;
    output: string;
    taskId: number;
    /** Only the end of a longer output is kept. */
    clipped?: boolean;
};

/** What a command's entry holds. */
export type ShellData = {
    command: string;
    by: string;
    name: string;
    /** Pi sees this command and its output. */
    context: boolean;
    output: string;
    /** Absent when the command did not get to exit. */
    code?: number;
    status: "done" | "timeout" | "failed" | "interrupted" | "stopped";
    /** The output was longer: this is its end. */
    clipped?: boolean;
    taskId: number;
};
