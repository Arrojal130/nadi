import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, existsSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
    COMPUTER_HOME,
    computerIdentity,
    hostWorkspacesDir,
} from "../../server/nadi/computer/computer.ts";
import {
    localBindEngine,
    MANAGED_WORKSPACE_TARGET,
    managedWorkspaceEngine,
    matchesManagedSource,
    mountedBinds,
    type BindMount,
    type ComputerBind,
} from "../../server/nadi/computer/computer-binds.ts";
import { camofoxWriterGone } from "../../server/nadi/computer/computer-preflight.ts";
import { canonicalHostPath } from "../../server/runtime/paths.ts";
import { checkSpace } from "./files.ts";

export const ARCHIVE = "computer-home.tar";
export type Volume = { container: string; name: string; image: string };
export type Computer =
    | { volume: Volume; run: Run; binds: ComputerBind[] }
    | { omitted: string; binds?: ComputerBind[] };
type Run = (args: string[], input?: number, output?: number) => string;
const VALID_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const MOUNT = "/nadi-volume";

function timeoutOf(action: string | undefined, archive: boolean): number {
    if (archive) {
        return 30 * 60_000;
    }

    return action === "stop" || action === "start" ? 120_000 : 15_000;
}

function runner(): Run {
    const binary = process.env.NADI_DOCKER ?? process.env.NOID_DOCKER ?? "docker";

    return (args, input, output) => {
        const result = spawnSync(binary, args, {
            stdio: [input ?? "ignore", output ?? "pipe", "ignore"],
            timeout: timeoutOf(args[0], input !== undefined || output !== undefined),
            encoding: "utf8",
            maxBuffer: 128 * 1024,
            windowsHide: true,
        });

        if (result.status !== 0 || result.error) {
            throw new Error(
                `Docker ${args[0]} failed. Check the local engine and that no Computer or backup helper is running.`,
            );
        }

        return result.stdout?.trim() ?? "";
    };
}

function assertExclusive(run: Run, volume: Pick<Volume, "name" | "container">): void {
    const filter = `volume=${volume.name}`;
    const attached = run(["ps", "-a", "--filter", filter, "--format", "{{.Names}}"]).split("\n");

    if (
        !attached.includes(volume.container) ||
        attached.some((name) => name !== volume.container)
    ) {
        throw new Error(
            `Computer volume ${volume.name} is not attached exclusively to ${volume.container}.`,
        );
    }
}

function assertUnused(run: Run, volume: Pick<Volume, "name" | "container">): void {
    assertExclusive(run, volume);

    if (run(["ps", "--filter", `volume=${volume.name}`, "--format", "{{.ID}}"])) {
        throw new Error(
            `Computer volume ${volume.name} has a running container. Stop it yourself and retry.`,
        );
    }
}

function requireLocalVolume(run: Run, name: string): void {
    const [driver, options] = JSON.parse(
        run(["volume", "inspect", "--format", "[{{json .Driver}},{{json .Options}}]", name]),
    ) as [string, Record<string, string> | null];

    if (driver !== "local" || (options && Object.keys(options).length > 0)) {
        throw new Error("Computer volume uses a non-standard local driver or options.");
    }
}

function expectedManagedSource(): string {
    return canonicalHostPath(hostWorkspacesDir(process.env.HOME || homedir()));
}

function inspectDesktopManagedBinds(run: Run, name: string, expected: string): ComputerBind[] {
    if (!VALID_NAME.test(name)) {
        return [];
    }

    try {
        const result = JSON.parse(
            run([
                "inspect",
                "--type",
                "container",
                "--format",
                '[{{json (index .Config.Labels "nadi.computer")}},{{json .Image}},{{json .Mounts}}]',
                name,
            ]),
        ) as [string, string, BindMount[] | null];
        const [owned, image, mounts] = result;

        if (owned !== "1" || !IMAGE_ID.test(image) || !Array.isArray(mounts)) {
            return [];
        }

        return mountedBinds(mounts, expected).filter(
            (bind) =>
                bind.target === MANAGED_WORKSPACE_TARGET &&
                bind.mode === "rw" &&
                matchesManagedSource(bind.source, expected),
        );
    } catch {
        return [];
    }
}

