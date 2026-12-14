/** Pure Node essentials catalog, trusted Host probing, and sanitized prompt summary. */
import { execFile } from "node:child_process";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, posix, win32 } from "node:path";
import { findExecutable } from "./launcher/access.ts";

export type EssentialStatus = "available" | "missing" | "no_access" | "unknown";
export type EssentialTarget = "host" | "computer";
export type EssentialItem = {
    id: string;
    status: EssentialStatus;
    scope?: "base" | "base-python";
    version?: string;
    commands?: readonly string[];
    reason?: string;
};
export type EssentialsSnapshot = {
    target: EssentialTarget;
    os: string;
    arch: string;
    shell: string;
    items: readonly EssentialItem[];
    measuredMs?: number;
};
type ProbeResult = { ok: boolean; stdout: string; reason?: string };
export type HostProbeOptions = {
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    shellConfig?: { shell: string; commandTransport?: string };
    timeoutMs?: number;
    exec?: (file: string, args: readonly string[], ms: number) => Promise<ProbeResult>;
    find?: (name: string, dirs: readonly string[], plat: NodeJS.Platform) => string | undefined;
};

type Spec = { id: string; dist: string; mod?: string; cmds?: readonly string[]; cBase: boolean };
const RAW: readonly (readonly [string, string, readonly string[] | string, boolean])[] = [
    ["python", "Python", ["python3", "python"], true],
    ["node", "Node.js", ["node"], true],
    ["npm", "npm", ["npm"], true],
    ["git", "Git", ["git"], true],
    ["uv", "uv", ["uv"], true],
    ["rg", "ripgrep", ["rg"], true],
    ["jq", "jq", ["jq"], true],
    ["imagemagick", "ImageMagick", ["magick", "identify", "convert"], true],
    ["ffmpeg", "FFmpeg", ["ffmpeg"], true],
    ["ffprobe", "ffprobe", ["ffprobe"], true],
    ["poppler", "Poppler", ["pdftotext", "pdfinfo", "pdftoppm"], true],
    ["pandoc", "Pandoc", ["pandoc"], true],
    ["pillow", "Pillow", "PIL", false],
    ["openpyxl", "openpyxl", "openpyxl", true],
    ["python-docx", "python-docx", "docx", false],
    ["pypdf", "pypdf", "pypdf", false],
    ["requests", "requests", "requests", false],
    ["beautifulsoup4", "beautifulsoup4", "bs4", false],
];

export const ESSENTIALS_CATALOG: readonly Spec[] = RAW.map(([id, dist, t, cBase]) =>
    typeof t === "string" ? { id, dist, mod: t, cBase } : { id, dist, cmds: t, cBase },
);

const PY_SPECS = ESSENTIALS_CATALOG.filter((s) => s.mod !== undefined);
const PY_MODS = JSON.stringify(PY_SPECS.map((s) => s.mod!));
const POSIX_OK = new Set([
    "/usr/bin",
    "/bin",
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/local/bin",
]);
const WIN_PROGRAMS = "C:\\Program Files";
const WIN_INSTALL =
    /^c:\\program files(?: \(x86\))?\\(?:nodejs|git(?:\\usr)?\\bin|python\d+|imagemagick-[\w.-]+|ffmpeg\\bin)$/iu;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const WIN_SHIM = /[/\\]microsoft[/\\]windowsapps(?:[/\\]|$)/i;
const WIN_CONVERT = /[/\\]windows[/\\]system32[/\\]convert(?:\.exe)?$/i;
const WIN_GITBASH = /[/\\]git[/\\](?:usr[/\\])?bin[/\\]bash(?:\.exe)?$/i;
const MAC_PY_FW = /^\/Library\/Frameworks\/Python\.framework\/Versions\/[^/]+\/bin$/u;

export const PY_PROBE_CODE = `import importlib.util,sys;m=${PY_MODS};print(f'{sys.version_info[0]}.{sys.version_info[1]}');print(','.join(f'{n}:{1 if importlib.util.find_spec(n) else 0}' for n in m))`;

const cleanToken = (text: string, limit: number) =>
    /^[\w.-]+$/u.test(text) ? text.slice(0, limit) : "unknown";

