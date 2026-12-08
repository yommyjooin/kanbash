# Contributing to Kanbash

**English** · [한국어](CONTRIBUTING.ko.md)

Thanks for your interest. Bug reports, ideas, docs fixes and pull requests are all welcome.

## Before you start

- **Bugs**: open an [issue](https://github.com/yommyjooin/kanbash/issues/new/choose) with your OS, Node version, `claude --version`, and what you saw. Many bugs come from a Claude Code update that changed a file format; say which Claude Code version you run.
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
| `server.js` | HTTP + WebSocket server, API routes, terminal ptys |
| `lib/collect.js` | Reads sessions from `claude agents` and `~/.claude` |
| `lib/changes.js`, `lib/snapshot.js`, `lib/turns.js` | Git changes, last-turn snapshots |
| `lib/overlap.js` | Same-file warning |
| `lib/hosting.js` | Opt-in pull request lookup (GitHub, GitLab, Bitbucket) |
| `lib/providers/codex.js` | Codex sessions |
| `lib/platform.js`, `lib/env.js` | OS differences, environment variables |
| `public/` | The browser app: plain HTML, CSS and JavaScript, no framework |
| `public/i18n.js` | All UI strings, Korean and English |
| `scripts/` | Service install, zip packaging, postinstall |
| `docs/adr/` | Architecture decision records |

## Guidelines

- **No build step, few dependencies.** Plain Node (20+) on the server and plain browser JavaScript in `public/`. Ask in an issue before adding a dependency.
- **Read Claude Code's files defensively.** They are internals and change without notice. A missing or renamed field must show as missing data, never a crash.
- **Never write into `~/.claude`**, and never run git commands that change a repository (no add, commit, stash, checkout). Board state belongs in the data folder.
- **Keep the security rules** in [SECURITY.md](SECURITY.md#rules). A change that touches the server, the token or the WebSocket needs a note in the pull request on how the rules still hold.
- **Both languages.** Every new UI string goes into both `ko` and `en` in `public/i18n.js`. Docs changes go into both the English and Korean files when both exist (`README.md` / `README.ko.md`, `docs/reference.md` / `docs/reference.ko.md`). If you cannot write one language, say so in the pull request and someone will help.
- **Style**: tabs, single quotes, semicolons, lines up to about 140 characters. Match the code around you.

## Check your change

There is no test suite yet. Before you open a pull request:

1. `node --check` passes for every file you changed (CI runs this for all files).
2. Walk through [How to check](docs/reference.md#how-to-check) for the parts you touched.
3. If you changed the UI, add or update a screenshot in the pull request.

Tests for the parsers in `lib/` are a very welcome contribution.

## Commits and pull requests

- Commit messages follow `type: summary` with types `feat`, `fix`, `docs`, `refactor`, `chore`, for example `fix: keep the board token out of logs`.
- One topic per pull request. Fill in the template.
- Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.

## Code of conduct

Be kind and assume good faith. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
