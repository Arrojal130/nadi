/** Base image observation and in-memory snapshots. Neither consumer can start a container. */
import {
    formatEssentialsSummary,
    imageMagickItem,
    mapPyItems,
    parsePyProbe,
    probeHostEssentials,
    PY_PROBE_CODE,
    type EssentialItem,
    type EssentialsSnapshot,
    type EssentialTarget,
    type HostProbeOptions,
} from "../../essentials.ts";

export type ComputerProbeTarget = {
    containerId: string;
    imageId: string;
    exec: (argv: readonly string[]) => Promise<string>;
};

// Runs inside trustedExec's fixed IMAGE_PATH, not the bot's PATH or cwd.
const script = [
    'printf "arch %s\\n" "$(uname -m)"',
    'for x in magick identify convert; do command -v "$x" >/dev/null || continue; printf "im-%s %s\\n" "$x" "$("$x" --version 2>/dev/null | head -c 240 | head -n1)"; done',
    `if command -v python3 >/dev/null; then python3 -IB -c '${PY_PROBE_CODE.replaceAll("'", "'\\''")}' 2>/dev/null; fi`,
].join("\n");
const ARGV = ["/usr/bin/timeout", "-k", "1s", "5s", "/bin/sh", "-c", script];

function imageItems(lines: string[]): EssentialItem[] {
    const py = parsePyProbe(lines.slice(-2).join("\n"));
    const im = imageMagickItem(
        ["magick", "identify", "convert"].map((cmd) => {
            const prefix = `im-${cmd} `;

            return {
                cmd,
                stdout: lines.find((line) => line.startsWith(prefix))?.slice(prefix.length) ?? "",
            };
        }),
    );
    const items = [im, ...mapPyItems(py?.modules, "probe-failed")];

    if (py) {
        items.push({ id: "python", status: "available", version: py.version });
    }

    return items;
}

async function probeComputer(target: ComputerProbeTarget): Promise<EssentialsSnapshot | undefined> {
    const output = await target.exec(ARGV);
    const lines = output.length <= 8192 ? output.trimEnd().split("\n") : [];
    const arch = /^arch (aarch64|arm64|x86_64|amd64|armv7l)$/u.exec(lines[0] ?? "")?.[1];

    if (!arch) {
        return undefined;
    }

    return {
        target: "computer",
        os: "linux",
        arch,
        shell: "bash",
        items: imageItems(lines),
    };
}

const computerIdentity = ({ containerId, imageId }: ComputerProbeTarget) =>
    `${containerId}:${imageId}`;

type Probe = () => Promise<EssentialsSnapshot | undefined>;
type Slot = { identity: string; done: Promise<void>; summary?: string };

export class EssentialsMonitor {
    readonly #slots: Partial<Record<EssentialTarget, Slot>> = {};
    readonly #hostProbe: Probe;
    #closed = false;

    constructor(options: { hostProbe?: Probe; hostOptions?: () => HostProbeOptions } = {}) {
        this.#hostProbe = options.hostProbe ?? (() => probeHostEssentials(options.hostOptions?.()));
    }

    summary(target: EssentialTarget): string | undefined {
        return this.#slots[target]?.summary;
    }

    warmHost(): Promise<void> {
        return this.#warm("host", "server", this.#hostProbe);
    }

    warmComputer(target: ComputerProbeTarget): Promise<void> {
        return this.#warm("computer", computerIdentity(target), () => probeComputer(target));
    }

    invalidate(target: EssentialTarget): void {
        delete this.#slots[target];
    }

    close(): void {
        this.#closed = true;
        this.invalidate("host");
        this.invalidate("computer");
    }

    async #warm(target: EssentialTarget, identity: string, probe: Probe): Promise<void> {
        if (this.#closed) {
            return;
        }

        const existing = this.#slots[target];

        if (existing?.identity === identity) {
            return existing.done;
        }

        const done = Promise.resolve()
            .then(probe)
            .then((snapshot) => {
                const current = this.#slots[target];

                if (current?.done === done && snapshot?.target === target) {
                    current.summary = formatEssentialsSummary(snapshot);
                }
            })
            .catch(() => {
                // No dynamic summary. Retry only after explicit refresh/restart or a new identity.
            });

        this.#slots[target] = { identity, done };

        return done;
    }
}