export function parsePyProbe(stdout: string) {
    const [first = "", second = ""] = stdout.trim().split(/\r?\n/u);
    const modules = new Map(second.split(",").map((pair) => pair.split(":") as [string, string]));

    if (
        /^\d{1,3}\.\d{1,3}$/u.test(first) &&
        PY_SPECS.every(({ mod }) => /^[01]$/u.test(modules.get(mod!) ?? ""))
    ) {
        return { version: first, modules };
    }

    return undefined;
}

export function mapPyItems(mods: Map<string, string> | undefined, fail: string): EssentialItem[] {
    return PY_SPECS.map(({ id, mod }) => {
        const scope = "base-python";

        if (!mods) {
            return { id, scope, status: "unknown", reason: fail };
        }

        if (mods.get(mod!) === "1") {
            return { id, scope, status: "available" };
        }

        return { id, scope, status: "missing", reason: "not-in-base-python" };
    });
}

type ImageMagickProbe = { cmd: string; stdout: string; reason?: string };

export function imageMagickItem(probes: ImageMagickProbe[]): EssentialItem {
    const verified = probes.flatMap(({ cmd, stdout }) => {
        const major = /^Version: ImageMagick ([67])\./mu.exec(stdout)?.[1];

        return major === (cmd === "magick" ? "7" : "6") ? [{ cmd, major }] : [];
    });
    const version = verified[0]?.major;

    if (!version) {
        const reason = probes.find((probe) => probe.reason)?.reason ?? "probe-failed";

        return { id: "imagemagick", status: failedStatus(reason), reason };
    }

    return {
        id: "imagemagick",
        version,
        status: "available",
        scope: "base",
        commands: verified.filter((p) => p.major === version).map((p) => p.cmd),
    };
}

function isTrustedDir(dir: string, plat: NodeJS.Platform): boolean {
    if (plat === "win32") {
        return WIN_INSTALL.test(win32.normalize(dir).replace(/\\+$/u, ""));
    }

    const normalized = posix.normalize(dir).replace(/\/+$/u, "");

    return POSIX_OK.has(normalized) || (plat === "darwin" && MAC_PY_FW.test(normalized));
}

const MACH_O = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf]);

function nativeExecutable(path: string, platform: NodeJS.Platform): boolean {
    const fd = openSync(path, "r");

    try {
        const bytes = Buffer.alloc(4);

        if (readSync(fd, bytes) !== bytes.length) {
            return false;
        }

        if (platform === "win32") {
            return bytes.readUInt16BE() === 0x4d5a;
        }

        const magic = bytes.readUInt32BE();

        return platform === "darwin" ? MACH_O.has(magic) : magic === 0x7f454c46;
    } finally {
        closeSync(fd);
    }
}

// A PATH entry locates a candidate, but cannot authorize executing it or a symlink target.
function executableForProbe(file: string, plat: NodeJS.Platform): string | undefined {
    try {
        const path = realpathSync.native(file);
        const parent = plat === "win32" ? win32.dirname(path) : dirname(path);

        if (!isTrustedDir(parent, plat)) {
            return undefined;
        }

        if (plat === "win32") {
            return path.toLowerCase().endsWith(".exe") && nativeExecutable(path, plat)
                ? path
                : undefined;
        }

        for (let entry = path; entry !== "/"; entry = dirname(entry)) {
            const st = statSync(entry);

            if (st.uid !== 0 || (st.mode & 0o022) !== 0) {
                return undefined;
            }
        }

        return nativeExecutable(path, plat) ? path : undefined;
    } catch {
        return undefined;
    }
}

function errReason(e: { killed?: boolean; signal?: unknown; code?: unknown }) {
    if (e.killed || e.signal === "SIGTERM" || e.code === "ETIMEDOUT") {
        return "timeout" as const;
    }

    if (e.code === "EACCES" || e.code === "EPERM") {
        return "no-access" as const;
    }

    return "probe-failed" as const;
}

