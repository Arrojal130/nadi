// Eval skill snapshots built from Nadi's host catalogue and a copied .agents/skills layer.
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    createSyntheticSourceInfo,
    parseFrontmatter,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import { formatSkills } from "../prompt.ts";
import { evalError, evalSkillName, protectedInput } from "./shared.ts";
import {
    checkPath,
    excludedInput,
    inside,
    readBounded,
    requireInput,
    type TrialInputs,
} from "./inputs.ts";
import type { TrialConfiguration } from "./template.ts";
import type { LimitReader } from "../../runtime/limits.ts";

const layer = ".agents/skills";
const MAX_BYTES = 64 * 1024 ** 2;
const MAX_FILES = 10_000;
const MAX_DESCRIPTION_CHARS = 2048;
const skillFile = (name: string) => `${layer}/${evalSkillName(name)}/SKILL.md`;

type Package = Skill & { root: string; entry: string; standalone: boolean };
type SourceFile = { source: string; path: string; body: Buffer };

async function packageFor(skill: Skill): Promise<Package> {
    if (protectedInput(skill.filePath)) {
        return evalError("Native skill is in a protected location.");
    }

    // The host catalogue can have a symlinked discovery root. Use only its real package, never links inside it.
    const root = await realpath(dirname(skill.filePath));
    const entry = join(root, relative(dirname(skill.filePath), skill.filePath));

    if (protectedInput(entry)) {
        return evalError("Native skill resolves into a protected location.");
    }

    return { ...skill, root, entry, standalone: !entry.endsWith("/SKILL.md") };
}

