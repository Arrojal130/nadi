import { createHash } from "node:crypto";
import { constants, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { open, opendir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { HttpError } from "../../runtime/errors.ts";
import { canonicalHostPath, hostRealpath } from "../../runtime/paths.ts";

export type ComputerBind = { source: string; target: string; mode: "ro" | "rw" };
export type BindSettings = { revision: number; binds: ComputerBind[]; scanLimit?: number };
export type BindPaths = { home: string; dataDir: string };
export type BindMount = { Type: string; Source?: string; Destination: string; RW: boolean };
export type BindEdit = {
    revision?: unknown;
    binds?: unknown;
    confirmedWritable?: unknown;
    scanLimit?: unknown;
};

export const MANAGED_WORKSPACE_TARGET = "/nadi";
export const RETIRED_WORKSPACE_TARGET = "/mnt/agents-workspaces";

// A named pipe on another machine is not local, even though it also uses npipe://.
export const LOCAL_DESKTOP_ENDPOINT =
    /^(?:unix:\/\/\/[^/\\\r\n][^\\\r\n]*|npipe:\/\/\/\/\.\/pipe\/[^/\\\r\n]+)$/i;

const MAX_BINDS = 16;
const DEFAULT_SCAN_LIMIT = 1_000_000;
const MAX_SCAN_LIMIT = 10_000_000;
const SCAN_TIMEOUT_MS = 60_000;
const ALLOWED_TARGETS = ["/opt", "/mnt", "/srv"];
const RESERVED_TARGETS = ["/opt/pi-env", "/opt/nadi", "/opt/noid", MANAGED_WORKSPACE_TARGET];

export const PROTECTED = [
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/var/run",
    "/boot",
    "/etc",
    "/var/lib/docker",
];
const DELIMITERS = /[\p{Cc},:]/u;

export const BINDS_UNAVAILABLE = "Folder binds are unavailable for this Docker engine";

function refused(message: string): never {
    throw new HttpError(400, message);
}

export function isRetiredWorkspaceTarget(target: string): boolean {
    const clean = normalized(target);

    return clean === RETIRED_WORKSPACE_TARGET || below(clean, RETIRED_WORKSPACE_TARGET);
}

export function folderScanLimit(value: unknown = DEFAULT_SCAN_LIMIT): number {
    if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > MAX_SCAN_LIMIT
    ) {
        refused(`Folder scan limit must be a whole number from 1 to ${MAX_SCAN_LIMIT}.`);
    }

    return value;
}

function below(path: string, root: string): boolean {
    return path !== root && path.startsWith(root === "/" ? root : `${root}/`);
}

function contains(root: string, path: string): boolean {
    return root === path || below(path, root);
}

function absolute(value: unknown, field: string): string {
    if (typeof value !== "string" || !value.startsWith("/") || DELIMITERS.test(value)) {
        refused(`${field} must be an absolute path without commas, colons or control characters.`);
    }

    return value;
}

function normalized(path: string): string {
    return posix.normalize(path).replace(/\/$/, "") || "/";
}

function bindRow(value: unknown, allowRetired = false): ComputerBind {
    const row = value as Partial<ComputerBind> | null;
    const source = absolute(row?.source, "Source");
    const target = normalized(absolute(row?.target, "Target"));
    const mode = row?.mode === undefined ? "ro" : row.mode;

    if (source.split("/").includes("..")) {
        refused("Source paths must not contain .. components.");
    }

    if (mode !== "ro" && mode !== "rw") {
        refused("Folder access must be read-only or read-write.");
    }

    if (!allowRetired && isRetiredWorkspaceTarget(target)) {
        refused(
            `${RETIRED_WORKSPACE_TARGET} is retired; Computer bots now use ~/Nadi/computer mounted at ${MANAGED_WORKSPACE_TARGET} automatically.`,
        );
    }

    if (
        !ALLOWED_TARGETS.some((root) => below(target, root)) ||
        RESERVED_TARGETS.some((path) => contains(path, target))
    ) {
        refused(
            `Target ${target} must be a subfolder of /opt, /mnt or /srv, outside Nadi's runtime.`,
        );
    }

    return { source, target, mode };
}

/** mountinfo escapes whitespace and backslashes as octal; paths use the reader's mount namespace. */
export function mountPoints(info: string): string[] {
    return info
        .trimEnd()
        .split("\n")
        .map((line) => {
            const path = line.split(" ")[4];

            if (!path?.startsWith("/")) {
                refused("Could not check the host's mount points.");
            }

            return path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
                String.fromCharCode(parseInt(octal, 8)),
            );
        });
}

