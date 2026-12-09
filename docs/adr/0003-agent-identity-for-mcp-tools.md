# ADR 0003 — Agent identity for the board's MCP tools

- Status: **Accepted** (Gini, 2026-12-08: "플랜 반영하고 진행" on review list R1–R15, which includes the peer-process check R7). It changes rule S1 of `docs/plans/multi-agent.md`: hosted sessions get no per-session token.
- Plan: `docs/plans/multi-agent.md` → Phase 4, security rules S1–S6, decision D4

## Summary

Agents reach the board's tools only through `scripts/mcp-stdio.js`. The shim reads the agent token from the data folder. It sends a claim about its session, never taken from tool arguments. The board finds the calling process from the connection itself and checks the claim against that process and its parents. Every session uses this one path, hosted or not. Hosted sessions get no per-session token.

## Terms

| Term | Meaning |
| --- | --- |
| Agent token | `<data>/events-token` (0600): accepted on `/api/events` and `/mcp` only. Never the board token |
| Shim | `scripts/mcp-stdio.js <claude|codex> [--dir <data>]`: the MCP server the agent starts over stdio |
| Claim | The `X-Kanbash-Claim` header the shim sends: `{agent, session}` (Claude) or `{agent}` (Codex). The Claude `session` is a hint only (CR-33, 2026-12-09) |
| Sessions file | `~/.claude/sessions/<pid>.json`: Claude Code's own record of a live Claude process and its session id. `procStart` is the process start time (`ps -o lstart=` in UTC) |
| Caller | The process at the other end of the `/mcp` connection: `lsof -iTCP@127.0.0.1:<client port>`, the end that is not the board (`lib/peer.js`) |
| Parent chain | The caller and up to 7 of its parents, from one `ps -axo pid=,ppid=,comm=` call |
| Writer lock | `<CODEX_HOME>/thread-writer-locks/<thread id>.lock`: Codex holds it open while a process writes that thread (spike D-3) |

## Context

- Spike (2026-12-08, Claude Code 2.1.339, Codex 0.174.0, macOS):
  - Claude Code gives each stdio MCP server `CLAUDE_CODE_SESSION_ID` (its own session id). ~~and `CLAUDE_PID`~~ Correction (C16, 2026-12-09, Claude Code 2.1.337 and 2.1.339): Claude Code does not give `CLAUDE_PID` to MCP servers. The spike ran inside a Claude session, so the server inherited the outer session's value.
  - Claude Code keeps `~/.claude/sessions/<pid>.json` (`pid`, `sessionId`, …) for each live Claude process. The MCP server's parent is that process.
  - Codex gives no id variables. For `codex exec` and the Codex TUI, the MCP server's parent is the Codex process. That process holds the writer lock of the thread it writes.
  - The Codex app-server daemon holds the locks of many threads.
- A model with a shell can read every file of the user, the board token included. So no token can stop a hostile agent from claiming another session. What a token can do is keep the model out of the identity choice.
- A per-session token for hosted sessions needs the token in the agent's environment. Codex passes only a short list of variables to MCP servers, so it also needs `env_vars` config. Then the board must store a token per task across restarts.

## Decision

1. **One path for every session.** The board's tools reach an agent only through the shim. Hosted Codex tasks get it through `-c mcp_servers.kanbash.*` on their command line, with no write to `config.toml`. Other sessions get it from "Connect messages" (rule 6).
2. **No identity in tool arguments.** No tool takes a session, sender or agent argument (S3). The model cannot choose who it speaks as.
3. **The caller comes from the connection, not from the claim** (review R7, 2026-12-08). The board finds the caller with `lsof` and its parent chain with `ps`. A pid in the claim only counts when it is in that chain.
4. **Claude identity** (changed 2026-12-09, C16; changed 2026-12-09, CR-33 and CR-36). The shim sends `CLAUDE_CODE_SESSION_ID` as a hint. The board checks three things:
   1. The nearest process in the caller's parent chain with a sessions file is the Claude process. The walk stops there, so a Claude started inside another Claude is never taken for the outer one. A file whose `procStart` is not the start time of the live process with that pid is skipped: a dead process left it, and the pid now runs another program (CR-36).
   2. ~~That file's `sessionId` equals the claimed session.~~ That file's `sessionId` is the session (CR-33, 2026-12-09). The claim does not decide: the shim reads `CLAUDE_CODE_SESSION_ID` once, so after `/clear` or `/resume` it names the old session and every tool call failed with `bad-claim`. The process chain stays the authority (rule 3), so this opens no impersonation: a caller still gets only the session of the Claude process above it.
   3. A Claude card with that session id exists. When the board knows the card's pid, it equals the Claude process.
