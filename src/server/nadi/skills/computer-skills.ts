import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { HttpError } from "../../runtime/errors.ts";
import { COMPUTER_HOME } from "../computer/computer.ts";
import {
    awaitResource,
    type ComputerSkill,
    skillFoldersIn,
    skillsIn,
    withinResourceDeadline,
} from "../../work/files/env-files.ts";
import { type Bind, computerFolders, type HostFolders } from "./skill-folders.ts";

export const COMPUTER_SKILLS_UNAVAILABLE = "The computer's skills are unavailable.";
const STALE_MS = 30_000;

type Entry = { at: number; list: Promise<ComputerSkill[]> };

export type ComputerResources = {
    env: ExecutionEnv;
    skills(context?: Context): Promise<ComputerSkill[]>;
};

/**
 * One catalogue for the prompt, picker and explicit sends. A cancelled caller does not cancel the shared scan. Extra
 * folders are host paths, translated through `binds` (the Computer's mounted binds) on a cache miss; a maintenance
 * stop, which is when mounts change, clears the cache.
 */
export class ComputerSkills {
    readonly #folders = new Map<string, Entry>();
    readonly #binds: () => Promise<Bind[]>;
    /** Extra folders, as Computer paths, that the last scan of each could not read. */
    readonly #unreadable = new Set<string>();

    constructor(binds: () => Promise<Bind[]> = async () => []) {
        this.#binds = binds;
    }

    get unreadable(): ReadonlySet<string> {
        return this.#unreadable;
    }

    clear(): void {
        this.#folders.clear();
        this.#unreadable.clear();
    }

    /** `extra` are host paths; two bots in one folder may differ. */
    resources(env: ExecutionEnv, cwd: string, extra?: HostFolders): ComputerResources {
        return {
            env,
            skills: (context = BACKGROUND_CONTEXT) =>
                awaitResource(() => this.#list(env, cwd, extra), context),
        };
    }

    #list(env: ExecutionEnv, cwd: string, extra?: HostFolders): Promise<ComputerSkill[]> {
        const key = JSON.stringify([env.id, cwd, extra?.bot ?? [], extra?.global ?? []]);
        const cached = this.#folders.get(key);

        if (cached !== undefined && Date.now() - cached.at < STALE_MS) {
            return cached.list;
        }

        const list = withinResourceDeadline(async (context) => {
            const none = extra === undefined || extra.bot.length + extra.global.length === 0;
            const inside = none ? undefined : computerFolders(extra, await this.#binds());
            const optional = new Set([...(inside?.bot ?? []), ...(inside?.global ?? [])]);

            return skillsIn(
                env,
                skillFoldersIn(cwd, COMPUTER_HOME, inside),
                context,
                optional,
                (folder, readable) => this.record(folder, readable),
            );
        }, BACKGROUND_CONTEXT).catch(() => {
            if (this.#folders.get(key)?.list === list) {
                this.#folders.delete(key);
            }

            throw new HttpError(503, COMPUTER_SKILLS_UNAVAILABLE);
        });

        this.#folders.set(key, { at: Date.now(), list });

        return list;
    }

    /** What a scan of an extra folder found, for its row in Settings. */
    record(folder: string, readable: boolean): void {
        if (readable) {
            this.#unreadable.delete(folder);
        } else {
            this.#unreadable.add(folder);
        }
    }
}