export function requireNoSubmount(source: string, mounts: readonly string[]): void {
    if (mounts.some((mount) => below(mount, source))) {
        refused(`Source folder contains a mounted filesystem: ${source}`);
    }
}

async function folderSource(
    source: string,
    home: string,
    protectedPaths: string[],
): Promise<string> {
    const resolved = await realpath(source).catch(() =>
        refused(`Source folder does not exist or cannot be read: ${source}`),
    );
    const canonical = absolute(resolved, "Source");

    if (
        contains(canonical, home) ||
        protectedPaths.some((path) => contains(path, canonical) || contains(canonical, path))
    ) {
        refused(`Refused source folder: ${source}`);
    }

    if (!(await stat(canonical)).isDirectory()) {
        refused(`Source is not a folder: ${source}`);
    }

    return canonical;
}

/** A bounded walk through held directory descriptors; opening children never follows a symlink. */
async function checkSockets(root: string, limit: number, signal: AbortSignal): Promise<void> {
    let entries = 0;

    async function walk(path: string, depth: number): Promise<void> {
        signal.throwIfAborted();

        if (depth > 32) {
            refused(`Source folder is too deep to check: ${root}`);
        }

        const fd = await open(
            path,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );

        try {
            const dirPath = `/proc/self/fd/${fd.fd}`;

            for await (const entry of await opendir(dirPath, { bufferSize: 256 })) {
                signal.throwIfAborted();

                if (++entries > limit) {
                    refused(
                        `Folder scan limit of ${limit} entries exceeded: ${root}. Raise it in Settings → Computer, or choose a smaller folder.`,
                    );
                }

                if (entry.isSocket()) {
                    refused(`Socket found in source folder: ${root}`);
                }

                if (entry.isDirectory()) {
                    await walk(`${dirPath}/${entry.name}`, depth + 1);
                }
            }
        } finally {
            await fd.close();
        }
    }

    await walk(root, 0);
}

async function scanSources(
    binds: ComputerBind[],
    paths: BindPaths,
    limit: number,
    signal: AbortSignal,
) {
    const mounts = () =>
        readFile("/proc/self/mountinfo", { encoding: "utf8", signal }).then(mountPoints);
    const before = await mounts();
    const home = await realpath(paths.home);
    const aliases = [
        `${home}/.docker`,
        `${home}/.nadi`,
        `${home}/.noid`,
        `${home}/Nadi`,
        `${home}/Nadi/computer`,
    ];
    const protectedPaths = [...PROTECTED, ...aliases, await realpath(paths.dataDir)];

    for (const path of aliases) {
        protectedPaths.push(
            await realpath(path).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") {
                    throw error;
                }

                return path;
            }),
        );
    }

    for (const bind of binds) {
        signal.throwIfAborted();
        bind.source = await folderSource(bind.source, home, protectedPaths);
        requireNoSubmount(bind.source, before);
        await checkSockets(bind.source, limit, signal);
    }

    const after = await mounts();

    for (const { source } of binds) {
        requireNoSubmount(source, after);
    }
}