function references(path: string, source: string) {
    return [...source.matchAll(/\]\(([^)\s]+)\)|`((?:\.{1,2}\/|\/)[^`\n]+)`/g)].flatMap((match) => {
        const raw = match[1] ?? match[2]!;

        if (/^(?!file:)[a-z][a-z0-9+.-]*:|^#/i.test(raw)) {
            return [];
        }

        try {
            return [
                raw.startsWith("file:")
                    ? fileURLToPath(raw)
                    : resolve(dirname(path), decodeURIComponent(raw.split(/[?#]/)[0]!)),
            ];
        } catch {
            return [];
        }
    });
}

function packageRelativePath(pkg: Package, path: string) {
    const base = [pkg.root, dirname(pkg.filePath)].find((folder) => inside(folder, path));

    return base === undefined ? undefined : relative(base, path);
}

function supportSource(pkg: Package, path: string) {
    if (pkg.standalone) {
        return path === pkg.entry || path === pkg.filePath
            ? { source: pkg.entry, target: skillFile(pkg.name) }
            : undefined;
    }

    const rel = packageRelativePath(pkg, path);

    if (rel !== undefined) {
        return { source: join(pkg.root, rel), target: join(layer, pkg.name, rel) };
    }
}

async function refuseStandaloneSupport(owner: Package, path: string) {
    const rel = owner.standalone ? packageRelativePath(owner, path) : undefined;

    if (rel === undefined) {
        return;
    }

    const source = join(owner.root, rel);

    try {
        await checkPath(source);
        await lstat(source);
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (code === "ENOENT" || code === "ENOTDIR") {
            return;
        }

        throw error;
    }

    evalError(
        `Standalone skill ${owner.name} references a local support path. Move the skill and its supports into a directory package (<name>/SKILL.md).`,
    );
}

async function supportDependencies(
    file: SourceFile,
    owner: Package,
    catalog: Package[],
    writer: TrialInputs,
) {
    const dependencies = new Set<string>();

    paths: for (const path of references(file.source, file.body.toString("utf8"))) {
        for (const pkg of catalog) {
            const support = supportSource(pkg, path);

            if (support) {
                await requireInput(writer.exclusions, support.target, support.source);
                dependencies.add(pkg.name);

                continue paths;
            }
        }

        await refuseStandaloneSupport(owner, path);
    }

    return dependencies;
}

class PackageSnapshot {
    readonly files: SourceFile[] = [];
    readonly #writer: TrialInputs;
    #bytes = 0;

    constructor(writer: TrialInputs) {
        this.#writer = writer;
    }

    async collect(source: string, path: string) {
        if (await excludedInput(this.#writer.exclusions, path, source)) {
            return;
        }

        const stat = await lstat(source);

        if (stat.isDirectory()) {
            for (const name of (await readdir(source)).sort()) {
                await this.collect(join(source, name), join(path, name));
            }

            return;
        }

        if (!stat.isFile() || this.files.length >= MAX_FILES) {
            evalError(
                "Native skill snapshots allow only regular files, up to 10,000 files / 64 MiB.",
            );
        }

        const body = await readBounded(source, MAX_BYTES - this.#bytes);

        this.#bytes += body.length;
        this.files.push({ source, path, body });
    }
}

function relocate(file: SourceFile, packages: readonly Package[]) {
    let text = file.body.toString("utf8");

    for (const pkg of packages) {
        if (pkg.standalone) {
            const destination = relative(dirname(file.path), skillFile(pkg.name));

            for (const path of new Set([pkg.entry, pkg.filePath])) {
                text = text
                    .replaceAll(pathToFileURL(path).href, destination)
                    .replaceAll(path, destination);
            }

            continue;
        }

        const destination = relative(dirname(file.path), join(layer, pkg.name)) || ".";

        for (const prefix of new Set([pkg.root, dirname(pkg.filePath)])) {
            const from = `${prefix}/`;
            const old = relative(dirname(file.source), prefix);

            text = text.replaceAll(pathToFileURL(from).href, `${destination}/`);
            text = text.replaceAll(from, `${destination}/`);

            if (old.startsWith("..")) {
                text = text.replaceAll(`${old}/`, `${destination}/`);
            }
        }
    }

    return Buffer.from(text);
}

async function nativeSkills(
    catalog: Package[],
    selected: string[],
    writer: TrialInputs,
    removed: Set<string>,
) {
    const snapshot = new PackageSnapshot(writer);
    const copied = new Map<string, Package>();
    const wanted = new Set(selected);

    for (const name of wanted) {
        const pkg =
            catalog.find((skill) => skill.name === name) ??
            evalError(`Native skill not found on this host: ${name}.`);
        const from = snapshot.files.length;

        await requireInput(writer.exclusions, skillFile(name), pkg.entry);
        await snapshot.collect(
            pkg.standalone ? pkg.entry : pkg.root,
            pkg.standalone ? skillFile(name) : join(layer, name),
        );
        copied.set(name, pkg);

        for (const file of snapshot.files.slice(from).filter(({ path }) => path.endsWith(".md"))) {
            for (const dependency of await supportDependencies(file, pkg, catalog, writer)) {
                if (removed.has(dependency)) {
                    evalError(`Skill ${name} needs a removed package: ${dependency}.`);
                }

                wanted.add(dependency);
            }
        }
    }

    const packages = [...copied.values()];

    for (const file of snapshot.files) {
        await writer.copy(file.path, {
            source: file.source,
            transform(body) {
                if (!body.equals(file.body)) {
                    evalError("Native skill changed while freezing its supports.");
                }

                return file.path.endsWith(".md") ? relocate(file, packages) : body;
            },
        });
    }

    return packages;
}

export async function skillCatalogue(catalogue: Skill[]) {
    const usable = catalogue.filter(({ filePath, name }) => !protectedInput(filePath) && !!name);
    const settled = await Promise.allSettled(usable.map(packageFor));

    return settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}

type SkillMetadata = Pick<Skill, "description" | "disableModelInvocation">;

function inlineMetadata(body: string): SkillMetadata {
    try {
        const { frontmatter } = parseFrontmatter<Record<string, unknown>>(body);
        const { description } = frontmatter;

        return {
            description: typeof description === "string" ? description.trim() : "",
            disableModelInvocation: frontmatter["disable-model-invocation"] === true,
        };
    } catch {
        // Metadata is optional; the frozen inline file keeps its original bytes.
        return { description: "", disableModelInvocation: false };
    }
}

function frozenSkill(name: string, metadata: SkillMetadata): Skill {
    const filePath = skillFile(name);

    return {
        name,
        filePath,
        baseDir: dirname(filePath),
        sourceInfo: createSyntheticSourceInfo(filePath, { source: "eval" }),
        description: metadata.description.trim().slice(0, MAX_DESCRIPTION_CHARS),
        disableModelInvocation: metadata.disableModelInvocation,
    };
}

type SkillSelection = {
    inherited: string[];
    included: string[];
    preload: string[];
    edits: TrialConfiguration["skills"];
    limit: LimitReader;
};

export async function snapshotSkills(
    catalogue: Package[],
    writer: TrialInputs,
    selection: SkillSelection,
) {
    const { inherited, included, preload, edits } = selection;
    const inline = { ...edits?.replace, ...edits?.add };
    const removed = new Set(edits?.remove ?? []);
    const names = [...new Set([...inherited, ...included, ...preload])].filter(
        (name) => !removed.has(name) && !Object.hasOwn(inline, name),
    );
    const packages = await nativeSkills(catalogue, names, writer, removed);
    const metadata = new Map<string, SkillMetadata>(packages.map((pkg) => [pkg.name, pkg]));

    for (const [name, body] of Object.entries(inline)) {
        if (!removed.has(name)) {
            await writer.copy(skillFile(name), { body });
            metadata.set(name, inlineMetadata(body));
        }
    }

    const skillNames = [...metadata.keys()].sort();
    const skills = skillNames.map((name) => frozenSkill(name, metadata.get(name)!));
    const enabled = skills.filter((skill) => !skill.disableModelInvocation).map(({ name }) => name);
    const preloads = await readPreloads(writer.root, preload, enabled, selection.limit);

    return {
        names: skillNames,
        // The live formatter adds a separator even for an inline skill with no description.
        catalog: formatSkills(skills).replace(/: $/gm, ""),
        preloads,
    };
}

async function readPreloads(root: string, names: string[], allowed: string[], limit: LimitReader) {
    const maxSkills = limit("evalPreloadCount");
    const maxBytes = limit("evalPreloadBytes");

    if (names.length > maxSkills) {
        evalError(`Skill preload allows at most ${maxSkills} skills / ${maxBytes / 1024} KiB.`);
    }

    const blocks: string[] = [];
    let budget = maxBytes;

    for (const name of names) {
        if (!allowed.includes(name)) {
            evalError(`Skill preload is not available in the frozen snapshot: ${name}.`);
        }

        const path = skillFile(name);
        const body = await readBounded(join(root, path), budget);

        budget -= body.length;
        blocks.push(
            `## ${name} (${path})\n\n${new TextDecoder("utf-8", { fatal: true }).decode(body).trim()}`,
        );
    }

    return blocks.join("\n\n");
}