/** Read-only discovery of an active managed `/nadi` bind on local Docker Desktop (for project Samskara backup/restore). */
export async function desktopManagedBinds(
    run: Run = runner(),
    remote = remoteEngine(),
): Promise<ComputerBind[]> {
    if (process.platform !== "darwin" && process.platform !== "win32") {
        return [];
    }

    const engine = await managedWorkspaceEngine(async (args) => run([...args]), remote).catch(
        () => undefined,
    );

    if (engine?.kind !== "desktop") {
        return [];
    }

    return inspectDesktopManagedBinds(
        run,
        computerIdentity(undefined).name,
        expectedManagedSource(),
    );
}

/** The named container, once verified as a Nadi Computer with its standard home volume. */
function verified(run: Run, name: string) {
    if (!VALID_NAME.test(name)) {
        throw new Error("Invalid Computer container name.");
    }

    const names = run([
        "ps",
        "-a",
        "--filter",
        `name=^/${name.replaceAll(".", "\\.")}$`,
        "--format",
        "{{.Names}}",
    ]).split("\n");

    if (!names.includes(name)) {
        return undefined;
    }

    const result = JSON.parse(
        run([
            "inspect",
            "--type",
            "container",
            "--format",
            '[{{json (index .Config.Labels "nadi.computer")}},{{json .State.Status}},{{json .Image}},{{json .Mounts}},{{json .Id}},{{json (index .Config.Labels "nadi.computer.camofox")}}]',
            name,
        ]),
    ) as [string, string, string, (BindMount & { Name: string; Driver: string })[], string, string];
    const [owned, state, image, mounts, id, camofox] = result;
    const home = mounts.find((mount) => mount.Destination === COMPUTER_HOME);

    if (owned !== "1" || !IMAGE_ID.test(image)) {
        throw new Error("Cannot verify the selected Computer container belongs to Nadi.");
    }

    if (!home) {
        return undefined;
    }

    if (
        home.Type !== "volume" ||
        home.Driver !== "local" ||
        !home.RW ||
        home.Name !== `${name}-home` ||
        !VALID_NAME.test(home.Name)
    ) {
        throw new Error("Computer home is not the supported local named volume.");
    }

    return {
        id,
        state,
        mounts,
        camofox: camofox === "1",
        volume: { container: name, name: home.Name, image },
    };
}

function inspect(run: Run, name: string): { volume: Volume; binds: ComputerBind[] } | undefined {
    const found = verified(run, name);

    if (!found) {
        return undefined;
    }

    if (found.state !== "exited" && found.state !== "created") {
        throw new Error("The Computer must already be stopped. Stop it yourself and retry.");
    }

    requireLocalVolume(run, found.volume.name);
    assertUnused(run, found.volume);

    return {
        volume: found.volume,
        binds: mountedBinds(found.mounts, expectedManagedSource()),
    };
}

const remoteEngine = () => Boolean(process.env.NADI_DOCKER_HOST ?? process.env.NOID_DOCKER_HOST);

/** A running Computer by its id: a name could belong to another container by now. */
export type RunningComputer = { id: string; camofox: boolean };

/**
 * The running Computer whose volume a backup would save. Undefined when there is none, also on
 * Docker Desktop and other engines whose volume a backup leaves out: their Computer can keep running.
 */
export async function inspectLocalComputerRunning(): Promise<RunningComputer | undefined> {
    const run = runner();

    if (!(await localBindEngine(async (args) => run([...args]), remoteEngine()))) {
        return undefined;
    }

    const found = verified(run, computerIdentity(undefined).name);

    if (found?.state !== "running") {
        return undefined;
    }

    requireLocalVolume(run, found.volume.name);
    assertExclusive(run, found.volume);

    if (!CONTAINER_ID.test(found.id)) {
        throw new Error("Docker did not identify the Computer container.");
    }

    return { id: found.id, camofox: found.camofox };
}

/** Call it before `stopLocalComputer`: a Camofox that still runs there would lose logins it has not saved. */
export async function refuseCamofoxWriter({ id, camofox }: RunningComputer): Promise<void> {
    const run = runner();

    if (
        camofox &&
        !(await camofoxWriterGone(async (args) => run([...args]), id).catch(() => false))
    ) {
        throw new Error(
            "The Computer's Camofox browser is still running or could not be checked, so its logins may not be saved. The Computer was not stopped and nothing was updated. Finish its browser work, then try again.",
        );
    }
}

