// A tool call in one line, as transcripts and peek tiles show it.
import { cutWhole } from "./cut.js";

const short = (text, max = 90) => {
    const flat = String(text ?? "")
        .replace(/\s+/g, " ")
        .trim();

    return flat.length > max ? `${cutWhole(flat, max - 1)}…` : flat;
};

/**
 * How extensions' browser modules show their own tools' calls (`nadi.toolCall`): `extension-ui.js` sets it, and it
 * gives `{ label, subject, iconPath? }` in text, or undefined for the default display.
 */
let ownDescription = () => undefined;
/** Goes up when what extensions describe changes, so that calls drawn before draw again. */
let ownRevision = 0;

export function setCallDescriber(describe) {
    ownDescription = describe;
}

export function describersChanged() {
    ownRevision++;
}

export const describersRevision = () => ownRevision;

function skillScalar(header, key) {
    const line = new RegExp(`^${key}:[^\\S\\r\\n]*(.*)$`, "m").exec(header)?.[1].trim();

    if (!line || /^[|>]/.test(line)) {
        return undefined;
    }

    const quoted = /^(?:'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)")(?:\s+#.*)?$/.exec(line);

    if (quoted) {
        return quoted[1]?.replace(/''/g, "'") ?? quoted[2];
    }

    return line.replace(/\s+#.*$|^#.*$/g, "").trim() || undefined;
}

/** A package read, with frontmatter when the actual read output includes it. */
export function skillReadInfo(call, result) {
    const path = call.args?.path;

    if (call.name !== "read" || typeof path !== "string") {
        return undefined;
    }

    const parts = path.split(/[/\\]+/);
    const folder = parts.at(-2);

    if (parts.at(-1) !== "SKILL.md" || !folder || [".", "..", "~"].includes(folder)) {
        return undefined;
    }

    const text = typeof result?.text === "string" ? result.text : "";
    const header = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)^---[^\S\r\n]*(?:\r?\n|$)/m.exec(text);
    const frontmatter = header?.index === 0 ? header[1] : "";

    return {
        name: short(skillScalar(frontmatter, "name") || folder, 120),
        description: short(skillScalar(frontmatter, "description"), 120) || undefined,
    };
}

function describeRead(call, result) {
    const skill = skillReadInfo(call, result);

    if (skill) {
        return { icon: "▤", label: "Loaded skill", subject: skill.name, mono: false };
    }

    const { path, offset, limit } = call.args ?? {};
    const range = offset ? `:${offset}${limit ? `+${limit}` : ""}` : "";

    return { icon: "▤", label: "Read", subject: `${path ?? ""}${range}`, mono: true };
}

function describeBrowser(args) {
    const firstLine = String(args.script ?? "")
        .split("\n")
        .find((each) => each.trim() !== "");
    const typedText = args.text === undefined ? "" : `“${args.text}”`;
    const what = [
        args.url,
        args.ref ? `[${String(args.ref).replace(/^\[|\]$/g, "")}]` : undefined,
        args.selector,
        args.label ? `“${args.label}”` : undefined,
        args.key,
        args.viewport,
        firstLine,
        typedText,
    ].find((value) => value !== undefined && value !== null);
    const typed =
        args.action === "type" && typedText && what !== typedText ? ` ← ${typedText}` : "";

    return {
        icon: "◎",
        label: `Browser ${args.action ?? ""}`,
        subject: short(`${what}${typed}`, 120),
        mono: true,
    };
}

function describeScript(args) {
    // The first line that does something: not the options line, a comment, or blank.
    const line = String(args.code ?? "")
        .split("\n")
        .map((each) => each.trim())
        .find((each) => each !== "" && !each.startsWith("//"));

    return { icon: "{}", label: "Codemode", subject: short(line ?? "", 140), mono: true };
}

function describeAsk(args) {
    // A peek line includes no questions (`peekArgs`), so its subject is empty.
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const subject =
        questions.length === 1
            ? short(String(questions[0]?.question ?? ""), 120)
            : questions
                  .map((each) => each?.header)
                  .filter(Boolean)
                  .join(" · ");

    return { icon: "?", label: "Ask", subject, mono: false };
}

const CALL_LINES = new Map(
    Object.entries({
        write: (args) => ({ icon: "✎", label: "Write", subject: args.path ?? "", mono: true }),
        edit: (args) => ({ icon: "✎", label: "Edit", subject: args.path ?? "", mono: true }),
        bash: (args) => ({ icon: ">_", label: "", subject: short(args.command, 140), mono: true }),
        artifact: (args) => ({
            icon: "✦",
            label: "Artifact",
            subject: args.title ?? args.id ?? "",
            mono: false,
        }),
        codemode: describeScript,
        browser: describeBrowser,
        ask: describeAsk,
        subagent: (args) => ({
            icon: "⧉",
            label: `Subagent ${args.action ?? ""}`,
            subject: [args.name, args.message && short(args.message, 60)]
                .filter(Boolean)
                .join(" · "),
            mono: true,
        }),
    }),
);

/** A tool call in one line, including on peek tiles. `own` marks a call described by an extension. */
export function describeCall(call, result) {
    if (call.name === "read") {
        return describeRead(call, result);
    }

    const args = call.args ?? {};
    const describe = CALL_LINES.get(call.name);

    if (describe) {
        return describe(args);
    }

    const own = ownDescription(call.name, args);

    if (own !== undefined) {
        return { icon: "⚙", mono: false, own: true, ...own };
    }

    return { icon: "⚙", label: call.name, subject: short(JSON.stringify(args), 100), mono: true };
}
