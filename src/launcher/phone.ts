// Publish an already-running Nadi without starting the launcher or opening its data folder.
import { parseArgs } from "node:util";
import { findTailscale, tailscaleInstallHelp } from "./access.ts";
import { checkedPort, defaultPort, fail } from "./options.ts";
import { ownerInviteCode } from "./phone-invite.ts";
import { isNadiRunning } from "./running.ts";
import { SERVE_PORT, TailscaleServe } from "./serve.ts";
import { qrLines } from "./term.ts";

const HELP = `Usage: nadi phone [--port N] [--qr]

Open an already-running Nadi on your phone over Tailscale HTTPS.
  -p, --port N   Nadi's local HTTP port (NADI_PORT, legacy PI_POCKET_PORT, or 8787)
      --qr       Also draw a QR code for the link
  -h, --help     Show this help

The link signs the phone in as the owner: it works once, expires in 15 minutes, keep it private.`;

function phoneOptions(argv: string[]) {
    try {
        return parseArgs({
            args: argv,
            options: {
                port: { type: "string", short: "p" },
                qr: { type: "boolean" },
                help: { type: "boolean", short: "h" },
            },
        }).values;
    } catch {
        fail(HELP);
    }
}

function cliCommand(binary: string): string {
    if (process.platform === "win32") {
        return `& '${binary.replaceAll("'", "''")}'`;
    }

    return `'${binary.replaceAll("'", "'\"'\"'")}'`;
}

function problemForPhone(message: string): string {
    if (
        /Tailscale is not running or not signed in|Tailscale is not running on this machine/.test(
            message,
        )
    ) {
        if (process.platform === "linux") {
            return "Tailscale is not connected on this computer. Start Tailscale if needed, then run: sudo tailscale up";
        }

        return "Tailscale is not connected on this computer. Open the Tailscale app and sign in or choose Connect, then run nadi phone again.";
    }

    if (message.includes("set --operator=$USER")) {
        switch (process.platform) {
            case "linux":
                return "Give your user permission to configure Serve. Run once: sudo tailscale set --operator=$USER";
            case "win32":
                return "Tailscale denied access to Serve. Open PowerShell as Administrator and retry nadi phone.";
            default:
                return "Tailscale denied access to Serve. Run nadi phone as the macOS user who signed in to Tailscale.";
        }
    }

    return message.replace(/https?:\/\/[^\s]+/gi, "[link omitted]");
}

export async function phone(argv: string[]): Promise<void> {
    const options = phoneOptions(argv);

    if (options.help) {
        console.log(HELP);

        return;
    }

    const port = checkedPort(options.port === undefined ? defaultPort() : Number(options.port));
    const binary = findTailscale();

    if (binary === undefined) {
        fail(`Tailscale is not installed on this computer. ${tailscaleInstallHelp()}`);
    }

    if (!(await isNadiRunning(port))) {
        fail(
            `Could not find Nadi at http://127.0.0.1:${port}. Start Nadi first, or pass its local HTTP port with --port.`,
        );
    }

    const cli = cliCommand(binary);
    let attemptedPort: number | undefined;
    const serve = new TailscaleServe(binary, port, {
        problem: () => {},
        mountAttempt: (httpsPort) => {
            attemptedPort = httpsPort;
        },
    });
    const result = serve.start("phone");

    if (!result.ok) {
        const recovery =
            attemptedPort === undefined
                ? ""
                : `\nThe mount may still have been created. Check: ${cli} serve status\nIf port ${attemptedPort} shows the Nadi mount you just added, remove it with:\n  ${cli} serve --https=${attemptedPort} --set-path=/ off`;

        fail(problemForPhone(result.message) + recovery);
    }

    const httpsPort = Number(new URL(result.url).port || SERVE_PORT);

    if (httpsPort !== SERVE_PORT) {
        console.log(`Instead of the default HTTPS port ${SERVE_PORT}, using ${httpsPort}.`);
    }

    const code = result.shared ? undefined : await ownerInviteCode(port);
    const link = code === undefined ? result.url : new URL(`/join/${code}`, result.url).href;

    console.log(
        `On your phone, install Tailscale from https://tailscale.com/download and sign in to the same Tailscale network. Then open:\n  ${link}`,
    );

    if (options.qr) {
        console.log((await qrLines(link)).join("\n"));
    }

    if (code === undefined) {
        console.log(
            `Then sign the phone in. On this computer open http://127.0.0.1:${port}, go to Settings → People → Invite someone, tick “Sign in as me (owner)”, and type the code it shows on the phone.`,
        );
    } else {
        console.log(
            `This link signs the phone in as you, the owner. It works once and expires in 15 minutes: keep it private.\nTo type it instead, open ${result.url} on the phone and enter the code ${code}.\nLater the phone only needs ${result.url}. For another sign-in link, run nadi phone again.`,
        );
    }

    if (!result.adopted) {
        const shell = process.platform === "win32" ? " in PowerShell" : "";

        console.log(
            `This stays on until you turn it off.\nBefore undoing, run ${cli} serve status and check that port ${httpsPort} still points at Nadi.\nTo undo${shell}:\n  ${cli} serve --https=${httpsPort} --set-path=/ off`,
        );
    } else {
        console.log("Reused the existing Nadi address; no Tailscale settings changed.");
    }
}
