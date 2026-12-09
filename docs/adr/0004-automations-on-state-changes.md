# ADR 0004 — Automations on task state changes

- Status: **Accepted** (Gini, 2026-12-09: "①로 진행해줘" on the proposal of decision U19: repository start and cleanup commands, and per-template checks and auto review on In Review).
- Review: `docs/reviews/2026-12-09-phase-u.md` → decisions U18, U19
- Plan: `docs/plans/multi-agent.md` → W4 (per-repository setup and cleanup), Phase U

## Summary

The board runs commands that the user typed in the board, at three moments of a task: start, In Review, and removal. Commands come only from the board's own data, never from a repository. Each command runs once by itself only after the user allowed that exact text. Every run is visible: on the card, in the drawer and in a log file. Automations are off until the user turns them on.

## Terms

| Term | Meaning |
| --- | --- |
| Automation | A command the board runs without a click, at one trigger |
| Repository script | A start or cleanup command saved per repository root (Settings → Repositories and worktrees) |
| Template automation | Saved in a template (decision U18): a check command and an auto review, both on In Review |
| Trigger | `start` (the task's worktree exists, before the agent starts), `review` (a new `result:` line), `remove` (Remove, before the worktree goes) |
| Allowed text | The exact command text the user allowed. Stored as its SHA-256 in the board data |
| Run | One execution: id, card key, trigger, command, start, end, exit code, log path |

## Rules

| # | Rule | Where enforced | Status / failure |
| --- | --- | --- | --- |
| A1 | A command comes only from the board data (`board.json`): Settings or a template. The board never reads a command from a repository file | `lib/automations.js` | — |
| A2 | Automations run only while Settings → Automations is on. The default is off | `lib/automations.js` | Run skipped, card note "Automations are off" |
| A3 | A command runs by itself only when its exact text is allowed. A new or changed text waits for the user's OK on the card (Allow once / Always allow / Skip) | `lib/automations.js`, drawer, In Review | Card note "Waiting for your OK" |
| A4 | A command runs in the task's worktree (else its folder) with the user's shell and environment, with a time limit: start 10 min, check 15 min, cleanup 2 min | `lib/automations.js` | Exit "timeout"; the process group is killed. No folder (2026-12-09, CR-09): a check is skipped with note `no-folder`; `exec` refuses to start |
| A5 | Output goes to `<data>/runs/<run id>.log` (0600, at most 1 MB, the tail is kept). The board keeps the last 200 runs | `lib/automations.js`, `lib/store.js` | — |
| A6 | Start: the script runs in the task's terminal pane before the agent starts, so the user sees it. A failure asks: start the agent anyway, or stop | `server.js` start path | — |
| A7 | Review: one check run per new `result:` line. Pass → a green chip; fail → a red chip, and when the template says so, the last 60 lines go to the agent as a message (live sessions the board can type into only). 2026-12-09 (SEC): the message says that the output comes from the repository and is data, not instructions. The output is in a fenced block; a fence marker in it gets spaces, so it cannot end the block | `server.js` review detection, `lib/automations.js` `failureMessage` | Card chip ✓ / ✗ |
| A8 | Auto review: after a pass (or with no check), the board asks the template's reviewer once per `result:` line, with the normal Ask flow | `server.js` | A review card, as with a manual Ask |
| A9 | Cleanup: on Remove, the script runs before the worktree is removed. A failure is shown and does not block the removal | `server.js` remove path | — |
| A10 | A run never starts a second time for the same card and trigger while one runs | `lib/automations.js` | — |

## API

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/automations` | — | `{ enabled, repos: { [root]: { start, cleanup } }, allowed: [sha] }` |
| PUT | `/api/automations` | `{ enabled }` or `{ repo, start, cleanup }` | 200; 400 `bad-command` (over 2000 characters or a NUL) |
| POST | `/api/cards/:key/automation` | `{ run: id, decision: once \| always \| skip }` | 200; 404 unknown run |
| GET | `/api/runs/:id/log` | — | text (tail 64 KB); 404 |
| POST | `/api/cards/:key/automation/rerun` | `{ trigger }` | 201 `{ run }` |

## Decisions

| Decision | Reason |
| --- | --- |
| Commands only from board data, never from the repository | A repository can come from anyone; a file in it must not run on the user's machine without a click |
| Allow by exact text (hash), asked on the card at the first run | The user sees the real moment and the real folder; a changed command asks again |
| Off by default, one switch | One user; the switch stops everything at once |
| Start runs in the visible pane | `npm ci` can take minutes; the user must see why the agent has not started |
| Send failures back is per template and off by default | It types into the agent's session: the user chooses it |
| 2026-12-09 (SEC): a failure message marks the check output as data and fences it | Output comes from the repository. Without a mark, the agent reads it as the user's words, so a hostile test output could give it instructions |

## How to check

1. `npm test` → `test/automations.test.js`: triggers, allow flow, timeout, log tail, no repository read.
2. On a throwaway board: turn Automations on, set a start command, start a task, see the output in the pane.
3. Give a template the check `node -e "process.exit(1)"`, send a `result:`, see the red chip and the log.