/** The same checks protect saved edits and the exact snapshot handed to Docker. */
export async function validateBinds(
    rows: unknown,
    paths: BindPaths,
    limit = DEFAULT_SCAN_LIMIT,
    options: { allowRetired?: boolean } = {},
): Promise<ComputerBind[]> {
    if (!Array.isArray(rows) || rows.length > MAX_BINDS) {
        refused(`Choose up to ${MAX_BINDS} host folders.`);
    }

    const binds = rows.map((row) => bindRow(row, options.allowRetired === true));

    if (
        binds.some(({ target }, index) =>
            binds
                .slice(0, index)
                .some((other) => contains(target, other.target) || below(target, other.target)),
        )
    ) {
        refused("Folder targets must not be duplicates or inside one another.");
    }

    if (!binds.length) {
        return binds;
    }

    const signal = AbortSignal.timeout(SCAN_TIMEOUT_MS);

    try {
        await Promise.race([
            scanSources(binds, paths, limit, signal),
            new Promise((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            ),
        ]);
    } catch (error) {
        if (error instanceof HttpError) {
            throw error;
        }

        if (signal.aborted) {
            refused("Checking the source folders took too long. Choose smaller dedicated folders.");
        }

        refused(
            "Could not check the source folders. Check that they are readable and still exist.",
        );
    }

    return binds;
}

function configRevision(file: string) {
    const stat = statSync(file, { throwIfNoEntry: false });

    return stat === undefined ? null : [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size];
}

/** Docker CLI routing can change outside the server. Stat config metadata only, never read credentials. */
export function bindEngineSettings(context = "default"): string | undefined {
    const { DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST } = process.env;
    const config = DOCKER_CONFIG || join(homedir(), ".docker");

    try {
        const meta =
            context === "default"
                ? null
                : configRevision(
                      join(
                          config,
                          "contexts",
                          "meta",
                          createHash("sha256").update(context).digest("hex"),
                          "meta.json",
                      ),
                  );

        return JSON.stringify([
            config,
            DOCKER_CONTEXT,
            DOCKER_HOST,
            configRevision(join(config, "config.json")),
            meta,
        ]);
    } catch {
        return undefined;
    }
}

function hostPathMod(platform: NodeJS.Platform) {
    return platform === "win32" ? win32 : posix;
}

/** Case-folding key for managed `/nadi/...` paths on case-insensitive Host filesystems (Windows, macOS). */
export function managedPathKey(path: string, platform: NodeJS.Platform = process.platform): string {
    return platform === "win32" || platform === "darwin" ? path.toLowerCase() : path;
}

export function sameHostPath(
    left: string,
    right: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    return hostPathMod(platform).relative(left, right) === "";
}

export function hostContains(
    root: string,
    candidate: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    const mod = hostPathMod(platform);
    const rel = mod.relative(root, candidate);

    return rel === "" || (!mod.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${mod.sep}`));
}

export function hostPathsOverlap(
    left: string,
    right: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    return hostContains(left, right, platform) || hostContains(right, left, platform);
}

/**
 * Convert a Host path at or inside `hostRoot` (`~/Nadi/computer`) to its POSIX container path
 * (`/nadi/...`), or return `""` when outside `hostRoot`.
 */
export function hostWorkspaceToComputerPath(
    hostPath: string,
    hostRoot: string,
    platform: NodeJS.Platform = process.platform,
): string {
    if (!hostPath || !hostRoot) {
        return "";
    }

    const mod = hostPathMod(platform);
    const rel = mod.relative(hostRoot, hostPath);

    if (rel === "") {
        return MANAGED_WORKSPACE_TARGET;
    }

    if (mod.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${mod.sep}`)) {
        return "";
    }

    const segments = rel.split(/[\\/]+/).filter(Boolean);

    return posix.join(MANAGED_WORKSPACE_TARGET, ...segments);
}

function canonicalWindowsDrivePath(raw: string): string | undefined {
    const trimmed = raw.trim();

    if (trimmed === "") {
        return undefined;
    }

    const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
    let drive: string;
    let rest: string;
    const vmMatch = /^(?:\/run\/desktop\/mnt\/host|\/host_mnt)\/([a-zA-Z])(\/.*)?$/.exec(stripped);

    if (vmMatch) {
        drive = vmMatch[1]!.toLowerCase();
        rest = vmMatch[2] ?? "";
    } else {
        const winMatch = /^([a-zA-Z]):([\\/].*)?$/.exec(stripped);

        if (!winMatch) {
            return undefined;
        }

        drive = winMatch[1]!.toLowerCase();
        rest = (winMatch[2] ?? "").replaceAll("\\", "/");
    }

    const cleanRest = rest.replace(/\/+$/, "");

    if (cleanRest === "") {
        return `${drive}:/`;
    }

    const parts = cleanRest.slice(1).split("/");

    if (parts.some((part) => part === "" || part === "." || part === "..")) {
        return undefined;
    }

    return `${drive}:/${parts.join("/")}`.toLowerCase();
}

