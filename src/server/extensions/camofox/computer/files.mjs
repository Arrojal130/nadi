import { constants } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { extname, join, posix } from "node:path";
import { downloadName, MAX_DOWNLOAD_BYTES } from "../../../browser/transfer-limits.ts";

const HOME = "/home/nadi";
const LEGACY_HOME = "/home/noid";
const SHARED = `${HOME}/shared/downloads`;
const WORKSPACES = "/nadi";
const WORKSPACE_BOTS = `${WORKSPACES}/bots`;
const DEFAULT_MOUNTINFO = "/proc/self/mountinfo";
const UPLOAD_ERROR =
    "Workspace and file must be on the Computer home volume or in the same managed /nadi/bots/<bot> workspace";
const inside = (parent, path) => path === parent || path.startsWith(`${parent}/`);

function expectedWorkspace(configured) {
    if (typeof configured !== "string") {
        return undefined;
    }

    const resolved = posix.resolve(configured);

    if (resolved === LEGACY_HOME || resolved.startsWith(`${LEGACY_HOME}/`)) {
        return `${HOME}${resolved.slice(LEGACY_HOME.length)}`;
    }

    return resolved;
}

async function readMounts(mountinfo = DEFAULT_MOUNTINFO) {
    const raw =
        typeof mountinfo === "function" ? await mountinfo() : await readFile(mountinfo, "utf8");

    return raw
        .trim()
        .split("\n")
        .map((line) =>
            line
                .split(" ")[4]
                ?.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))),
        );
}

function onMount(mountRoot, path, mounts) {
    if (typeof path !== "string" || !inside(mountRoot, path) || posix.resolve(path) !== path) {
        return false;
    }

    return (
        mounts.includes(mountRoot) &&
        !mounts.some(
            (root) => root && root !== mountRoot && inside(mountRoot, root) && inside(root, path),
        )
    );
}

async function homeVolume(path, mountinfo = DEFAULT_MOUNTINFO) {
    if (typeof path !== "string" || !inside(HOME, path) || posix.resolve(path) !== path) {
        return false;
    }

    return onMount(HOME, path, await readMounts(mountinfo));
}

function managedBotRoot(path) {
    if (
        typeof path !== "string" ||
        posix.resolve(path) !== path ||
        !path.startsWith(`${WORKSPACE_BOTS}/`)
    ) {
        return undefined;
    }

    const rest = path.slice(WORKSPACE_BOTS.length + 1);
    const slash = rest.indexOf("/");
    const slug = slash === -1 ? rest : rest.slice(0, slash);

    if (!slug || slug === "." || slug === "..") {
        return undefined;
    }

    return `${WORKSPACE_BOTS}/${slug}`;
}

// Check the target against active mounts and every existing ancestor before making directories.
async function localFolder(path, mountinfo = DEFAULT_MOUNTINFO) {
    if (!(await homeVolume(path, mountinfo))) {
        throw new Error("Download destination is not on the Computer home volume");
    }

    let parent = HOME;

    for (const segment of posix.relative(HOME, path).split("/")) {
        parent = posix.join(parent, segment);
        const actual = await realpath(parent).catch((error) => {
            if (error.code !== "ENOENT") {
                throw error;
            }
        });

        if (actual !== undefined && actual !== parent) {
            throw new Error("Download destination contains a link");
        }
    }

    return path;
}

export async function folderFor(
    { workspace, conversation },
    mountinfo = DEFAULT_MOUNTINFO,
    fsOps = { realpath, stat },
) {
    if (!Number.isSafeInteger(conversation) || conversation < 1) {
        throw new Error("Invalid Computer chat");
    }

    const configured = typeof workspace === "string" ? posix.resolve(workspace) : undefined;
    const expected = expectedWorkspace(workspace);

    if (configured && !inside(WORKSPACES, configured) && expected) {
        const actual = await fsOps.realpath(workspace).catch(() => undefined);

        if (
            actual === expected &&
            (await homeVolume(actual, mountinfo)) &&
            (await fsOps.stat(actual)).isDirectory()
        ) {
            const preferred = await localFolder(posix.join(actual, "Downloads"), mountinfo).catch(
                () => undefined,
            );

            if (preferred) {
                return preferred;
            }
        }
    }

    return localFolder(posix.join(SHARED, "chats", String(conversation)), mountinfo);
}

export async function checkComputerUpload(
    workspace,
    path,
    configured = workspace,
    mountinfo = DEFAULT_MOUNTINFO,
) {
    const expected = expectedWorkspace(configured);

    if (
        typeof workspace !== "string" ||
        typeof path !== "string" ||
        expected === undefined ||
        posix.resolve(workspace) !== workspace ||
        posix.resolve(path) !== path ||
        workspace !== expected ||
        !path.startsWith(`${workspace}/`)
    ) {
        throw new Error(UPLOAD_ERROR);
    }

    const mounts = await readMounts(mountinfo);
    const onHome = onMount(HOME, workspace, mounts) && onMount(HOME, path, mounts);
    const botRoot = managedBotRoot(workspace);
    const onBotWorkspace =
        botRoot !== undefined &&
        managedBotRoot(path) === botRoot &&
        onMount(WORKSPACES, workspace, mounts) &&
        onMount(WORKSPACES, path, mounts);

    if (!onHome && !onBotWorkspace) {
        throw new Error(UPLOAD_ERROR);
    }
}

async function save(chat, item, folder, requestedName) {
    await mkdir(folder, { recursive: true });
    const from = join(chat.folder, item.guid);
    const info = await stat(from);

    if (!info.isFile() || info.size > MAX_DOWNLOAD_BYTES || info.size !== item.total) {
        throw new Error("Invalid staged download");
    }

    const base = downloadName(requestedName);
    const extension = extname(base);
    const stem = base.slice(0, base.length - extension.length);

    for (let index = 0; index < 1000; index++) {
        const name = index === 0 ? base : `${stem} (${index})${extension}`;

        try {
            await copyFile(from, join(folder, name), constants.COPYFILE_EXCL);
        } catch (error) {
            if (error.code === "EEXIST") {
                continue;
            }

            throw error;
        }

        await rm(from, { force: true }).catch(() => {});

        return { name, size: info.size };
    }

    throw new Error("No unused name for the Computer download");
}

export async function saveComputerDownload(_page, body, chat) {
    const entry = chat.downloads.get(body.guid);

    if (!entry || entry.item.state !== "completed") {
        throw new Error("Download is not complete in this tab group");
    }

    const folder = await folderFor(body);

    if (folder !== body.folder) {
        throw new Error("Download destination changed");
    }

    return save(chat, entry.item, folder, body.name);
}

export async function saveManualDownload(chat, item) {
    return save(chat, item, await localFolder(SHARED), item.name);
}

export async function cancelComputerDownload(chat, guid) {
    const entry = chat.downloads.get(guid);

    if (entry) {
        entry.abort();
        chat.downloads.delete(guid);
        await rm(join(chat.folder, guid), { force: true });
    }
}
