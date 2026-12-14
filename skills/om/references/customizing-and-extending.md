# Customizing, UI Surfaces & Extending Nadi

## Verified UI Map

Nadi is phone-first (same web app on desktop and mobile):

- **Sidebar:** **Bots** tab (Om first, then specialist bots with recent chats and status) and **Sessions** tab (**Priority**, **Recent**, **Folders**, **Archived**).
- **Owner Rail:** **Groups** (multi-bot group chats), **Terminal** (Computer shell), **Desktop** (live Fluxbox + shared Chromium), **Peek tiles** (`Alt+P`), **Running now**, **Subagents board**.
- **Launcher:** `Ctrl/⌘+K` (or **Launcher** button on phone) — fuzzy search across sessions, actions, and themes. `Alt+A` jumps to Om.
- **Conversation Menu (`⋯` or title tap):** Find, Artifacts, Browser, Terminal, Instructions (`/instructions`), Memory, Routines, New context (`/reset`), Folder, Project trust (`/trust`), Watch PR, Export, Archive (never on Om).
- **Settings (`Ctrl/⌘+,` or `/settings`):**
    - **You:** Appearance (theme, colors, density), Chats & sidebar (Show reasoning, Reply speed, Recent chats), Notifications, Profile
    - **Models:** Default model, Providers (sign-ins, Models for subagents, Refresh models), Task models (titles, summaries, classifier), Images (vision, image generation), Voice (speech to text, read aloud)
    - **Usage:** Spend & budgets, Limits
    - **People & automation:** Webhooks and watches, People
    - **Tools & skills:** Extensions, Skills (Folders / Organize), Tools (Groups / Templates), MCP servers, Browser, Antigravity, Secrets
    - **Memory & data:** Memory (engine), External history, Cleanup & retention
    - **Bots & permissions:** Auto-approve new bots, who approves a guest's risky call
    - **System:** Server (Restart, updates), Computer (and its host variables), Start setup again
    - **Experimental:** Reuse prompt cache across chats, Auto-approve bot creation
    - Running now and Keyboard shortcuts are in the rail, launcher and account menu, not in Settings.

## Pick the Lightest Change

Always choose the lightest layer that solves the request:

| Goal                                                  | Mechanism                                            | Where                                                                                                   |
| ----------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| One-session ground rules                              | Session instructions                                 | `⋯ → Instructions` or `/instructions ...`                                                               |
| Project or bot workspace rules                        | `AGENTS.md` (or `CLAUDE.md`)                         | `<project>/AGENTS.md` or `<bot workspace>/AGENTS.md`                                                    |
| Reusable on-demand procedure                          | Skill (`SKILL.md` + optional `references/`)          | `~/.agents/skills/<name>/`, `~/.pi/agent/skills/<name>/`, `<project>/.agents/skills/`, or extra folders |
| Always-loaded bot skill context                       | Warm-trunk preload (`preloadSkills`)                 | Bot settings / agent file `nadi:` map (up to 10 skills / 96 KiB)                                        |
| Reusable message shortcut                             | Prompt template (`/name`)                            | `~/.pi/agent/prompts/*.md` or `<project>/.pi/prompts/*.md`                                              |
| New tool, prompt section, hook, UI page, or API route | Drop-in extension (stays across updates, toggleable) | `<dataDir>/extensions/<name>.ts`                                                                        |
| Custom look and layout                                | Theme folder (live-reloaded CSS + `colors.toml`)     | `<dataDir>/themes/<id>/` (via **Appearance → Duplicate**)                                               |
| Core app behavior                                     | Self-editing Nadi's codebase                         | `<repo>/src/` and `<repo>/web/` (Host only)                                                             |

## Agent Files (`~/.agents/agents/*.md`)

Markdown files with YAML frontmatter in `~/.agents/agents/`, `~/.pi/agent/agents/`, or `~/.claude/agents/` become bots automatically (`om.md` for Host Om with `main: true`).

- **Nadi namespace (`nadi:`):** Nadi-specific overrides (`tools`, `toolGroups`, `excludeTools`, `skills`, `skillFolders`, `preloadSkills`, `nadiFolder`, `model`, `thinking`, `compactionModel`, `compactionThinking`, `visionModel`, `visionMode`, `delegates`) live under `nadi:` in frontmatter with priority over shared keys (`null` is final; `"@X"` links the shared key). Legacy `noid:` is still read.
- **Reloading:** changes to skills and `AGENTS.md` refresh within ~30 s; agent-file edits apply on idle reload.

## Skills Discovery & Precedence

- **Host precedence (first wins):** `<cwd>/.pi/skills` → trusted `<cwd>/.agents/skills` → bot `skillFolders` → Pi settings skill paths → `~/.pi/agent/skills` → `~/.agents/skills` → owner global `skillFolders` → built-in `<repo>/skills/`.
- **Computer precedence (first wins):** `<cwd>/.pi/skills` → `<cwd>/.agents/skills` → bound bot `skillFolders` → `/home/nadi/.pi/agent/skills` → `/home/nadi/.agents/skills` → `/opt/skills` → `/opt/nadi-app-skills` → `/opt/nadi-skills` → bound global `skillFolders`.
- **Organizing skills:** owner uses **Settings → Skills → Organize** (git-only atomic commit with Preview and Undo). Never rearrange git-tracked skill folders by hand without asking.

## Drop-in Extensions & Self-Editing Rules

- **Drop-in extensions** in `<dataDir>/extensions/` default-export `(host, web) => Extension | Extension[] | void`, start with a `/** … */` JSDoc comment (first sentence is the UI description), and stay off until enabled in **Settings → Tools & skills → Extensions**. A `node_modules` symlink and `types/nadi.d.ts` link are provided automatically.
- **Self-editing safety (read `docs/maintaining/self-editing.md` first):**
    - Plain TypeScript with Node type stripping: erasable syntax only (no `enum`, no parameter properties, no `namespace`), `.ts` import extensions.
    - `web/**` edits reload every open browser immediately — run `node --check web/<file>.js` after every edit.
    - `src/server/extensions/*.ts` hot-reloads in place; other `src/server/**` changes require **Settings → Restart server** (never restart while your own tool call is running).
    - Never rename or alter document kinds/scopes/history/fork settings in `src/server/storage/docs.ts`.
    - Test changes on a throwaway copy (`node test/serve.ts`), run `npm run check` and `npm run format`, and never test against live `<dataDir>`.
