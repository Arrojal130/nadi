import { join } from "node:path";
import { directoryEntries, EntryWalk, jsonlCandidate, safeKey, safeName } from "./jsonl-files.ts";

export function piFile(key: string) {
    const parts = key.split("/");

    return safeKey(key, parts) && parts.length <= 2 && key.endsWith(".jsonl") ? key : undefined;
}

function encodedProject(name: string, project: string) {
    // Pi replaces path separators and colons with hyphens. Keep custom subdirectories eligible,
    // and still check the stored cwd because different paths can have the same encoding.
    const encoded = project.replace(/^[\/\\]/, "").replace(/[\/\\:]/g, "-");

    return !/^--.*--$/.test(name) || name.toLowerCase().includes(encoded);
}

async function* projectFiles(root: string, name: string) {
    for await (const item of directoryEntries(join(root, name))) {
        yield item.isFile() ? piFile(`${name}/${item.name}`) : undefined;
    }
}

async function* piFiles(root: string, project: string) {
    for await (const item of directoryEntries(root)) {
        yield item.isFile() ? piFile(item.name) : undefined;

        if (item.isDirectory() && safeName(item.name) && encodedProject(item.name, project)) {
            yield* projectFiles(root, item.name);
        }
    }
}

export function piWalk(root: string, project: string) {
    return new EntryWalk(piFiles(root, project), (key, since) => jsonlCandidate(root, key, since));
}
