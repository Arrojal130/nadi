# Changing Nadi's code while it runs

<a id="changing-pi-pockets-code-while-it-runs"></a>

People often change Nadi from inside itself. You can run on the server that you change, and so can all the other people who use it. This page gives the rules.

Before you start, read [map.md](map.md) to find the code that you need, and the part of [architecture.md](architecture.md) about it. If you are preparing a pull request, start with [Contributing](../../CONTRIBUTING.md). Say what you will change. Then wait for a yes, unless the person asked for exactly that change.

## When a change takes effect

| You save                             | What happens                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A file in `web/`                     | Each open browser loads again, at once. A syntax error makes the app blank for everyone, you too.                                           |
| A module in `src/server/extensions/` | The server installs it again about 300 ms later. If it does not load, the previous version continues to run, and the app reports the error. |
| Any other file in `src/server/`      | Nothing, until the server restarts.                                                                                                         |
| `docs/`, `test/`                     | Nothing runs it until validation.                                                                                                           |

So a change to an extension module and to other server code goes live in two parts. The module goes live at once, on the server as it started. A module that calls something that the rest of the change adds (a new member of the host, a new function in `src/server/`) breaks until the restart. Make it check that the new part is there, and do as before when it is not ([extensions/session/host.md](../extensions/session/host.md)).

## After each save

- **`web/**/*.js`:** run `node --check web/<folder>/<file>.js` (or `web/<file>.js` for the few at the top) at once, before anything else. If the app went blank, this tells why. Check the change in a browser (below). There are tests for a few of the web app's risks (`test/*-ui.test.ts`), not for most of it.
- **An extension module:** watch for the reload notice, or its error, in the app.
- **Other server code:** run `npm run check`.
- **A page in `docs/`:** link it from [index.md](../index.md). `npm run check` checks that the reference and `types/nadi.d.ts` agree.

Then, before you say that the change is done:

```sh
npm run format   # ESLint's fixes, then Prettier
npm run lint
npm run check    # TypeScript
npm run test:changed -- --base main --run  # the browser tests need Chromium
```

If the selector reports **Full suite required**, run `npm test` with Chromium available. Use `--base main` only if your local `main` is the intended base. While you work, run focused tests with `node --test --test-timeout=120000 test/<file>.test.ts`. Say which checks you did not run.

Keep [map.md](map.md), [architecture.md](architecture.md), and [features.md](../product/features.md) true. When a change moves code, adds a dependency between parts, or changes what people see, update them in the same change.

## Check it on a copy

Never try a change on the server that people use, and never with their data. There are two ways:

- **A test.** `test/helpers.ts` opens the app on a temporary data folder with a scripted model (`openApp`, `newSession`, `say`, `until`). Most features have a test in `test/` that you can copy. `test/e2e/shell/mobile-ui.test.ts` drives the whole web app in Chromium at the size of a phone.
- **A copy that you can open.** `test/serve.ts` runs the code of this folder on a temporary data folder. Its scripted model answers "echo: …", and costs nothing. It prints sign-in links for an owner and a guest. Web files and extension modules load again in it when you save them. Restart it after any other server change.

The copy runs until you stop it. Use a separate terminal, or start it in the background from a tool call so the call does not wait forever. Keep its temporary owner and guest sign-in links private:

```sh
log=$(mktemp /tmp/nadi-copy.XXXXXX)
nohup node test/serve.ts > "$log" 2>&1 &
printf 'Private smoke log: %s\n' "$log"
```

When the copy is ready, read the private log for its address and stop command. Open the copy in a browser, including at a phone-sized viewport, and check its console for errors.

Stop the copy with the `kill <id>` that it printed. This also deletes its data; `kill -9` would leave the data in the temporary folder. Use that id, not `$!`: after `cd somewhere && node … &`, `$!` is the shell's id, not the copy's. Remove the temporary log after stopping the copy.

The copy listens on `127.0.0.2:8899`. Browsers keep cookies for each host, not for each port: a sign-in to a copy on `127.0.0.1` or `localhost` would sign the same browser out of the real server. macOS answers only on `127.0.0.1`. There, run `node test/serve.ts 8899 127.0.0.1`, and open the real server as `localhost` at the same time.

## Restarting

Server changes outside `extensions/` need a restart. Only the owner can restart, from Settings → **Restart server**. This menu item shows when Nadi runs under its launcher, including the legacy `pi-pocket` entry point.

- **Never restart while your own tool call runs**, and never on your own. Finish the edit, run the checks above (`npm run format:check`, `npm run check`, and affected tests), and then ask the person to restart.
- Work that runs continues after a restart. A tool call that the restart stopped, and that is not safe to repeat, comes back to the model as interrupted.
- A server that does not start stops Nadi for everyone, and you cannot correct it from the app. The launcher tries again and again, more slowly each time, and prints the error in its terminal. A correction of the file is enough: the next try uses it.

## Undo a change that breaks it

- **A blank app** (a syntax error in `web/`): the server is good, and your work continues. Correct the file; each browser loads again.
- **An extension that does not load:** the previous version still runs. Correct the file, or turn off the module in Settings → Extensions.
- **A server that does not start:** a person at the machine corrects the file, or puts it back with `git checkout -- <file>`. Look at `git diff` first: it can have other work in it. The launcher uses the file when it tries again.

Work in small steps, and check each step. Then the step to undo is small.

## Rules that are easy to break

The full list is in [map.md](map.md#rules-that-are-easy-to-break). These cost the most:

- **Stored data is forever.** Nadi reads back the document kinds in `src/server/storage/docs.ts`, the entry kinds and message markers in `src/server/sessions/records/entry-format.ts`, and the fields of `config.json` from what it stored. Never rename them, and never change what they mean: add new ones beside them. An older Nadi can read a newer `config.json`, so a new field must be one that it can ignore.
- **Only erasable TypeScript** in `src/`: no `enum`, no `namespace`, and no parameter properties. Imports end in `.ts`. Node runs the code as it is.
- **The web app has no build.** It is plain ES modules with Preact and htm. Prettier leaves the markup in `html` templates alone, so lay it out by hand: 4 spaces per level, and a tag that runs past 100 columns gets one attribute per line and its children on their own lines. In htm, a line break is not a space: break only where there is no space, or between tags, never inside running text.
- **Phones first.** Controls must be big enough for a thumb (about 40 px), nothing can be wider than the screen, and back closes what opened last (`useBack`, [map.md](map.md#adding-things)). Check at 390 × 844.
- **Do not commit, push, or publish** unless the person asks. Show the diff instead.
