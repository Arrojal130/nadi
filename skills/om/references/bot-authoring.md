# Writing a bot's profile

`bot_create` needs a `profile`. The server writes it under fixed headings into the bot's agent file
(`~/.agents/agents/<name>.md`), which other harnesses read too. Write it for a kind of work, not for one task.

## The four required sections

Each one at least a full sentence, in the bot's own terms:

- **mission**: what it is for, what it never does, where its job ends.
- **method**: how it works: the steps, the sources and tools it relies on, the checks it runs before it says done.
  If you give it skills, say when it uses each one and that it runs their steps and checks, not just reads them.
- **delivery**: what it hands back, in what shape (files, paths, a short report), and what done means.
- **authority**: what it decides or does alone, and when it stops and asks the owner.

Optional: **sources** (where it looks first, what it trusts), **failureModes** (the mistakes this kind of work
invites), **extra** (anything else).

## Rules

- Generic: no personal facts about the owner; those live in memory, which the bot can read.
- Equip it for its method: the tools and skills the method names must be in the bot's selection.
- The task you are about to send goes in the `bot_delegate` brief, with its own scope and acceptance.

## Shapes that work

- **Maker** (designer, writer, builder): method = the craft's own process and its quality checks; delivery = the
  artifact plus how it was checked.
- **Researcher**: method = sources to search and how to weigh them; delivery = findings with links and confidence.
- **Reviewer**: method = what it checks against; delivery = findings ranked by severity, each with a fix; authority
  = reports, never changes the thing it reviews.