function canonicalPosixSource(raw: string, darwin: boolean): string | undefined {
    const trimmed = raw.trim();

    if (!trimmed.startsWith("/") || trimmed.includes("\\")) {
        return undefined;
    }

    let path = trimmed.replace(/\/+$/, "") || "/";
    const rawParts = path === "/" ? [] : path.slice(1).split("/");

    if (rawParts.some((part) => part === "" || part === "." || part === "..")) {
        return undefined;
    }

    if (darwin) {
        if (path.startsWith("/host_mnt/")) {
            path = path.slice("/host_mnt".length);
        }

        path = path.replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, "/$1");
    }

    return path;
}

/**
 * Check whether Docker's `.Mounts[].Source` refers to the exact expected native Host path for `/nadi`,
 * accounting for Docker Desktop VM path rewriting on Windows and macOS without accepting traversal.
 */
export function matchesManagedSource(
    rawSource: string,
    expectedHostSource: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    if (!rawSource || !expectedHostSource) {
        return false;
    }

    if (platform === "win32") {
        const left = canonicalWindowsDrivePath(rawSource);
        const right = canonicalWindowsDrivePath(expectedHostSource);

        return left !== undefined && right !== undefined && left === right;
    }

    const darwin = platform === "darwin";
    const left = canonicalPosixSource(rawSource, darwin);
    const right = canonicalPosixSource(expectedHostSource, darwin);

    return left !== undefined && right !== undefined && left === right;
}

export function normalizeMountedBindSource(
    rawSource: string,
    target: string,
    expectedHostSource: string | undefined,
    platform: NodeJS.Platform = process.platform,
): string {
    if (
        target === MANAGED_WORKSPACE_TARGET &&
        expectedHostSource !== undefined &&
        matchesManagedSource(rawSource, expectedHostSource, platform)
    ) {
        return expectedHostSource;
    }

    return rawSource;
}

export async function localBindEngine(
    docker: (args: readonly string[]) => Promise<string>,
    remote: boolean,
    platform: NodeJS.Platform = process.platform,
) {
    if (remote || platform !== "linux") {
        return undefined;
    }

    try {
        const routing = bindEngineSettings();
        const [endpoint, context] = (
            await docker([
                "context",
                "inspect",
                "--format",
                '{{(index .Endpoints "docker").Host}} {{.Name}}',
            ])
        ).split(" ");
        const local = /^unix:\/\/\/(?:var\/)?run\/docker\.sock$/;

        if (
            endpoint === undefined ||
            !local.test(endpoint) ||
            (process.env.DOCKER_HOST && !local.test(process.env.DOCKER_HOST))
        ) {
            return undefined;
        }

        const settings = bindEngineSettings(context);
        const [os, security] = JSON.parse(
            await docker([
                "info",
                "--format",
                "[{{json .OperatingSystem}},{{json .SecurityOptions}}]",
            ]),
        ) as [string, string[]];

        if (
            routing !== bindEngineSettings() ||
            settings !== bindEngineSettings(context) ||
            /docker desktop/i.test(os) ||
            security.some((option) => option.startsWith("name=rootless"))
        ) {
            return undefined;
        }

        return { relabel: security.includes("name=selinux"), context, settings };
    } catch {
        return undefined;
    }
}

export type ManagedWorkspaceEngine =
    | { kind: "linux"; relabel: boolean; context: string | undefined; settings: string | undefined }
    | { kind: "desktop"; relabel: false; context: string; settings: string | undefined };

/**
 * Engine eligibility for the automatic managed `~/Nadi/computer` -> `/nadi` bind:
 * native rootful Linux Docker OR local macOS/Windows Docker Desktop in Linux containers mode.
 * Explicitly excludes WSL (`platform === "linux"` talking to Docker Desktop), remote hosts, and rootless engines.
 */