export function stopLocalComputer({ id }: RunningComputer): void {
    runner()(["stop", "--time", "10", id]);
}

export function startLocalComputer({ id }: RunningComputer): void {
    runner()(["start", id]);
}

export async function computerVolume(): Promise<Computer> {
    const run = runner();
    const remote = remoteEngine();

    if (!(await localBindEngine(async (args) => run([...args]), remote))) {
        if (process.platform === "linux") {
            return {
                omitted:
                    "Computer: no reachable supported local Linux Docker engine (Desktop, rootless and remote not included).",
            };
        }

        const binds = await desktopManagedBinds(run, remote);

        return {
            omitted:
                "WARNING, Computer container volume (/home/nadi) is NOT in this backup: Docker Desktop volume archiving is not supported yet. Computer bot workspaces in ~/Nadi/computer/ live on the Host — back them up with your Host files, and copy anything you need from /home/nadi yourself.",
            binds,
        };
    }

    const found = inspect(run, computerIdentity(undefined).name);

    return found
        ? { ...found, run }
        : {
              omitted:
                  "Computer: no canonical container with a home volume (legacy containers and unattached volumes not included).",
          };
}

function helper(volume: Volume, write: boolean, script: string): string[] {
    return [
        "run",
        "--rm",
        "-i",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--security-opt=no-new-privileges",
        "--user=0:0",
        "--mount",
        `type=volume,source=${volume.name},target=${MOUNT},volume-nocopy${write ? "" : ",readonly"}`,
        "--entrypoint",
        "/bin/sh",
        volume.image,
        "-eu",
        "-c",
        script,
    ];
}

export function saveVolume(run: Run, volume: Volume, folder: string, file = ARCHIVE): void {
    assertUnused(run, volume);
    const kib = Number(
        run(helper(volume, false, `du -sk --apparent-size ${MOUNT}`)).split(/\s/)[0],
    );

    if (!Number.isSafeInteger(kib) || kib < 0) {
        throw new Error("Could not measure Computer volume size.");
    }

    checkSpace(folder, kib * 1024);
    const output = openSync(join(folder, file), "wx", 0o600);

    try {
        run(helper(volume, false, `tar -C ${MOUNT} -cpf - .`), undefined, output);
        fsyncSync(output);
    } finally {
        closeSync(output);
    }

    withArchive(join(folder, file), (fd) =>
        run(helper(volume, false, `tar -C ${MOUNT} --compare -f - >/dev/null`), fd),
    );
}

function withArchive(file: string, operation: (fd: number) => unknown): void {
    const fd = openSync(file, "r");

    try {
        operation(fd);
    } finally {
        closeSync(fd);
    }
}

/** The retained previous archive is committed before the first destructive volume operation. */
export function refillVolume(run: Run, volume: Volume, archive: string, retained: string): void {
    const previous = join(retained, ARCHIVE);

    if (!existsSync(previous)) {
        const temporary = join(retained, `${ARCHIVE}.partial`);

        rmSync(temporary, { force: true });
        saveVolume(run, volume, retained, `${ARCHIVE}.partial`);
        renameSync(temporary, previous);
    }

    withArchive(previous, (fd) => run(helper(volume, false, "tar -tf - >/dev/null"), fd));
    assertUnused(run, volume);
    const available = Number(
        run(helper(volume, false, `df -Pk ${MOUNT} | tail -1 | awk '{print $4}'`)),
    );

    if (!Number.isSafeInteger(available) || available * 1024 < statSync(archive).size) {
        throw new Error("Not enough free space to restore the Computer volume safely.");
    }

    withArchive(archive, (fd) => run(helper(volume, false, "tar -tf - >/dev/null"), fd));
    assertUnused(run, volume);
    withArchive(archive, (fd) =>
        run(
            helper(
                volume,
                true,
                `cd ${MOUNT}
find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
tar --numeric-owner -xpf -`,
            ),
            fd,
        ),
    );
    withArchive(archive, (fd) =>
        run(helper(volume, false, `tar -C ${MOUNT} --compare -f - >/dev/null`), fd),
    );
}
