# Contributing to Nadi

Thank you for your help. This page tells how to send a change.

## Before you start

- Read the [policies](docs/extensions/policies/index.md). They tell what belongs in core and what belongs in an extension, which interfaces are public, and how they change.
- For a large change, open an issue first. Tell what you want to change, and why.
- If an extension cannot do what you need, ask for an extension point ([how](docs/extensions/policies/core-or-extension.md#ask-for-a-new-extension-point)).
- To report a security problem, do not open an issue. Read [SECURITY.md](SECURITY.md).

## Make the change

- [docs/maintaining/self-editing.md](docs/maintaining/self-editing.md) tells how to work on the code. [docs/maintaining/map.md](docs/maintaining/map.md) tells where things are.
- Add one small test for each real risk that the change brings. The test must fail before the change.
- Keep test temp files outside the checkout. The 48-byte temp-path limit applies on Unix (Chromium sockets), not on Windows.
- Run `npm run format`, `npm run check`, `npm run format:check`, and `npm run test:changed -- --base main --run` (or `npm test` when full suite is required) before opening a PR.

## Send it

- Open a pull request with a short title, and a brief note: what changed, why, and what you tested.
- Maintainers merge with a merge commit, so your commits keep your name.