export async function managedWorkspaceEngine(
    docker: (args: readonly string[]) => Promise<string>,
    remote: boolean,
    platform: NodeJS.Platform = process.platform,
): Promise<ManagedWorkspaceEngine | undefined> {
    if (platform === "linux") {
        const engine = await localBindEngine(docker, remote, platform);

        return engine === undefined ? undefined : { kind: "linux", ...engine };
    }

    if (remote || (platform !== "darwin" && platform !== "win32")) {
        return undefined;
    }

    const host = process.env.DOCKER_HOST;

    if (host && !LOCAL_DESKTOP_ENDPOINT.test(host)) {
        return undefined;
    }

    try {
        const routing = bindEngineSettings();
        const [endpoint, context] = JSON.parse(
            await docker([
                "context",
                "inspect",
                "--format",
                '[{{json (index .Endpoints "docker").Host}},{{json .Name}}]',
            ]),
        ) as [string, string];

        if (typeof endpoint !== "string" || !LOCAL_DESKTOP_ENDPOINT.test(endpoint)) {
            return undefined;
        }

        const contextName = typeof context === "string" && context !== "" ? context : "default";
        const settings = bindEngineSettings(contextName);
        const [os, type, security] = JSON.parse(
            await docker([
                "info",
                "--format",
                "[{{json .OperatingSystem}},{{json .OSType}},{{json .SecurityOptions}}]",
            ]),
        ) as [string, string, string[] | null];

        if (
            routing !== bindEngineSettings() ||
            settings !== bindEngineSettings(contextName) ||
            os !== "Docker Desktop" ||
            type !== "linux" ||
            (security !== null && security.some((option) => option.startsWith("name=rootless")))
        ) {
            return undefined;
        }

        return { kind: "desktop", relabel: false, context: contextName, settings };
    } catch {
        return undefined;
    }
}

export function mountedBinds(
    mounts: readonly BindMount[],
    expectedManagedSource?: string,
    platform: NodeJS.Platform = process.platform,
): ComputerBind[] {
    return mounts
        .filter((mount) => mount.Type === "bind")
        .map((mount) => ({
            source: normalizeMountedBindSource(
                mount.Source ?? "",
                mount.Destination,
                expectedManagedSource,
                platform,
            ),
            target: mount.Destination,
            mode: mount.RW ? "rw" : "ro",
        }));
}

export function bindKey(binds: readonly ComputerBind[]): string {
    return JSON.stringify(binds.map(({ source, target, mode }) => [target, source, mode]).sort());
}

/**
 * Container bind-manifest digest. On Windows, lowercase the managed `/nadi` source so case-only
 * renames of `~/Nadi/computer` keep the same digest without altering the native path returned to callers.
 */
export function bindDigest(
    binds: readonly ComputerBind[],
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    if (!binds.length) {
        return undefined;
    }

    const canonical =
        platform === "win32"
            ? binds.map((bind) =>
                  bind.target === MANAGED_WORKSPACE_TARGET
                      ? { ...bind, source: bind.source.toLowerCase() }
                      : bind,
              )
            : binds;

    return createHash("sha256").update(bindKey(canonical)).digest("hex");
}

export function confirmWritable(rows: unknown, binds: ComputerBind[], confirmed: unknown): void {
    const entered = rows as { source: string }[];

    for (const [index, bind] of binds.entries()) {
        if (
            bind.mode === "rw" &&
            (!Array.isArray(confirmed) || !confirmed.includes(entered[index]!.source))
        ) {
            refused(`Confirm that every computer bot can change files in ${bind.source}.`);
        }
    }
}

/** Replacement attaches the exact existing source without `-v` auto-creation or SELinux relabeling. */
export function existingBindArgs(binds: readonly ComputerBind[]): string[] {
    const csv = (field: string) => `"${field.replaceAll('"', '""')}"`;

    return binds.flatMap(({ source, target, mode }) => [
        "--mount",
        [
            "type=bind",
            csv(`source=${source}`),
            csv(`target=${target}`),
            ...(mode === "ro" ? ["readonly"] : []),
        ].join(","),
    ]);
}

