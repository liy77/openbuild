<div align="center">

<img src="assets/openbuild.png" alt="OpenBuild" width="128">

# OpenBuild

**A terminal IDE with a built-in coding agent, written in [Mikasa](https://github.com/liy77/mikasa).**

Mouse and keyboard editing · language servers · AI suggestions · a tool-using agent · one native `.exe`

</div>

![The editor in Windows Terminal](assets/screens/editor.png)

**Watch the promo:** [English](assets/openbuild-promo-en.mp4) · [Português](assets/openbuild-promo-pt.mp4) (about one minute, no sound)

| It asks before changing | Done, and `/undo` if you want |
|---|---|
| ![Approving an edit](assets/screens/approval.png) | ![The finished answer](assets/screens/working.png) |

| Subagents in parallel | Git without leaving the app |
|---|---|
| ![Two explorers working](assets/screens/subagents.png) | ![Git view](assets/screens/git.png) |

| Usage and limits | Themes |
|---|---|
| ![Usage tab](assets/screens/usage.png) | ![Theme picker](assets/screens/themes.png) |

<sub>Screenshots and video from Windows Terminal, with a local stand-in model and sample usage numbers.</sub>

## Features

**Editor**
- Syntax highlighting, tabs, undo/redo, auto-closing pairs and block indentation
- Mouse selection, double click, `Shift`+arrows, system clipboard
- Completion at the cursor, hover, go to definition and diagnostics through LSP (Mikasa, Rust, TypeScript, Python, Go and more)
- Gray inline AI suggestions, accepted with `Tab`

**Navigation and Git**
- A Telescope-style finder with preview: files, text, symbols, tabs, problems and commands
- File tree with icons and Git status, resizable side panels, project search
- Git view: diff, stage, commit, push and open a pull request with `gh`, each confirmed first; never forces

**Agent**
- Reads, searches, edits and runs commands in your project, asking first
- **Checkpoints:** `/undo` and `/redo` revert what a turn changed, without touching your Git history
- **Permissions:** allow, ask and deny rules per project, kept outside the project
- **Subagents** (read-only explorers and general helpers, in parallel) and a code mode that chains tools
- **Your own** slash commands and agents, as markdown files
- Browser tools that drive the installed Edge or Chrome with a clean profile
- Web search and fetch through Firecrawl or SearXNG, and images pasted into the chat
- Skills, MCP servers, hooks, plugins, automations (interval, cron, daily, local webhook) and artifacts
- Optional formatting of the files the agent writes, with formatters you already have
- Voice input, off by default

**Conversations**
- Several answer at once, each with its own approval and stop
- `/fork`, `/edit`, `/rename`, `/pin`, `/delete`, `/find`, `/export`
- `/room rivet brasa 6` (or **New bot room**) makes bots talk in turns
- A git worktree per chat, and extra repository folders

**Beyond the terminal**
- A headless API with a small CLI, and a phone-friendly web page
- Providers: Grok Build, xAI, Anthropic, OpenAI, OpenRouter, Gemini, OpenCode, Ollama, LM Studio, your own, and installed ACP agents

**Usage and context**
- A meter in the status bar: context in use and today's tokens
- A **Usage** tab with daily and session limits, the last seven days and today by provider
- `/compact` replaces the conversation with a summary

## Requirements

| | |
|---|---|
| System | Windows 10/11 x64, Windows Terminal recommended, at least 60×16 |
| Node.js | 22 or newer |
| Mikasa | built in a sibling folder (`..\mikasa`), or `MIKASA_BIN` pointing to `mikasa.exe` |
| Optional | [`ripgrep`](https://github.com/BurntSushi/ripgrep) for text search, a [Nerd Font](https://www.nerdfonts.com/) for icons, the language servers you need |

## Install

```powershell
git clone https://github.com/liy77/mikasa ..\mikasa
cargo build --release --manifest-path ..\mikasa\Cargo.toml -p mikasa -p mikasa-lsp
cargo build --release --manifest-path ..\mikasa\Cargo.toml -p astra-vm --bin mikasa-rt
```

> Function keys, `Ctrl`/`Alt`/`Shift` shortcuts and mouse dragging need the Mikasa `main` branch from December 31, 2026 or later.

Then, in the OpenBuild folder:

```powershell
.\scripts\install-alias.ps1
```

Open a new terminal and run `openbuild` in any project, or `openbuild C:\path\to\project`.
To only build the executable, run `.\scripts\build.ps1`; it writes `dist\openbuild.exe`.
`.\scripts\build.ps1 -Llvm` builds it with Mikasa's experimental LLVM backend instead (needs `clang`).

### Icons

File icons need a Nerd Font in the terminal. `.mika` files use a glyph from `assets/fonts/MikasaIcons2.ttf`: install that font and add it as a fallback in Windows Terminal, then restart the terminal completely.

```json
"font": { "face": "Cascadia Mono, Symbols Nerd Font Mono, Mikasa Icons" }
```

Without these fonts the app still works; set icons to plain in **Settings**.

## Connect a model

Pick a provider and model in the left panel, then type `/key` in the chat, or set its variable:

| Provider | Variable |
|---|---|
| xAI (also used by Grok Build) | `XAI_API_KEY` |
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Gemini | `GEMINI_API_KEY` |
| OpenCode | `OPENCODE_API_KEY` |

`/login` signs in to Grok Build and shows your account name. Chat and suggestions with Grok Build still go through the xAI API, so they need an xAI key.

Keys typed with `/key` are saved as plain JSON in `%USERPROFILE%\.openbuild\credentials.json`.

> **Privacy:** inline suggestions send the code around the cursor to the selected provider each time you pause, and use your credits. Turn them off in **Settings**.

## Shortcuts

| Keys | Action |
|---|---|
| `Ctrl+P` / `F1` | Find a file / command palette |
| `F4`, `F6`, `F7`, `F8` | Find text, symbols, tabs, problems |
| `Ctrl+S`, `Ctrl+Z`, `Ctrl+Y` | Save, undo, redo |
| `Ctrl+Space` | Completion |
| `Ctrl+K`, `F12` | Hover, go to definition |
| `Ctrl+F`, `F3`, `Ctrl+G` | Find, next, go to line |
| `Ctrl+A`, `Ctrl+C`, `Ctrl+X`, `Ctrl+V` | Select all, copy, cut, paste |
| `Ctrl+Left/Right` | Move by word |
| `Ctrl+/` | Toggle comment |
| `Alt+Up/Down`, `Shift+Alt+Up/Down` | Move / duplicate line |
| `Ctrl+Shift+K`, `Ctrl+Enter` | Delete line, new line below |
| `Ctrl+W`, `Ctrl+PageUp/PageDown` | Close / switch tab |
| `Ctrl+B`, `Ctrl+J`, `Ctrl+L` | Files panel, agents panel, chat |
| `Alt+Left/Right` | Resize panels (outside the editor), or drag the borders |
| `0` (outside the editor and the chat) | Usage and limits |
| `Ctrl+Q` | Quit |

In the finder, `Tab` or a prefix changes the source: `#` text, `@` symbols, `=` tabs, `!` problems, `>` commands, `:` line, `/` find in file.

Windows Terminal keeps some chords for itself. Hold `Shift` while dragging to select anywhere on screen with the terminal's own selection.

### Your own keys

`~/.openbuild/keybindings.json` moves shortcuts; `/keys` reads it again.

```json
{ "palette": "ctrl+o", "save": ["ctrl+s", "f2"], "close_tab": "" }
```

Actions: `quit`, `palette`, `commands`, `goto_line`, `find`, `find_next`, `search_project`, `symbols`, `references`, `problems`, `chat`, `save`, `toggle_agents`, `toggle_files`, `refresh`, `close_tab`, `next_tab`, `prev_tab`, `complete`, `hover`, `definition`, `toggle_comment`, `delete_line`, `undo`. A key is `ctrl+` or `alt+` a letter, `ctrl+shift+` a letter, `f1` to `f12`, or a special key with a modifier; `""` leaves the action without one. `Ctrl+Y`, `Ctrl+A`, `Ctrl+N`, `Ctrl+C`, `Esc` and typed characters cannot be bound.

### Voice input

Off by default. `/voice windows` uses the speech recognition built into Windows (the audio stays on this computer; `/voice windows pt-BR` picks an installed language). `/voice provider` records and sends the audio to the selected provider's `/audio/transcriptions` (`/voice provider <model>` picks the model). `F9` in the chat, or `/voice`, records and stops; `Esc` discards. A red indicator shows while the microphone is open. The text goes into the chat box and is never sent on its own. `/voice off` turns it off.

### Your own themes

`/theme` lists the built-in themes and every `~/.openbuild/themes/*.json`; `/theme name` picks one.

```json
{ "name": "Candy", "base": "midnight", "colors": { "bg": "#3a0030", "accent": "#00ffd0" } }
```

Colors left out come from `base`. Names: `bg`, `panel`, `border`, `text`, `muted`, `accent`, `mocida`, `ok`, `warn`, `err`, `banner_fg`, `banner_bg`, `hover`, `select`, `line`, `guide`, `gutter`, `keyword`, `string`, `comment`, `number`, `plain`, `function`, `type`.

## Agent

`Shift+Tab` in the chat switches between **ask** (confirm changes), **auto** and **plan** (read only). `Esc` cancels. `@path` attaches a file.

### Images

In the chat, `Alt+V` (or `/paste`, or `Ctrl+V` when the terminal passes it through) attaches the image in your clipboard. Typing or dragging an image path into the message attaches it too. Click a thumbnail or an image in the conversation to view it; `Esc` removes the last attachment. Images are sent to the model you selected, and copies are kept in `%USERPROFILE%\.openbuild\pasted`.

### Artifacts

Click an artifact to preview it: `O` opens it in its app, `C` copies the path, `A` attaches it to the chat, `E` edits a text file, arrows move between files and `D` twice deletes it.

| Tab | What it holds |
|---|---|
| **Auto** | automations from `.openbuild/automations.json` |
| **Artifacts** | files the agent saved in `.openbuild/artifacts` |
| **Extensions** | skills, MCP servers, hooks, plugins and a small catalog |
| **Settings** | language (English / Português), icons, agent and web options |

Hooks, MCP servers and plugins that come from a project stay off until you turn them on.

For web search, use `/firecrawl <key>`, `FIRECRAWL_URL` for a self-hosted Firecrawl, or `SEARXNG_URL`.

## Commands, agents and providers

- **Commands:** `name.md` in `.openbuild/commands` (project) or `~/.openbuild/commands` becomes `/name`. `$ARGUMENTS` and `$1`, `$2` are replaced. A project command that runs shell lines stays off until you enable it.
- **Agents:** `.openbuild/agents/name.md` or `~/.openbuild/agents/name.md`, with `description`, `model`, `tools` and `steps` in the header and the system prompt below. Pick one with `/agent name`. An agent can only narrow what is allowed.
- **Providers:** `~/.openbuild/providers.json` takes `{ "providers": [{ "id", "label", "baseUrl", "auth", "models" }] }`, with `"auth": "none"` for a local server. `/models` reads the model list.

## Checkpoints and permissions

`/undo [N]` reverts the files of the last N turns (`/undo chat` also drops them from the conversation) and `/redo` brings them back. In an approval, `Ctrl+Y` allows once, `Ctrl+A` always allows that exact call in this project, and `Ctrl+N` declines. Rules are JSON files under `~/.openbuild/permissions`.

## Phone access

```powershell
npx tsx tools/remote.ts --workspace C:\path\to\project
```

Open the link it prints and pair with the code. It listens on `127.0.0.1`; `--lan <private or Tailscale IP>` opens it to that network over plain HTTP.

## Headless API

A small HTTP server to use the agent without the screen. It is off unless you start it, and stops
with Ctrl+C. It runs the same agent, providers, keys and saved chats, for one folder.

```powershell
npx tsx tools/api.ts serve --workspace C:\path\to\project   # [--port 47822] [--provider ID] [--model NAME] [--lang pt]
```

In another terminal:

```powershell
npx tsx tools/api.ts send "explain src/main.mika"   # new chat, streams the answer (--chat ID, --plan, --detach)
npx tsx tools/api.ts chats                          # also: show ID, follow [ID], stop ID
npx tsx tools/api.ts approvals                      # then: approve ID, or deny ID
```

- It listens on `127.0.0.1` only and refuses other `Host` or `Origin` values.
- Every run makes a new random token, kept with the address in `~/.openbuild/api.json` until the
  server stops. The CLI reads it (or `OPENBUILD_API_URL` and `OPENBUILD_API_TOKEN`).
- Nothing sent through the API is auto-approved: risky tools always ask, even if the project has
  allow rules. An approval answers that one call. Providers that run their own tools (ACP,
  agent-host) are refused.
- Routes, all with `Authorization: Bearer <token>`: `GET /v1/status`, `GET /v1/chats`,
  `GET /v1/chats/:id`, `POST /v1/prompt` and `POST /v1/chats/:id/prompt` (`{"text", "mode": "ask" | "plan"}`),
  `POST /v1/chats/:id/stop`, `GET /v1/approvals`, `POST /v1/approvals/:id` (`{"approve": true}`),
  `GET /v1/events[?chat=ID]` (server-sent events; `Last-Event-ID` replays).
- Do not write to the same chat from the screen and the API at the same time: the last save wins.

## Usage and limits

Open **Usage** (the tab, key `0`, `/usage` or a click on the meter). Click a limit to step through values, or type `/limit 750k`, `/limit session 200k` or `/limit off`. When a limit is reached the agent stops and says so.

Counts come from what each API reports and are kept in `%USERPROFILE%\.openbuild\usage.json`. They cover the chat agent, not inline suggestions or the Grok agent-host providers, and they are tokens, not money. Context windows are a table by model name.

## Project layout

```text
src/       the TUI, in Mikasa
tools/     Node side: agent harness, LSP bridge, ACP bridge
config/    providers, language servers, icons
scripts/   build, install, icon and font generators
assets/    logo, application icon, fonts
```

Working on OpenBuild itself? See [AGENTS.md](AGENTS.md).

## A git worktree per chat

Off by default. `/worktree` gives the chat on screen its own worktree of the project, on a new branch `openbuild/<id>`, under `~/openbuild-worktrees`. The agent, `/undo`, approvals (with the project's rules) and the Git view then work there; the editor and the file tree stay on the project.

- `/worktree list` shows them.
- `/worktree merge` merges the branch back; `/worktree merge commit` first commits what is pending in the worktree. A conflict is aborted.
- `/worktree remove` refuses while there are uncommitted files; `/worktree remove discard` deletes them. An unmerged branch is kept.

## Extra repositories

`/repo add <folder>` opens another repository to the agent for this project; `/repo remove <folder or name>` takes it away and `/repo list` shows them. The list is kept in `~/.openbuild/repos`, never in the project. The file tools, permission rules (also the deny and ask rules that folder has as a project) and `/undo` cover those folders; in the Git view `n` switches between repositories. Providers that run their own tools (ACP, agent-host) and the editor stay on the project.
