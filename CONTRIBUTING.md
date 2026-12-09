# Contributing to Kanbash

**English** · [한국어](CONTRIBUTING.ko.md)

Thanks for your interest. Bug reports, ideas, docs fixes and pull requests are all welcome.

## Before you start

- **Bugs**: open an [issue](https://github.com/yommyjooin/kanbash/issues/new/choose) with your OS, Node version, `claude --version`, and what you saw. Many bugs come from an agent update that changed a file format; say which agent and version you run.
- **Features**: open an issue first for anything larger than a small fix, so we can agree on the shape before you write code.
- **Security problems**: do not open an issue. See [SECURITY.md](SECURITY.md).

## Set up

```bash
git clone https://github.com/yommyjooin/kanbash.git
cd kanbash
npm install
KANBASH_PORT=4778 KANBASH_DIR=/tmp/kanbash-dev npm start
```

A separate port and data folder keep your development board apart from the one you use every day. There is no build step: edit a file, restart the server (or reload the page for `public/`).

## Project layout

| Path | What it is |
| --- | --- |
| `server.js` | HTTP + WebSocket server, API routes, terminal ptys, `/mcp` |
| `lib/collect.js` | Reads Claude Code sessions from `claude agents` and `~/.claude` |
| `lib/providers/` | Other agents: `codex.js`, `opencode.js`, `antigravity.js` (`observed.js` is shared by the SQLite readers) |
| `lib/agents.js`, `lib/usage.js`, `lib/instructions.js` | Settings → Agents: versions, token usage, instruction files |
| `lib/hosted.js` | Hosted tasks in tmux on the board's own socket |
| `lib/changes.js`, `lib/snapshot.js`, `lib/turns.js`, `lib/touched.js` | Git changes and last-turn snapshots |
| `lib/overlap.js`, `lib/hosting.js`, `lib/prlinks.js` | Same-file warning, opt-in pull request lookup, PR links in agent text |
| `lib/worktrees.js`, `lib/identity.js` | Worktree list, add and safe removal; one repository per git common dir |
| `lib/mcp.js`, `lib/messages.js`, `lib/peer.js`, `lib/mcpconfig.js` | Message tools for agents, the messages store, caller identity, "Connect messages" |
| `lib/events.js`, `lib/hookconfig.js` | Status events from agent hooks, "Connect status" |
| `lib/store.js`, `lib/labels.js`, `lib/spec.js` | Board data, labels, spec prompts |
| `lib/platform.js`, `lib/env.js`, `lib/service.js` | OS differences, environment variables, the background service |
| `public/` | The browser app: plain HTML, CSS and JavaScript, no framework. `office.js` and `office-world.js` draw the office |
| `public/i18n.js` | All UI strings, Korean and English |
| `desktop/` | The Electron desktop app; its build tools stay in this folder |
| `scripts/` | `mcp-stdio.js` and `notify.js` (run by agents), service, worktrees, smoke run, zip, icons |
| `test/` | `node:test` suites; `test/fixtures/` holds stand-in agent CLIs |
| `docs/adr/` | Architecture decision records |

## Guidelines

- **No build step, few dependencies.** Plain Node (20+) on the server and plain browser JavaScript in `public/`. Ask in an issue before adding a dependency.
- **Read agents' files defensively.** They are internals and change without notice. A missing or renamed field must show as missing data, never a crash.
- **Never write an agent's files on your own**, and never run git commands that change a repository behind the user's back (no add, commit, stash, checkout). Board state belongs in the data folder. Agent settings change only through an explicit two-step Apply (see SECURITY.md, rule 9).
- **Keep the security rules** in [SECURITY.md](SECURITY.md#rules). A change that touches the server, the token or the WebSocket needs a note in the pull request on how the rules still hold.
- **Both languages.** Every new UI string goes into both `ko` and `en` in `public/i18n.js`. Docs changes go into both the English and Korean files when both exist (`README.md` / `README.ko.md`, `docs/reference.md` / `docs/reference.ko.md`). If you cannot write one language, say so in the pull request and someone will help.
- **Style**: tabs, single quotes, semicolons, lines up to about 140 characters. Match the code around you.

## Check your change

| Command | What it checks | Needs |
| --- | --- | --- |
| `npm test` | Parsers and the HTTP API. Each test file starts its own board with a temporary home folder and stand-in agent CLIs (`test/fixtures/`) | Node and git. tmux and `sqlite3` for a few tests; they skip without them |
| `npm run smoke` | One short prompt per installed, signed-in agent; the board must read its session file. Catches format changes between agent releases | The agents' CLIs, signed in. Uses a few tokens |

Before you open a pull request:

1. `npm test` passes (CI runs it on Linux and macOS).
2. You walked through [How to check](docs/reference.md#how-to-check) for the parts you touched. Run `npm run smoke` if you changed how an agent's files are read.
3. If you changed the UI, add or update a screenshot in the pull request.

New code comes with tests: add them next to the ones in `test/` for the area you changed.

## Commits and pull requests

- Commit messages follow `type: summary` with types `feat`, `fix`, `docs`, `refactor`, `chore`, for example `fix: keep the board token out of logs`.
- One topic per pull request. Fill in the template.
- Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.

## Code of conduct

Be kind and assume good faith. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