5. **Codex identity.** The shim sends only `{agent: "codex"}`. The board takes the nearest process named `codex` in the caller's parent chain and stops there. It asks `lsof` which writer locks that process holds. Exactly one lock gives the thread id. No lock, or more than one lock (the app-server daemon), is refused. A Codex started inside another Codex is never taken for the outer one.
6. **Refusals.** A claim that does not check out gets HTTP 403 with a JSON-RPC error (`code -32001`, `data` = the reason code below). The shim turns it into a tool error, so the model reads the reason.
7. **Connect messages.** Settings → Agents shows the exact command, `claude mcp add --scope user kanbash -- …` or `codex mcp add kanbash -- …`. Two clicks run it. The board reads the config files but does not write them (D1). The command holds no token (S4).
8. **Per-session tokens are not built.** They give nothing more than rule 5 for Codex. For Claude, the session would still be a claim from Claude Code's own environment.

### Reason codes

| Code | Meaning |
| --- | --- |
| `no-claim` | No claim header: the call did not come through the shim |
| ~~`no-session`~~ | ~~This Claude Code version does not give `CLAUDE_CODE_SESSION_ID`~~. Not sent since CR-33 (2026-12-09): the claim is a hint |
| `peer-unsupported` | No `lsof` (Windows): the board cannot see the caller |
| `peer-none`, `peer-many` | `lsof` found no caller, or more than one |
| `not-claude` | No process above the caller has a sessions file |
| `bad-claim` | ~~The nearest sessions file names another session, or~~ The card names another pid (CR-33, 2026-12-09) |
| `not-codex` | No process named `codex` above the caller |
| `codex-unsupported`, `codex-none`, `codex-many` | `lsof` missing; the Codex process holds no lock; it holds more than one |
| `not-on-board` | No card for the session yet |

## Consequences

- A process that runs as the user can still claim a session: it can start itself under that session's process, or read the board token and open a shell. The check stops a model that only edits the claim, and a process that is not under the session it names. It is listed in README "Known risks".
- Every new caller costs one `lsof` and one `ps` call (about 45 ms on macOS). The board keeps a checked identity for 5 s per caller and claim.
- Identity needs `lsof` and `ps` (macOS, most Linux). On Windows, every tool call is refused (`peer-unsupported`) until another way exists (D-6).
- A Codex thread is known only after its first turn: Codex creates the lock when it first writes the thread.
- A Codex process killed hard (for example `tmux kill-server`) leaves its lock file behind. A left-over file has no holder, so it matches no process.

## Decisions

| Decision | Reason |
| --- | --- |
| Identity from the process, not a per-session token | Same strength against a shell-capable agent; one path for hosted and observed sessions; no token storage |
| The board, not the shim, maps a Codex process to a thread | The board checks the claim itself |
| The caller from the connection (review R7, 2026-12-08) | A pid in the claim was a free choice of the caller; the connection is not |
| Claude: the nearest sessions file, not `CLAUDE_PID` (C16, 2026-12-09) | Claude Code does not give MCP servers `CLAUDE_PID`; on another Mac every call failed with `no-pid` |
| Claude: the sessions file names the session; the claim is a hint (CR-33, 2026-12-09) | After `/clear` or `/resume` the shim's session id is stale; the process chain already decides (rule 3) |
| A sessions file counts only when its `procStart` matches the live process (CR-36, 2026-12-09) | A file left by a dead process can name a pid that another program now uses |
| Accepted (Gini, 2026-12-08) | "플랜 반영하고 진행" on the review list that includes R7 |
| The shim answers `initialize` and `tools/list` itself | A board that is down does not make the agent mark the server as failed |
| `/mcp` answers JSON only (no event stream, no MCP session) | Delivery is pull-only (rule 5); nothing to push |
| The agent token is the events token | S2 already limits it to `/api/events` and `/mcp`; one secret file less |

## How to check

1. `node --test test/messages.test.js`. The tests show:
   - `/mcp` refuses requests without the agent token, with only the board cookie, and from a browser.
   - Claims fail with `not-claude`, `bad-claim`, `not-on-board`, `not-codex`, `codex-none` and `codex-many`.
   - A missing or stale Claude session id in the claim still gets the session of the process above (CR-33).
   - A sessions file with another process's `procStart` is skipped (CR-36).
   - The nearest sessions file wins: a Claude stand-in under the process of another session is its own session.
   - The Codex identity comes from the writer lock of a stand-in process named `codex` (a symlink to node).
2. With Connect messages on, ask a Claude session to call `list_sessions`. Its own card has `"you": true`.
3. Start a Codex task on the board and ask it to call `list_sessions`. Its own card has `"you": true`.
