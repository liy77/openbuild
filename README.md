<div align="center">

<img src="assets/openbuild.png" alt="OpenBuild" width="128">

# OpenBuild

**A terminal IDE with a built-in coding agent, written in [Mikasa](https://github.com/liy77/mikasa).**

Mouse and keyboard editing · language servers · AI suggestions · a tool-using agent · one native `.exe`

</div>

![The editor in Windows Terminal](assets/screens/editor.png)

| The agent working | Usage and limits |
|---|---|
| ![Chat with the agent](assets/screens/working.png) | ![Usage tab](assets/screens/usage.png) |

<sub>Screenshots from Windows Terminal, with a local stand-in model and sample usage numbers.</sub>

## Features

**Editor**
- Syntax highlighting, tabs, undo/redo, auto-closing pairs and block indentation
- Mouse selection, double click, `Shift`+arrows, system clipboard
- Completion at the cursor, hover, go to definition and diagnostics through LSP (Mikasa, Rust, TypeScript, Python, Go and more)
- Gray inline AI suggestions, accepted with `Tab`

**Navigation**
- A Telescope-style finder with preview: files, text, symbols, tabs, problems and commands
- File tree with icons and Git status, resizable and collapsible side panels
- Git diff view and project search

**Agent**
- Reads, searches, edits and runs commands in your project, asking first
- Web search and fetch through Firecrawl or SearXNG
- Paste images into the chat and see them in the terminal
- Skills, MCP servers, hooks, plugins, automations and an artifact viewer
- Reads run in parallel, and rate limits and server errors are retried
- Several conversations answer at once, each with its own approval and stop
- `/room rivet brasa 6` (or **New bot room**) makes bots talk in turns, up to a limit; type to step in, Esc stops

**Usage and context**
- A meter in the status bar: context in use out of the model's window, and today's tokens
- A **Usage** tab with daily and session limits, the last seven days and today by provider
- `/compact` replaces the conversation with a summary; long sessions drop old tool output by themselves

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
