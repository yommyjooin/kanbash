# Changelog

All notable changes to Kanbash. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
