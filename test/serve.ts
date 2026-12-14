/**
 * A throwaway Nadi server for checking a change by hand: the code in this folder, a data folder of its own (a temporary
 * one, deleted on exit), and a scripted model that answers "echo: …" and costs nothing. It prints sign-in links for
 * an owner and a guest. Web files and extension modules reload as they do in the real server; other server changes
 * need this process restarted.
 *
 *   node test/serve.ts [port] [host] [tracked]     (defaults: 8899 and 127.0.0.2)
 *   With "tracked", ask Om "Request a sample check" to try a tracked request without a real worker.
 *
 * The default host is its own loopback address: browsers keep cookies per host, not per port, so signing in here
 * does not sign a browser out of a Nadi on 127.0.0.1 or localhost.
 */
// helpers.ts first: it points Pi's folder at a temporary one before anything from src/ loads.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import { createServer } from "node:http";
import { join } from "node:path";
import { APP_ROOT } from "../src/server/runtime/config.ts";
import { createHandler } from "../src/server/http.ts";
import { watchTree } from "../src/server/extension-runtime/reload.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const port = Number(process.argv[2] ?? 8899);
const host = process.argv[3] ?? "127.0.0.2";
const tracked = process.argv[4] === "tracked";
const model = scriptedModel(
    tracked
        ? (request) => {
              const input = lastText(request);

              if (
                  input.role === "user" &&
                  /^(?:\[from: [^\]]+\] )?Request a sample check$/.test(input.text)
              ) {
                  return fauxAssistantMessage(
                      [fauxToolCall("bot_delegate", { brief: "Check the sample." })],
                      { stopReason: "toolUse" },
                  );
              }

              return fauxAssistantMessage([fauxText("The sample was checked.")]);
          }
        : undefined,
);
// Include the main bot, as the real server does.
const app = await openApp(model, undefined, undefined, { mainBot: true });

if (tracked) {
    const user = owner(app);
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const worker = await app.bots.create(user, { name: "Worker", kind: "host", folder: work });

    process.env.NADI_DELEGATION_TARGET = String(worker.id);

    for (const id of [main, worker.id]) {
        await app.commands.configure(id, user, {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }
}

const server = createServer(
    createHandler({ app, listen: { host, port }, restart: () => {}, localOwner: true }),
);
const stopWatching = watchTree(join(APP_ROOT, "web"), (file) => app.reloadClients(file));

// Extension modules reload when saved, as in the real server (`app.close()` stops this).
app.loader.watch();
// Theme folders too.
app.themes.watch();

await new Promise<void>((resolve) => server.listen(port, host, resolve));
// Something to look at: a session with one exchange in it.
const session = await newSession(app);

await say(app, session, "Hello from the copy");
const guest = app.config.addUser("Guest", "guest");
const base = `http://${host}:${port}`;

console.log(`A copy of Nadi, with its own data in ${root}`);
console.log(`  owner: ${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
console.log(`  guest: ${base}/login?token=${encodeURIComponent(guest.token)}`);
console.log(`Ctrl+C, or kill ${process.pid}, stops it and deletes its data.`);

const stop = async () => {
    stopWatching();
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
    process.exit(0);
};

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
