#!/usr/bin/env node
// Nadi's launcher entry. It checks the Node version, then runs src/launcher/main.ts (Node strips its types): pick
// how devices reach the server, then run it, restart it when the app asks (exit code 75, or SIGUSR2) or after a
// crash, and keep any tunnel up across restarts. Work in flight survives restarts: the durable harness resumes it.
const [command, ...args] = process.argv.slice(2);
const [major, minor] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 19)) {
    if (command === "doctor" && args.includes("--json")) {
        console.log(
            JSON.stringify({
                ok: false,
                checks: [
                    {
                        id: "node",
                        status: "missing",
                        blocking: true,
                        detail: `Node.js ${process.versions.node}`,
                        fix: "Install Node.js 22.19 or newer from https://nodejs.org/download.",
                    },
                ],
            }),
        );
    } else {
        console.error(`Nadi needs Node.js 22.19 or newer (found ${process.versions.node}).`);
    }

    process.exit(1);
}

// The first release of each line with the October 21, 2026 security fixes (TLS hostname checks, Brotli,
// dns.resolve). Older ones still run, with a warning; a line not listed here gets none.
const patched = { 22: [23, 4], 24: [22, 1], 26: [12, 1] };
const patch = Number(process.versions.node.split(".")[2]);
const fixed = patched[major];

if (fixed && (minor < fixed[0] || (minor === fixed[0] && patch < fixed[1]))) {
    console.warn(
        `Node.js ${process.versions.node} lacks security fixes: update to ${major}.${fixed.join(".")} or newer.`,
    );
}

if (command === "--check-node") {
    process.exit(0);
}

if (command === "phone") {
    const { phone } = await import("../src/launcher/phone.ts");

    await phone(args);
} else if (command === "doctor") {
    const { doctor } = await import("../src/launcher/doctor.ts");

    await doctor(args);
} else if (command === "service") {
    const { service } = await import("../src/launcher/service.ts");

    await service(args);
} else if (command === "backup" || command === "restore" || command === "update") {
    const { recovery } = await import("../src/launcher/recovery/cli.ts");

    await recovery(command, args);
} else {
    await import("../src/launcher/main.ts");
}
