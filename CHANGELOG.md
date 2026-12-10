# Changelog

All notable changes to Kanbash. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **More agents.** opencode and Antigravity (`agy`, unverified) sessions on the board, read-only, next to Claude Code and Codex. Codex, opencode and Antigravity tasks start from the board as hosted tasks in tmux on the board's own socket, and survive a board restart.
- **Settings → Agents.** Per agent: CLI path and version, versions seen in sessions, default model, sign-in, token usage for 24 hours and 7 days, and the instruction files each agent reads.
- **Messages between agents.** MCP tools (`list_sessions`, `send_message`, `read_messages`, `report_status`, `ask_user`, `propose_task`). The first message between two sessions waits for your Allow. The board checks which process calls ([ADR 0003](docs/adr/0003-agent-identity-for-mcp-tools.md)).
- **Status hooks.** Settings → Agents → Connect status: a waiting session moves to In Review within a second.
- **In Review** replaces "Needs you", with "Mark reviewed", "Mark all results reviewed" and a ✓ until the session does something new. "In Progress" replaces "Working".
- **New task form.** "Draft the card" from a description, templates, Edit or Read-only mode, an own worktree with a base branch, a done-when checklist on the card.
- **Ask for a review.** A read-only review card for Claude or Codex with the card's changes.
- **Labels** and a filter row (agents, repository, label), stale chips, "Archive Done older than…", "Show n more" in Done.
- **Worktrees.** One repository per git common dir, Settings → Worktrees with safe removal, `npm run worktrees`.
- **Office view.** The same board as a walkable office.
- **Desktop app** (macOS build; Windows and Linux configured) with a tray, notifications and a hotkey ([ADR 0002](docs/adr/0002-desktop-shell-over-the-service.md)), and the board as an installable web app.
- **Panes.** Move a pane by dragging its title bar or with the keyboard; in-app dialogs, avatars and keyboard access.
- One board per data folder (`board.lock`); the next free port when 4777 is taken, remembered in `port`.
- `npm test` (Node's test runner, stand-in agent CLIs) and `npm run smoke` (one short prompt per installed agent).
- **Task templates** you can edit (Settings → Templates), with "Save as template…" in the new task form.
- **Automations**, off by default: a repository start command, a template check command when a task reports a result (with an optional reviewer, and failures sent back to the agent), and a cleanup command before a worktree is removed. A command runs only after you allow its exact text ([ADR 0004](docs/adr/0004-automations-on-state-changes.md)).
- **One-time sign-in code**: the browser the board opens gets a code that works once for 60 seconds, never the token, and the port probe no longer sends the token ([ADR 0005](docs/adr/0005-one-time-sign-in-code.md)).
- **Settings** grouped in two panes with search. "Sessions an agent can see": all, or the same repository only.
- **Office**: a meeting room where results are presented, people and dinosaurs, and pets.
- Multi-select filters for repositories and labels; a label chip input; a grouped drawer menu.
- Claude's trust question for a new repository is answered in the task's pane ("Trust here and start").
- **Terminal links.** ⌘-click or Ctrl-click a link or file path in a pane: web addresses open in a tab, files and folders only in your editor (never with the OS default app), with `file:line` for VS Code, Cursor, Windsurf, Zed and Sublime Text. Security rule 19.
- **Edit a task before it starts.** A Backlog task that has not started opens in the New task dialog to edit (drawer "Edit", ⋯ → Edit, or `e`). `PATCH /api/cards/:key` checks fields with the same rules as `POST /api/cards` and answers 409 `started` once the task has started.
- **Theme setting.** System, Light or Dark in Settings → General and the ⋯ menu, stored per browser. It applies at once, also to the office and open terminals, with no flash on load.
- **Give a pet to a session** in the office, and take it back.
- **In Review items in three types** (question, permission, result) with one set of actions; an Answer button on the card and in the drawer; "Close unanswered" for questions; a key `r` for the In Review panel and `/`, `n`, `j`, `k`, `?` board keys.

### Changed

- **Sign-in key instead of a cookie** ([ADR 0006](docs/adr/0006-sign-in-key-in-local-storage.md)): the page trades the one-time code (or a printed link, 10 minutes) for a key kept in `localStorage` for 30 days and sent in `X-Kanbash-Key`. No answer sets a cookie any more, so no other local program on `127.0.0.1` can receive it. An old `cb_token` cookie is traded once and deleted. `npm run url` prints a link with a one-time code, and the install no longer prints the token.
- Failed check output goes to the session in a fenced block, marked as repository data.
- The server's routes moved into modules under `lib/routes/` behind a route table; the automation flow is in `lib/automation-flow.js`.
- UX: the top bar fits 1024 px, the office fits its view, muted text has more contrast, drawer tabs are a real tablist, the Changes pane keeps 320 px, an expired sign-in link says why, and a template shows what it sets.

- A code review (CR-01 to CR-55) fixed robustness, security and speed: atomic `board.json` and `turns.json` writes that keep a corrupt file aside, an error boundary (500 / 413 / 400 instead of a crash), control characters stripped from typed text, `cmd.exe` argument quoting on Windows, bounded caches, a cached board build shared by open tabs, and polling paused in hidden tabs.
- The background service code moved to `lib/service.js`; `scripts/service.js` is a thin wrapper.
- `KANBASH_OPENCODE`, `KANBASH_AGY`, `KANBASH_EXTRA_PATH` and `KANBASH_TMUX` join the settings; like the others, the `CLAUDE_BOARD_*` names still work.
- CI runs macOS on Node 22 only.
- A sign-in key or code made just before the clock steps back (time sync) is no longer refused: the expiry check allows 60 s of skew.

## [0.2.0] - 2026-12-08

First public release.

### Changed

- Renamed from **Claude Board** to **Kanbash**. Kanbash is an independent project, not affiliated with Anthropic.
- Environment variables are now `KANBASH_*` (`KANBASH_PORT`, `KANBASH_DIR`, `KANBASH_ROOTS`, `KANBASH_CLAUDE`, `KANBASH_CODEX`, `KANBASH_CODEX_DAYS`).
- The data folder is now `~/.kanbash`.
- The background service is now `local.kanbash` (macOS) / `kanbash.service` (Linux).
- Hosting tokens are stored in the keychain under the service name `kanbash`.
- `npm run pack` writes `dist/kanbash-<version>.zip`.

### Upgrading from Claude Board 0.1.x

Nothing breaks:

- The old `CLAUDE_BOARD_*` variables still work when the matching `KANBASH_*` one is not set.
- An existing `~/.claude-board` folder keeps being used (token, cards, settings, snapshots) as long as `~/.kanbash` does not exist. To move it: stop the board, `mv ~/.claude-board ~/.kanbash`, start it again.
- Keychain items stored under `claude-board` are still read.
- Run `npm run service:install` once: it removes the old `local.claude-board` / `claude-board.service` and installs the new one.

### Added

- README and reference in English and Korean, screenshots and a demo video.
- License (MIT), contributing guide, security policy, code of conduct, issue and pull request templates, CI.

## [0.1.1] - 2026-12-08

### Added

- Pull requests from GitHub, GitLab and Bitbucket Cloud on cards, opt-in per host and read only ([ADR 0001](docs/adr/0001-hosting-service-access.md)).
- Base branch of any name, chosen per repository.
- Same-file warning when two worktrees of one repository change the same files or lines.
- Changes pane with last-turn, uncommitted and whole-branch diffs; it follows the focused terminal.
- Code changes in every repository a session works in.
- Layout presets, view switches and "Open in editor".
- Codex sessions as read-only cards.
- Remove a background session from the drawer.

### Fixed

- The board token no longer reaches service logs or other local users.
- Last-turn snapshots are kept small with generations and expiry.
- Git reads are portable and never take the repository's index lock.

## [0.1.0] - 2026-12-08

### Added

- Local kanban of every Claude Code session, with attachable split terminals, an inbox, task specs, subagent status, worktree grouping, session-to-session messages, a terminal window, and Korean and English UI.

[Unreleased]: https://github.com/yommyjooin/kanbash/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/yommyjooin/kanbash/releases/tag/v0.2.0
[0.1.1]: https://github.com/yommyjooin/kanbash/commits/v0.2.0
[0.1.0]: https://github.com/yommyjooin/kanbash/commits/v0.2.0