function runProbe(file: string, args: readonly string[], timeout: number): Promise<ProbeResult> {
    const path = executableForProbe(file, process.platform);

    if (!path) {
        return Promise.resolve({ ok: false, stdout: "", reason: "no-access" });
    }

    const windows = process.platform === "win32";
    const cwd = windows ? "C:\\Windows\\System32" : "/";
    const env = windows
        ? { SystemRoot: "C:\\Windows", Path: cwd }
        : { PATH: "/usr/bin:/bin", LANG: "C" };

    return new Promise((resolve) => {
        execFile(
            path,
            [...args],
            { timeout, maxBuffer: 8192, windowsHide: true, cwd, env, killSignal: "SIGKILL" },
            (error, stdout) => {
                resolve(
                    error
                        ? { ok: false, stdout: "", reason: errReason(error) }
                        : { ok: true, stdout },
                );
            },
        );
    });
}

const defaultFind: NonNullable<HostProbeOptions["find"]> = (n, dirs, plat) =>
    findExecutable(n, [...dirs]) ??
    (plat === "win32" ? findExecutable(`${n}.cmd`, [...dirs]) : undefined);

const WIN_GIT_DIRS = [`${WIN_PROGRAMS}\\Git\\bin`, `${WIN_PROGRAMS}\\Git\\usr\\bin`];

function makeCtx(o: HostProbeOptions) {
    const env = o.env ?? process.env;
    const plat = o.platform ?? process.platform;
    const dirs = (env.PATH ?? env.Path ?? "")
        .split(plat === "win32" ? ";" : delimiter)
        .slice(0, 64)
        .filter((dir) => (plat === "win32" ? /^[A-Za-z]:[/\\]/u.test(dir) : posix.isAbsolute(dir)));
    const exec = o.exec ?? runProbe;
    const ms = o.timeoutMs ?? 2500;
    let clt: Promise<boolean> | undefined;

    return {
        plat,
        dirs,
        ms,
        exec,
        find: o.find ?? defaultFind,
        clt: () => (clt ??= exec("/usr/bin/xcode-select", ["-p"], ms).then((r) => r.ok)),
    };
}

type Ctx = ReturnType<typeof makeCtx>;

function resolveShell(b: Ctx, cfg: HostProbeOptions["shellConfig"]) {
    if (cfg) {
        if (cfg.commandTransport === "stdin") {
            return "none";
        }

        if (b.plat === "win32") {
            return WIN_GITBASH.test(cfg.shell) ? "git-bash" : "unknown";
        }

        const name = basename(cfg.shell);

        return SHELLS.has(name) ? name : "unknown";
    }

    if (b.plat === "win32") {
        return b.find("bash", WIN_GIT_DIRS, b.plat) ? "git-bash" : "unknown";
    }

    return b.find("bash", ["/bin", "/usr/bin"], b.plat) ? "bash" : "unknown";
}

async function findCmd(b: Ctx, cmd: string) {
    for (const dir of b.dirs) {
        const hit = b.find(cmd, [dir], b.plat);

        if (!hit) {
            continue;
        }

        if (b.plat === "win32" && cmd === "convert" && WIN_CONVERT.test(hit)) {
            return {};
        }

        if (!isTrustedDir(dir, b.plat)) {
            return {
                unk: b.plat === "win32" && WIN_SHIM.test(hit) ? "shim-skipped" : "untrusted-origin",
            };
        }

        const stub = b.plat === "darwin" && (hit === "/usr/bin/git" || hit === "/usr/bin/python3");

        if (stub && !(await b.clt())) {
            return { unk: "mac-clt-stub" };
        }

        return { path: hit };
    }

    return {};
}

async function probePython(b: Ctx, match: { cmd: string; path: string }): Promise<EssentialItem[]> {
    const result = await b.exec(match.path, ["-IB", "-c", PY_PROBE_CODE], b.ms);
    const py = result.ok ? parsePyProbe(result.stdout) : undefined;
    const reason = result.reason ?? "probe-failed";
    const python: EssentialItem = {
        id: "python",
        commands: [match.cmd],
        scope: "base",
        status: "available",
        version: py?.version,
    };

    if (!py) {
        python.status = failedStatus(reason);
        python.reason = reason;
    }

    return [python, ...mapPyItems(py?.modules, reason)];
}

const failedStatus = (reason: string): EssentialStatus =>
    reason === "no-access" ? "no_access" : "unknown";

