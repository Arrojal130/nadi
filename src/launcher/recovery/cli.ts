import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { dataDir } from "../../data-dir.ts";
import { storePath } from "../../restore-marker.ts";
import { stopped } from "../maintenance.ts";
import { checkedPort, defaultPort, fail } from "../options.ts";
import { makeBackup } from "./backup.ts";
import { restore } from "./restore.ts";
import { inside } from "./files.ts";
import { updateCommand, type UpdateFlags } from "./update.ts";

const CHECKOUT = fileURLToPath(new URL("../../../", import.meta.url));
const HELP = {
    backup: "Usage: nadi backup [--data DIR] [--to DIR]",
    restore: "Usage: nadi restore <backup> [--data DIR] [--restore-computer-volume]",
    update: `Usage: nadi update [--data DIR] [--port N] [--channel stable|main] [--stash]
       nadi update --check [--json] [--channel stable|main]
       nadi update --set-channel stable|main [--check]
       nadi update --from ZIP_OR_FOLDER   For an installation without Git

  --check         Show what an update would bring, without installing it
  --channel       Use this channel once: stable (newest release, the default) or main
  --set-channel   Remember this channel, without updating
  --stash         Set local changes aside and put them back after the update
  --no-prompt     Do not offer built-in starter bot updates

A running Nadi that \`nadi service install\` registered is stopped during a Git update and started
again. Stop any other Nadi yourself first. --from never touches a service.`,
};

type Action = keyof typeof HELP;

function options(action: Action, argv: string[]) {
    const flags = { data: { type: "string" }, help: { type: "boolean", short: "h" } } as const;

    return parseArgs({
        args: argv,
        allowPositionals: action === "restore",
        options: {
            ...flags,
            ...(action === "backup" ? ({ to: { type: "string" } } as const) : {}),
            ...(action === "restore"
                ? ({ "restore-computer-volume": { type: "boolean" } } as const)
                : {}),
            ...(action === "update"
                ? ({
                      port: { type: "string", short: "p" },
                      from: { type: "string" },
                      check: { type: "boolean" },
                      json: { type: "boolean" },
                      channel: { type: "string" },
                      "set-channel": { type: "string" },
                      stash: { type: "boolean" },
                      // Not in the help: only the launcher passes these. An older running launcher starts a
                      // newer updater, so keep them working.
                      "under-launcher": { type: "boolean" },
                      "expected-from": { type: "string" },
                      "expected-to": { type: "string" },
                      "no-prompt": { type: "boolean" },
                      "expected-sha256": { type: "string" },
                  } as const)
                : {}),
        },
    });
}

export async function recovery(action: Action, argv: string[]): Promise<void> {
    try {
        const { values, positionals } = options(action, argv);

        if (values.help) {
            console.log(HELP[action]);

            return;
        }

        if (action === "restore" && positionals.length !== 1) {
            fail(HELP.restore);
        }

        const launchData = dataDir(values.data);
        const data = storePath(launchData);
        const checkout = storePath(CHECKOUT);

        if (inside(data, checkout) || data === storePath(homedir())) {
            fail(
                "Select the Nadi data folder, not the checkout, home directory or one of its parent folders.",
            );
        }

        switch (action) {
            case "backup":
                await stopped(data, () =>
                    makeBackup(
                        data,
                        checkout,
                        typeof values.to === "string" ? values.to : undefined,
                        launchData,
                    ),
                );
                break;
            case "restore":
                await restore(
                    storePath(positionals[0]!),
                    data,
                    launchData,
                    Boolean(values["restore-computer-volume"]),
                );
                break;

            case "update": {
                const port = checkedPort(
                    values.port === undefined ? defaultPort() : Number(values.port),
                );

                await updateCommand(checkout, data, launchData, port, values as UpdateFlags);
                break;
            }
        }
    } catch (error) {
        fail(
            `${error instanceof Error ? error.message : "Nadi maintenance failed."}\n${HELP[action]}`,
        );
    }
}
