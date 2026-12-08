<div align="center">

# Kanbash

**A kanban board and a terminal for every Claude Code session on your machine.**

**English** · [한국어](README.ko.md)

[![CI](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml/badge.svg)](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A520-339933)
![macOS · Linux · Windows (experimental)](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows%20(exp.)-lightgrey)

![Kanbash demo: open a session's terminal from its card, review its changes, split a second session beside it, and check the inbox](docs/media/demo.gif)

</div>

You run five Claude Code sessions at once. One is waiting on a question, one finished an hour ago, two are editing the same file in different worktrees, and you lost track of which terminal tab is which.

Kanbash puts all of them on one local board. Click a card and its live terminal opens beside the board. Questions the sessions wait on collect in one inbox. Each card shows what the session changed, and warns you when two sessions touch the same lines.

It runs on `127.0.0.1`, reads what Claude Code already writes to `~/.claude`, and never writes there.

## Features

- **Every session, one board.** Background (`claude --bg`) and interactive sessions sorted into Backlog, Working, Needs you, Idle and Done. Tasks, subagents, branch and worktree on each card.
- **Attachable terminals.** Click a card to attach to the session. Drag cards to split panes, maximize one, or move all terminals to their own window.
- **One inbox.** Unanswered `AskUserQuestion` prompts, `needs input:` lines and blocked jobs from every session, with "Reply in terminal".
- **Code changes per session.** `+added −deleted · files` on the card; a Changes pane with last-turn, uncommitted and whole-branch diffs next to the terminal.
- **Same-file warning.** Sessions in different worktrees of one repository that change the same files (or the same lines) get a chip on their cards.
- **Task cards with a contract.** Goal, do, don't, done when, how to verify. A new card starts a session with that spec as its first prompt.
- **Session ↔ session messages.** Ask one session to message another, and follow the thread.
- **Codex too.** Codex CLI sessions show as read-only cards.
- **Korean and English UI.**

## Screenshots

| | |
| --- | --- |
| ![Board with five columns](docs/media/board.png) | ![Two session terminals split under the board](docs/media/terminals.png) |
| **Board.** Every session in one place, by state. | **Terminals.** Drag a card onto the panel to split. |
| ![Changes pane with a line diff next to the terminal](docs/media/changes.png) | ![Inbox with two pending questions](docs/media/inbox.png) |
| **Changes.** What the session changed, beside its terminal. | **Inbox.** Everything the sessions wait on you for. |
| ![New task form with goal, don't, done when and verify](docs/media/new-task.png) | ![Messages panel with a session-to-session thread](docs/media/messages.png) |
| **New task.** A spec the session works to. | **Messages.** Session-to-session threads. |

A [higher-quality MP4 of the demo](docs/media/demo.mp4) is in `docs/media`.

## Requirements

| Item | Needed |
| --- | --- |
| Node.js | 20 or newer |
| Claude Code CLI | Installed and signed in (`claude --version` works) |
| macOS | Nothing else |
| Linux | A C++ toolchain for `node-pty`: `sudo apt install build-essential python3` (Debian/Ubuntu) |
| Windows | Nothing else. Experimental and untested |

## Install

```bash
git clone https://github.com/yommyjooin/kanbash.git
cd kanbash
npm install     # builds or unpacks node-pty for your OS
npm start       # prints the board URL (with a sign-in token) and opens it
```

Open the printed URL once. A cookie keeps you signed in, so `http://127.0.0.1:4777/` then works as a bookmark. `npm run url` prints the sign-in URL again.

> [!WARNING]
> **The board is a shell.** Anyone with the board token can run any command as you, in any of your repositories. Keep it on this machine: never expose the port (ngrok, port forwarding, a reverse proxy, `0.0.0.0`) and never paste the sign-in link anywhere. See [Security](#security).

### Keep it running

| OS | Command | What it does |
| --- | --- | --- |
| macOS | `npm run service:install` | launchd agent `local.kanbash`: starts at login, restarts on exit |
| Linux | `npm run service:install` | systemd user unit `kanbash.service`. Add `loginctl enable-linger $USER` to keep it after logout |
| Windows | — | Run `npm start` (or add it to Task Scheduler) |

`npm run service:status`, `service:restart` and `service:uninstall` manage it. After you pull a new version, run `npm install && npm run service:restart`.

### Update

```bash
git pull && npm install && npm run service:restart   # or stop and run npm start again
```

## Quick start

1. **Start some sessions** the way you already do: `claude --bg -n fix-login "…"`, or `claude` in a terminal. They appear on the board within a few seconds.
2. **Click a card** to open its terminal under the board. Type as you would in Claude Code. Closing the pane only detaches.
3. **Drag another card** onto the left, right, top or bottom edge of a pane to split. ⌘⇧Enter (Ctrl+Shift+Enter) maximizes the focused pane.
4. **Press `±`** on a pane (or ⌘⇧E / Ctrl+Shift+E) for the Changes pane: last turn, uncommitted or whole branch, with line diffs.
5. **Open Inbox** when the badge shows a number. "Reply in terminal" jumps to the session that asked.
6. **"+ New task"** writes a spec and either parks it in Backlog or starts a session with it right away.

The `?` button in the top bar lists every shortcut for your OS.

## How it works

```
 claude agents --json ─┐                                   ┌─▶ board in your browser
 ~/.claude (read only) ─┼─▶ server.js  (127.0.0.1:4777) ───┤
 ~/.codex  (optional)  ─┘        │                         └─◀▶ terminal panes (WebSocket)
                                 ├─ node-pty: claude attach <id>, resume, or a shell
                                 └─ git, read only, per session folder
```

- The server polls `claude agents` and reads Claude Code's own files incrementally. It never writes into `~/.claude`.
- Terminals are real ptys running `claude attach`, `claude --bg --resume` or a shell, streamed over a WebSocket.
- Changes come from local git only. The board never stages, commits or stashes. "Last turn" snapshots live in the board's own data folder.
- Board data (specs, backlog cards, settings, token) lives in `~/.kanbash`.

Docker is not used on purpose: the board must run the host `claude` with your login, read `~/.claude` and open shells in your repositories.

## Configuration

Most settings are in ⚙ in the top bar: language, repository folders, layout presets, editor command, hosting services. Environment variables:

| Variable | Default | Use |
| --- | --- | --- |
| `KANBASH_PORT` | `4777` | Listen port (always `127.0.0.1`) |
| `KANBASH_DIR` | `~/.kanbash` | Board data: token, specs, backlog, settings, snapshots |
| `KANBASH_ROOTS` | (settings, else detected) | Repository folders for "New task", separated by `:` (`;` on Windows) |
| `KANBASH_CLAUDE` | (found on `PATH`) | Full path of the `claude` executable |
| `KANBASH_CODEX` | (found on `PATH`) | Full path of the `codex` executable |
| `KANBASH_CODEX_DAYS` | `30` | How far back Codex sessions are shown |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's own setting; the board reads from the same place |

> Upgrading from **Claude Board** (0.1.x)? Nothing to change: the old `CLAUDE_BOARD_*` variables, the `~/.claude-board` data folder and keychain items still work. Run `npm run service:install` once to replace the old service. See the [changelog](CHANGELOG.md).

## Documentation

- [Reference](docs/reference.md): columns, inbox rules, subagents, worktrees, changes, terminal keys, spec delivery, data sources, limits.
- [Architecture decisions](docs/adr/).
- [Changelog](CHANGELOG.md).

## Security

The board opens terminals and runs `claude` as you. Treat its token like an SSH key.

- Listens on `127.0.0.1` only, checks the `Host` header (DNS-rebinding guard), and refuses cross-origin writes and WebSockets.
- Every request needs the token cookie (`HttpOnly`, `SameSite=Strict`). The data folder is `0700`, its files `0600`.
- The token is printed only to an interactive terminal, never to a service log.
- Hosting services (GitHub, GitLab, Bitbucket pull requests) are off until you turn a host on, and read only.

**Rotate the token** when it may have leaked: delete `~/.kanbash/token`, restart, and open the new link from `npm run url`.

Known risks, the full rule list, and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Limits

- An interactive session running in another terminal window cannot be mirrored. Its card shows status and transcript data, and offers to resume a copy.
- The board relies on Claude Code internals (`~/.claude` file formats, `claude agents --json`). Every field is read defensively: a format change shows as missing data, not a crash. Please [open an issue](https://github.com/yommyjooin/kanbash/issues) when something disappears after a Claude Code update.
- Windows is untested. Session-to-session messages were observed on macOS only.
- Status refreshes every 4 s by polling.

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © Yejin Jang

Kanbash is an independent project. It is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic.
