<div align="center">

# Kanbash

**A kanban board and a terminal for every coding-agent session on your machine.**
Claude Code · Codex · opencode · Antigravity

**English** · [한국어](README.ko.md)

[![CI](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml/badge.svg)](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A520-339933)
![macOS · Linux · Windows (experimental)](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows%20(exp.)-lightgrey)

![Kanbash demo: the board, the office view, a session's terminal with its changes, and In Review](docs/media/demo.gif)

</div>

You run five agent sessions at once. One is waiting on a question, one finished an hour ago, two are editing the same file in different worktrees, and you lost track of which terminal tab is which.

Kanbash puts all of them on one local board. Click a card and its live terminal opens beside the board. Questions, approvals and results that wait on you collect in **In Review**. Each card shows what the session changed, and warns you when two sessions touch the same lines. Start new tasks from a spec, in any agent, in their own worktree.

It runs on `127.0.0.1` and reads what the agents already write to disk. It changes their settings only after you click Apply twice.

## Features

- **Every session, one board.** Backlog, In Progress, In Review, Idle and Done · Stopped. Tasks, subagents, branch, worktree, labels and a done-when checklist on each card. Filter by agent, repository or label.
- **Four agents.** Claude Code in full; Codex, opencode and Antigravity as cards you can open, continue and start. Each card shows its agent, model and version. Settings → Agents lists versions, sign-in, token usage and instruction files per agent.
- **Attachable terminals.** Click a card to attach. Drag cards or pane titles to split and rearrange, maximize one, or move every terminal to its own window. ⌘/Ctrl-click a link or file path in a pane to open it in the browser or your editor.
- **In Review.** Questions, permission requests and results from every agent in one panel, with Answer, "Reply in terminal", "Close unanswered" and "Mark all results reviewed". Optional status hooks move a waiting session there within a second.
- **Code changes per session.** `+added −deleted · files` on the card; a Changes pane with last-turn, uncommitted and whole-branch diffs next to the terminal, with the spec's verify commands one click away.
- **Same-file warning.** Sessions in different worktrees of one repository that change the same files or lines get a chip. It turns red when the other branch already has an open pull request (opt-in, read-only GitHub, GitLab and Bitbucket).
- **Tasks with a contract.** Describe the task and let an agent draft the card, or start from a template you can edit: goal, do, don't, done when, how to verify. Edit or read-only mode, and an own worktree and branch per task. A task stays editable until it starts. "Ask for a review" hands a card's changes to Claude or Codex, read-only, for a second opinion.
- **Automations (off by default).** Your own commands when a task starts, when it reports a result (a check that can send failures back to the agent) and before its worktree is removed. A command runs only after you allow its exact text.
- **Hosted tasks.** Codex, opencode and Antigravity tasks run in tmux on the board's own socket, so they survive a board restart.
- **Agents talk through the board.** MCP tools let sessions list each other, send messages, report status, ask you a question or propose a task. The first message between two sessions waits for your Allow, and agents can be limited to sessions of their own repository.
- **Office view.** The same cards as a small walkable office: sessions sit at their repository's desk, walk to yours with a question, and present results in the meeting room. Pets included.
- **Desktop app and installable web app.** A tray icon with the In Review count, notifications and a hotkey. Korean and English UI.

## Screenshots

| | |
| --- | --- |
| ![Board with five columns, agent filters and labels](docs/media/board.png) | ![Office view: sessions at their repository desks, three waiting at your desk](docs/media/office.png) |
| **Board.** Every session by state, filtered by agent, repository or label. | **Office.** The same board as a walkable office. |
| ![Two session terminals split under the board](docs/media/terminals.png) | ![Changes pane with a line diff next to the terminal](docs/media/changes.png) |
| **Terminals.** Drag a card onto the panel to split. | **Changes.** What the session changed, beside its terminal. |
| ![In Review panel with three items from Claude Code and Codex](docs/media/in-review.png) | ![New task form with description, templates, agent and done-when list](docs/media/new-task.png) |
| **In Review.** Everything the sessions wait on you for. | **New task.** Draft a spec and start it in any agent. |

More: [Messages panel](docs/media/messages.png) · [Korean UI](docs/media/board-ko.png) · [demo video (MP4)](docs/media/demo.mp4)

## Requirements

| Item | Needed |
| --- | --- |
| Node.js | 20 or newer |
| At least one agent CLI, signed in | Claude Code (`claude`), Codex (`codex`), opencode (`opencode`) or Antigravity (`agy`). Claude Code gets every feature; [Other agents](docs/reference.md#other-agents) lists what the others get |
| tmux 3.2+ (optional) | Keeps hosted Codex, opencode and Antigravity tasks running over a board restart |
| sqlite3 (optional) | Reads opencode and Antigravity sessions when Node has no `node:sqlite` |
| macOS | Nothing else |
| Linux | A C++ toolchain for `node-pty`: `sudo apt install build-essential python3` (Debian/Ubuntu) |
| Windows | Nothing else. Experimental and untested |

## Install

```bash
git clone https://github.com/yommyjooin/kanbash.git
cd kanbash
npm install     # builds or unpacks node-pty for your OS
npm start       # opens the board, signed in with a one-time code
```

`npm start` opens the board with a one-time sign-in code that works once, for 60 seconds; you can also open the printed link, which holds a one-time code too (works once, within 10 minutes). The page then keeps a sign-in key in the browser for 30 days, so `http://127.0.0.1:4777/` works as a bookmark and in new tabs. `npm run url` prints a new link. If another program holds port 4777, the board takes the next free port and remembers it.

> [!WARNING]
> **The board is a shell.** Anyone with the board token can run any command as you, in any of your repositories. Keep it on this machine: never expose the port (ngrok, port forwarding, a reverse proxy, `0.0.0.0`) and never paste the sign-in link anywhere. See [Security](#security).

### Keep it running

| OS | Command | What it does |
| --- | --- | --- |
| macOS | `npm run service:install` | launchd agent `local.kanbash`: starts at login, restarts on exit |
| Linux | `npm run service:install` | systemd user unit `kanbash.service`. Add `loginctl enable-linger $USER` to keep it after logout |
| Windows | — | Run `npm start`, or use the desktop app |

`npm run service:status`, `service:restart` and `service:uninstall` manage it.

### Desktop app (optional)

A window, a tray icon with the In Review count, notifications and `Cmd/Ctrl+Shift+K`, over the same board. Quitting the app stops nothing.

```bash
npm run desktop:install   # Electron build tools, only in desktop/ (about 200 MB)
npm run desktop           # run it from this checkout
npm run dist:mac          # or build a .dmg → dist/desktop/ (dist:win, dist:linux on those OSes)
```

The builds are not signed: on macOS, open the app once, then System Settings → Privacy & Security → **Open Anyway**. Without the desktop app, Settings → App shows how to install the board as a web app (Chrome, Edge, Safari).

### Update

```bash
git pull && npm install && npm run service:restart   # or stop and run npm start again
```

## Quick start

1. **Start sessions** the way you already do (`claude --bg -n fix-login "…"`, `claude`, `codex`, `opencode`). They appear on the board within seconds.
2. **Click a card** to open its terminal under the board. Closing the pane only detaches.
3. **Drag another card** onto the left, right, top or bottom edge of a pane to split. ⌘⇧Enter (Ctrl+Shift+Enter) maximizes the focused pane.
4. **⌘⇧E (Ctrl+Shift+E)** opens the Changes pane for the focused terminal: last turn, uncommitted or whole branch.
5. **Open In Review** when its badge shows a number. "Reply in terminal" jumps to the session that asked.
6. **"+ New task"**: describe it, draft the card, pick an agent and a repository, then start it now or park it in Backlog.
7. **Office** in the top bar shows the same board as a walkable office (arrows or WASD to move, X to interact).

`?` in the top bar lists every shortcut for your OS. Settings → Agents → **Connect status** and **Connect messages** turn on the status hooks and the message tools.

## How it works

```
 claude agents --json  ─┐                                        ┌─▶ board in your browser or the desktop app
 ~/.claude, ~/.codex,  ─┼─▶ server.js (127.0.0.1, port 4777) ────┤
 opencode, Antigravity ─┘     │     ▲                            └─◀▶ terminal panes (WebSocket)
   (read only)                │     └── status hooks and MCP tools (agent token: /api/events and /mcp only)
                              ├─ node-pty / tmux: claude attach, codex, opencode, agy, or a shell
                              └─ git, read only, per session folder
```

- The server polls `claude agents` and reads each agent's own session files incrementally. Every field is read defensively: when an agent changes its format, data goes missing instead of the board crashing.
- Terminals are real ptys streamed over a WebSocket. Hosted tasks for the other agents run in tmux on the board's own socket.
- Changes come from local git only. The board never stages, commits or stashes; "last turn" snapshots live in the board's own data folder.
- Board data (specs, backlog cards, labels, settings, token) lives in `~/.kanbash`.

Docker is not used on purpose: the board must run the agents with your logins, read their data folders and open shells in your repositories.

## Configuration

Most settings are in ⚙ in the top bar: language, agents, repositories and worktrees, templates, automations, layout presets, editor command, hosting services, the app. Environment variables:

| Variable | Default | Use |
| --- | --- | --- |
| `KANBASH_PORT` | `4777`, else the next free port | Listen port (always `127.0.0.1`). When set, the board never moves |
| `KANBASH_DIR` | `~/.kanbash` | Board data: token, specs, backlog, labels, settings, snapshots |
| `KANBASH_ROOTS` | (settings, else detected) | Repository folders for "New task", separated by `:` (`;` on Windows) |
| `KANBASH_CLAUDE`, `KANBASH_CODEX`, `KANBASH_OPENCODE`, `KANBASH_AGY` | (found on `PATH`, then your login shell) | Full path of each agent CLI |
| `KANBASH_EXTRA_PATH` | (none) | More folders to search for agent CLIs |
| `KANBASH_TMUX` | (found on `PATH`) | Path of tmux 3.2+ for hosted tasks; empty turns tmux off |
| `KANBASH_CODEX_DAYS` | `30` | How many days of Codex, opencode and Antigravity sessions show as cards |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | `~/.claude`, `~/.codex` | The agents' own settings; the board reads from the same places |

The background service copies these when it is installed: after a change, run `npm run service:install` again. The full list is in the [reference](docs/reference.md#environment-variables).

> Upgrading from **Claude Board** (0.1.x)? Nothing to change: the old `CLAUDE_BOARD_*` variables, the `~/.claude-board` data folder and keychain items keep working. Run `npm run service:install` once to replace the old service. See the [changelog](CHANGELOG.md).

## Documentation

- [Reference](docs/reference.md): columns, In Review, agents, hosted tasks, messages, terminals, changes, worktrees, labels, templates, automations, the office, the desktop app, data sources, limits.
- [Architecture decisions](docs/adr/): hosting services, the desktop app, agent identity for the MCP tools, automations, the one-time sign-in code.
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Security

The board opens terminals and runs agents as you. Treat its token like an SSH key.

- Listens on `127.0.0.1` only, checks the `Host` header (DNS-rebinding guard), and refuses cross-origin writes and WebSockets. Every API request needs a sign-in key (no cookie is set). The browser the board opens gets a one-time code, never the token.
- Agents never get the board token: hooks and MCP tools use a separate agent token that opens only `/api/events` and `/mcp`. The board checks which process is calling, so a model cannot pick who it speaks as.
- The board changes no agent settings on its own: status hooks and message tools need two clicks on Apply, with a backup first.
- Hosting services are off until you turn a host on, and read only. Automations are off until you turn them on, and never read a command from a repository.

**Rotate the token** when it may have leaked: delete `~/.kanbash/token`, restart, and open the new link from `npm run url`.

The full rule list, known risks and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Limits

- An interactive Claude session running in another terminal window cannot be mirrored. Its card shows status and transcript data, and offers to resume a copy.
- Kanbash reads agent internals (`~/.claude`, `~/.codex`, opencode's and Antigravity's databases). Please [open an issue](https://github.com/yommyjooin/kanbash/issues) when something disappears after an agent update; `npm run smoke` checks the agents you have installed.
- Antigravity support was built without a signed-in run and is marked unverified.
- Windows is untested. The message tools need `lsof` and `ps` and answer `peer-unsupported` there.
- Status refreshes every 4 s by polling while the page is visible (a hidden tab waits); status hooks make waiting sessions show sooner.

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © Yejin Jang

Kanbash is an independent project. It is not affiliated with or endorsed by Anthropic, OpenAI, Google or the opencode project. Claude and Claude Code are trademarks of Anthropic.
