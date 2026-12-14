/**
 * The owner's tool output limit (`toolOutputMaxBytes`, `toolOutputMaxLines` in `runtime/limits.ts`) for every tool that
 * sets none of its own: Pi Durable bounds a result by the tool's `outputLimits`, else by its own 50 KB / 2000 lines.
 *
 * The Harness reads the registry through this view, whose snapshots hold such tools with `outputLimits` read at use,
 * so a change applies from the next call. The app's registry keeps the extensions as installed: reloads, MCP, and
 * plugin listings compare them by identity. A tool's own `maxBytes`/`maxLines` stay; one it leaves out (bash keeps
 * only `retain`) is filled in.
 */
import { limitRow } from "../runtime/limits.ts";
import { normalizeEmptyOptionalArgs } from "../runtime/optional-args.ts";
import { isMcpResultTool, withOutputPaging } from "./tool-output-history.ts";
import type {
    Extension,
    RegistryReader,
    RegistrySnapshot,
    ToolExecutionApi,
    ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

export type OutputLimits = { readonly maxBytes: number; readonly maxLines: number };

/** The history hook clips fenced MCP results itself. Do not cut them a second time. */
const MCP_ENVELOPE_LIMITS = {
    maxBytes: limitRow("toolOutputMaxBytes").max,
    maxLines: limitRow("toolOutputMaxLines").max,
};

type ToolOutputLimits = NonNullable<ToolRegistration["outputLimits"]>;

function withLimits(
    extension: string,
    tool: ToolRegistration,
    limits: () => OutputLimits,
): ToolRegistration {
    if (extension === "coding-tools" && tool.name === "read") {
        return withOutputPaging(tool);
    }

    if (isMcpResultTool(tool.name)) {
        return { ...tool, outputLimits: MCP_ENVELOPE_LIMITS };
    }

    const own: ToolOutputLimits | undefined = tool.outputLimits;

    if (own?.maxBytes !== undefined && own.maxLines !== undefined) {
        return tool;
    }

    return {
        ...tool,
        // This view supplies limits only; keep dispatch on the installed tool.
        execute: (...args) => tool.execute(...args),
        get outputLimits(): ToolOutputLimits {
            const owner = limits();

            return {
                ...own,
                maxBytes: own?.maxBytes ?? owner.maxBytes,
                maxLines: own?.maxLines ?? owner.maxLines,
            };
        },
    };
}

type MapTool = (extension: string, tool: ToolRegistration) => ToolRegistration | undefined;

function mappedSnapshot(snapshot: RegistrySnapshot, map: MapTool): RegistrySnapshot {
    const extensions = snapshot.installed().map((extension): Extension => {
        const tools = extension.tools;

        if (tools === undefined || tools.length === 0) {
            return extension;
        }

        return {
            ...extension,
            tools: tools.flatMap((tool) => {
                const mapped = map(extension.name, tool);

                return mapped === undefined ? [] : [mapped];
            }),
        };
    });
    const byName = new Map(extensions.map((extension) => [extension.name, extension]));

    return {
        installed: () => extensions,
        extension: (name) => byName.get(name),
        tools: () =>
            extensions.flatMap((extension) =>
                (extension.tools ?? []).map((tool) => ({ extension, tool })),
            ),
        sections: () =>
            extensions.flatMap((extension) =>
                (extension.sections ?? []).map((section) => ({ extension, section })),
            ),
        tasks: () => snapshot.tasks(),
        task: (name) => snapshot.task(name),
    };
}

function mappedRegistry(registry: RegistryReader, map: MapTool): RegistryReader {
    const views = new WeakMap<RegistrySnapshot, RegistrySnapshot>();

    return {
        snapshot() {
            const snapshot = registry.snapshot();
            let view = views.get(snapshot);

            if (view === undefined) {
                view = mappedSnapshot(snapshot, map);
                views.set(snapshot, view);
            }

            return view;
        },
        subscribe: (listener) => registry.subscribe(listener),
    };
}

/** `registry` as the Harness reads it: each published snapshot once, with the owner's tool output limits. */
export function withOutputLimits(
    registry: RegistryReader,
    limits: () => OutputLimits,
): RegistryReader {
    return mappedRegistry(registry, (extension, tool) => withLimits(extension, tool, limits));
}

/** `registry` with `check` run right before every tool's effect, drop-in and MCP tools too, on recovery as well. */
export function withEffectCheck(
    registry: RegistryReader,
    check: (tool: string, api: ToolExecutionApi, context: Context, args: unknown) => Promise<void>,
): RegistryReader {
    return mappedRegistry(registry, (_extension, tool) => ({
        ...tool,
        execute: async (args, api, context) => {
            await check(tool.name, api, context, args);

            return tool.execute(args, api, context);
        },
    }));
}

/** `registry` with empty optional tool arguments normalized before Pi Durable validates them. */
export function withNormalizedArguments(registry: RegistryReader): RegistryReader {
    return mappedRegistry(registry, (_extension, tool) => ({
        ...tool,
        prepareArguments: (input) =>
            normalizeEmptyOptionalArgs(
                tool.prepareArguments === undefined ? input : tool.prepareArguments(input),
                tool.parameters,
            ),
    }));
}

/** Keep image installed for bot and template grants, but out of the Harness while the model is Off. */
export function withImageModel(registry: RegistryReader, enabled: () => boolean): RegistryReader {
    const withoutImage = mappedRegistry(registry, (_, tool) =>
        tool.name === "image" ? undefined : tool,
    );

    return {
        snapshot: () => (enabled() ? registry : withoutImage).snapshot(),
        subscribe: (listener) => registry.subscribe(listener),
    };
}