async function probeSpec(b: Ctx, spec: Spec): Promise<EssentialItem[]> {
    const res = await Promise.all(
        spec.cmds!.map(async (cmd) => ({ cmd, ...(await findCmd(b, cmd)) })),
    );
    const hits = res.filter((r): r is { cmd: string; path: string } => Boolean(r.path));
    const unk = res.find((r) => r.unk)?.unk;

    if (!hits.length) {
        const reason = unk ?? "not-in-path";
        const head: EssentialItem = { id: spec.id, status: unk ? "unknown" : "missing", reason };

        return spec.id === "python"
            ? [head, ...mapPyItems(undefined, unk ?? "no-base-python")]
            : [head];
    }

    if (spec.id === "imagemagick") {
        const probes = await Promise.all(
            hits.map(async ({ cmd, path }) => {
                const result = await b.exec(path, ["--version"], b.ms);

                return { cmd, stdout: result.stdout, reason: result.reason };
            }),
        );

        return [imageMagickItem(probes)];
    }

    if (spec.id === "python") {
        return probePython(b, hits[0]!);
    }

    return [
        { id: spec.id, status: "available", scope: "base", commands: hits.map(({ cmd }) => cmd) },
    ];
}

export async function probeHostEssentials(o: HostProbeOptions = {}): Promise<EssentialsSnapshot> {
    const start = performance.now();
    const ctx = makeCtx(o);
    const probed = await Promise.all(
        ESSENTIALS_CATALOG.filter((s) => s.cmds).map((s) => probeSpec(ctx, s)),
    );

    return {
        target: "host",
        os: ctx.plat,
        arch: cleanToken(o.arch ?? process.arch, 16),
        shell: resolveShell(ctx, o.shellConfig),
        items: probed.flat(),
        measuredMs: Math.round(performance.now() - start),
    };
}

function fmtItem(spec: Spec, item: EssentialItem | undefined): string | undefined {
    if (item?.status !== "available") {
        return undefined;
    }

    const version = item.version && cleanToken(item.version, 8);
    const commands = spec.cmds?.filter((name) => item.commands?.includes(name)) ?? [];

    switch (spec.id) {
        case "imagemagick":
            return version ? `IM${version}: ${commands.join(", ")}` : undefined;
        case "poppler":
            return commands.length === 3 ? spec.dist : commands.join(", ");
        default:
            return version ? `${spec.dist} ${version}` : (spec.mod ?? spec.dist);
    }
}

const pick = (specs: readonly Spec[], m: Map<string, EssentialItem>, st: EssentialStatus) =>
    specs.filter((s) => m.get(s.id)?.status === st).map((s) => s.mod ?? s.dist);
const seg = (k: string, v: string[]) => (v.length ? [`${k}: ${v.join(", ")}`] : []);

function fmtBody(target: EssentialTarget, m: Map<string, EssentialItem>): string[] {
    if (target === "computer") {
        const variants = ESSENTIALS_CATALOG.filter(
            ({ id }) => id === "python" || id === "imagemagick",
        ).flatMap((spec) => (m.get(spec.id)?.version ? (fmtItem(spec, m.get(spec.id)) ?? []) : []));
        const add = pick(
            PY_SPECS.filter((s) => !s.cBase),
            m,
            "available",
        );

        return [...variants, ...seg("in base Python", add)];
    }

    return seg(
        "present",
        ESSENTIALS_CATALOG.flatMap((s) => fmtItem(s, m.get(s.id)) || []),
    );
}

/** Compact, sanitized summary for `environment` (<=100 tokens target). */
export function formatEssentialsSummary(snapshot: EssentialsSnapshot): string {
    const m = new Map(snapshot.items.map((it) => [it.id, it]));
    const head = `${snapshot.target} ${cleanToken(snapshot.os, 16)}/${cleanToken(snapshot.arch, 16)} (${cleanToken(snapshot.shell, 16)})`;
    const parts = [
        head,
        ...fmtBody(snapshot.target, m),
        ...seg("not in base Python", pick(PY_SPECS, m, "missing")),
    ];

    return `Runtime tools: ${parts.join(" · ")}. Use present tools; for missing Python packages use venv or uv run --with.`;
}
