import { HttpError } from "../../runtime/errors.ts";

export const PACKAGE_KINDS = ["apt", "npm", "python"] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];
export type ImagePackages = Record<PackageKind, string[]>;
export type PackageDraft = ImagePackages & { revision: number };
export const EMPTY_PACKAGES: ImagePackages = { apt: [], npm: [], python: [] };
export const PACKAGE_REQUEST_BYTES = 4096;

const formats = {
    apt: /^([a-z0-9][a-z0-9.+-]*)(?:=([0-9][a-zA-Z0-9.+:~_-]*))?$/,
    npm: /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?))?$/,
    python: /^([a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?)(?:==(\d[a-zA-Z0-9.!+_-]*))?$/,
};
const separators = { apt: "=", npm: "@", python: "==" };

function invalid(kind: PackageKind): never {
    throw new HttpError(
        400,
        `Invalid ${kind} package. Use a public package name or an exact version (120 bytes max).`,
    );
}

function packageList(kind: PackageKind, entries: unknown[]): string[] {
    const names = new Map<string, string>();

    for (const entry of entries) {
        if (typeof entry !== "string" || Buffer.byteLength(entry) > 120) {
            invalid(kind);
        }

        const match = formats[kind].exec(entry.trim());
        const raw = match?.[1];

        if (!raw || (kind === "apt" && raw.endsWith("-"))) {
            invalid(kind);
        }

        const name = kind === "python" ? raw.toLowerCase().replace(/[._-]+/g, "-") : raw;
        const version = match[2] ?? "";
        const previous = names.get(name);

        if (previous !== undefined && previous !== version) {
            throw new HttpError(400, `Conflicting versions in the ${kind} package list.`);
        }

        names.set(name, version);
    }

    return [...names]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, version]) => (version ? `${name}${separators[kind]}${version}` : name));
}

export function imagePackages(values: Record<string, unknown>): ImagePackages {
    const lists: ImagePackages = { apt: [], npm: [], python: [] };
    let count = 0;

    for (const kind of PACKAGE_KINDS) {
        const entries = values[kind];

        if (!Array.isArray(entries) || (count += entries.length) > 24) {
            throw new HttpError(
                400,
                "Send apt, npm and Python lists, with at most 24 entries total.",
            );
        }

        lists[kind] = packageList(kind, entries);
    }

    return lists;
}