export function bindMountArg({ source, target, mode }: ComputerBind): string[] {
    const field = (value: string) =>
        /[",]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

    return [
        "--mount",
        [
            "type=bind",
            field(`source=${source}`),
            field(`target=${target}`),
            ...(mode === "ro" ? ["readonly"] : []),
        ].join(","),
    ];
}

export function volumeArgs(binds: readonly ComputerBind[], relabel: boolean): string[] {
    return binds.flatMap((bind) => {
        const { source, target, mode } = bind;

        if (!relabel && (target === MANAGED_WORKSPACE_TARGET || source.includes(":"))) {
            return bindMountArg(bind);
        }

        return ["--volume", `${source}:${target}:${mode}${relabel ? ",z" : ""}`];
    });
}

function ensureOwnedRealDirectory(
    dir: string,
    uid: number | undefined,
    platform: NodeJS.Platform,
): void {
    const existing = lstatSync(dir, { throwIfNoEntry: false });

    if (existing === undefined) {
        mkdirSync(dir, { mode: 0o700 });
    }

    const st = lstatSync(dir);

    if (st.isSymbolicLink() || !st.isDirectory()) {
        refused(`Managed Computer workspace folder must be a real directory, not a link: ${dir}`);
    }

    if (!sameHostPath(hostRealpath(dir), dir, platform)) {
        refused(`Managed Computer workspace folder resolves through a link: ${dir}`);
    }

    if (uid !== undefined && st.uid !== uid) {
        refused(`Managed Computer workspace folder is not owned by the current user: ${dir}`);
    }
}

/**
 * Provision and validate `~/Nadi/computer/{bots,shared}` without walking its file tree.
 * Rejects symlinks, wrong ownership, canonical overlap with `dataDir`/protected paths/Host bots,
 * and Linux submounts via `/proc/self/mountinfo` only.
 */
export function ensureManagedWorkspacesDir(
    paths: BindPaths,
    hostBotWorkspaces: readonly string[] = [],
    uid: number | undefined = process.getuid?.(),
    platform: NodeJS.Platform = process.platform,
): string {
    const realHome = hostRealpath(paths.home);

    if (!lstatSync(realHome).isDirectory()) {
        refused(`Home folder is not a directory: ${paths.home}`);
    }

    const nadiRoot = join(realHome, "Nadi");
    const computerDir = join(nadiRoot, "computer");
    const botsDir = join(computerDir, "bots");
    const sharedDir = join(computerDir, "shared");
    const realDataDir = canonicalHostPath(paths.dataDir);
    const aliases = [join(realHome, ".docker"), join(realHome, ".nadi"), join(realHome, ".noid")];
    const protectedPaths = [...(platform === "win32" ? [] : PROTECTED), ...aliases, realDataDir];

    for (const alias of aliases) {
        try {
            protectedPaths.push(hostRealpath(alias));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }
        }
    }

    if (
        hostPathsOverlap(nadiRoot, realDataDir, platform) ||
        hostContains(computerDir, realHome, platform) ||
        protectedPaths.some((p) => hostPathsOverlap(p, computerDir, platform))
    ) {
        refused(`Refused managed Computer workspace folder: ${computerDir}`);
    }

    for (const workspace of hostBotWorkspaces) {
        const canonical = canonicalHostPath(workspace);

        if (
            hostPathsOverlap(computerDir, canonical, platform) ||
            sameHostPath(canonical, nadiRoot, platform)
        ) {
            refused(
                `Managed Computer workspace folder ${computerDir} overlaps Host bot workspace ${workspace}.`,
            );
        }
    }

    for (const dir of [nadiRoot, computerDir, botsDir, sharedDir]) {
        ensureOwnedRealDirectory(dir, platform === "win32" ? undefined : uid, platform);
    }

    if (platform === "linux") {
        const info = readFileSync("/proc/self/mountinfo", "utf8");

        requireNoSubmount(computerDir, mountPoints(info));
    }

    return hostRealpath(computerDir);
}

/** Fast validation for an already-requested or mounted managed `/nadi` bind (no directory walk). */
export function validateManagedWorkspaceBind(
    bind: ComputerBind,
    paths: BindPaths,
    hostBotWorkspaces: readonly string[] = [],
    uid: number | undefined = process.getuid?.(),
    platform: NodeJS.Platform = process.platform,
): ComputerBind {
    if (bind.target !== MANAGED_WORKSPACE_TARGET || bind.mode !== "rw") {
        refused(`Managed Computer workspace must mount read-write at ${MANAGED_WORKSPACE_TARGET}.`);
    }

    const canonical = ensureManagedWorkspacesDir(paths, hostBotWorkspaces, uid, platform);

    if (!matchesManagedSource(bind.source, canonical, platform)) {
        throw new HttpError(
            409,
            "The managed Computer workspace source resolved to a different folder.",
        );
    }

    return { source: canonical, target: MANAGED_WORKSPACE_TARGET, mode: "rw" };
}
