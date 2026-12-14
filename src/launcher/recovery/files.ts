import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    copyFileSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    readlinkSync,
    readdirSync,
    rmdirSync,
    statfsSync,
    symlinkSync,
} from "node:fs";
import { isAbsolute, dirname, join, relative, resolve, sep } from "node:path";

export type Entry =
    | { path: string; kind: "dir" }
    | { path: string; kind: "link"; target: string }
    | { path: string; kind: "file"; bytes: number; sha256: string; executable: boolean };

const has = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export function inside(root: string, path: string): boolean {
    const difference = relative(root, path);

    return (
        difference === "" ||
        (!isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`))
    );
}

export function checkSpace(folder: string, bytes: number): void {
    const { bavail, bsize } = statfsSync(folder, { bigint: true });

    if (bavail * bsize < BigInt(Math.ceil(bytes)) + 16n * 1024n * 1024n) {
        throw new Error(
            `Not enough free space in ${folder} (need ${bytes} bytes plus 16 MiB reserve).`,
        );
    }
}

export function privateDir(path: string): void {
    mkdirSync(path, { mode: 0o700 });

    try {
        secureDirectory(path);
    } catch (error) {
        rmdirSync(path);

        throw error;
    }
}

export function secureDirectory(path: string): void {
    if (process.platform !== "win32") {
        chmodSync(path, 0o700);

        if (
            process.platform === "darwin" &&
            spawnSync("/bin/chmod", ["-N", path], { stdio: "ignore", timeout: 5000 }).status !== 0
        ) {
            throw new Error(
                "Could not remove inherited backup ACLs. Use a private local destination.",
            );
        }

        return;
    }

    const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const options = { encoding: "utf8", timeout: 5000, windowsHide: true } as const;
    const who = spawnSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], options);
    const sid = who.stdout?.match(/\bS-1-[\d-]+\b/)?.[0];

    if (
        !sid ||
        who.status !== 0 ||
        spawnSync(
            join(system, "icacls.exe"),
            [path, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`],
            options,
        ).status !== 0
    ) {
        throw new Error(
            `Could not make ${path} private. Use a Windows destination with ACL support (NTFS).`,
        );
    }
}

export function digest(path: string): string {
    const input = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);

    try {
        for (let bytes; (bytes = readSync(input, buffer)) > 0;) {
            hash.update(buffer.subarray(0, bytes));
        }

        return hash.digest("hex");
    } finally {
        closeSync(input);
    }
}

function infoAt(root: string, path: string, omitted?: string[]): Entry | undefined {
    const file = join(root, path);
    const stat = lstatSync(file);

    if (stat.isDirectory()) {
        return { path, kind: "dir" };
    }

    if (stat.isFile()) {
        return {
            path,
            kind: "file",
            bytes: stat.size,
            sha256: digest(file),
            executable: Boolean(stat.mode & 0o100),
        };
    }

    if (stat.isSymbolicLink() && process.platform !== "win32") {
        const target = readlinkSync(file);

        if (!isAbsolute(target) && inside(root, resolve(dirname(file), target))) {
            return { path, kind: "link", target };
        }
    }

    if (!omitted) {
        throw new Error(`Unexpected link or special file in backup: ${path}`);
    }

    omitted.push(`Data ${path}: external link or special file not copied.`);

    return undefined;
}

function entriesUnder(
    root: string,
    path: string,
    skip: ReadonlySet<string>,
    omitted?: string[],
): Entry[] {
    const entries: Entry[] = [];

    for (const name of readdirSync(join(root, path)).sort()) {
        const key = path ? `${path}/${name}` : name;

        if (skip.has(key)) {
            continue;
        }

        const entry = infoAt(root, key, omitted);

        if (entry) {
            entries.push(entry);

            if (entry.kind === "dir") {
                entries.push(...entriesUnder(root, key, skip, omitted));
            }
        }
    }

    return entries;
}

export function inventory(root: string, skip = new Set<string>(), omitted?: string[]): Entry[] {
    if (!has(root)?.isDirectory()) {
        throw new Error(`Not a regular directory: ${root}`);
    }

    return entriesUnder(root, "", skip, omitted);
}

export function bytesOf(entries: Entry[]): number {
    return entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes : 0), 0);
}

export function writeEntry(source: string, target: string, entry: Entry): void {
    const file = join(target, entry.path);

    switch (entry.kind) {
        case "dir":
            mkdirSync(file, { mode: 0o700 });
            break;
        case "link":
            symlinkSync(entry.target, file);
            break;
        case "file":
            copyFileSync(join(source, entry.path), file, constants.COPYFILE_EXCL);
            chmodSync(file, entry.executable ? 0o700 : 0o600);
            break;
    }
}

export function copyEntries(source: string, target: string, entries: Entry[]): void {
    for (const entry of entries) {
        writeEntry(source, target, entry);
    }
}

export function sameInventory(actual: Entry[], expected: Entry[]): boolean {
    return JSON.stringify(actual) === JSON.stringify(expected);
}
