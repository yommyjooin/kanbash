# ADR 0003 — Agent identity for the board's MCP tools

- Status: **Proposed** (built 2026-12-08, waits for Gini). It changes rule S1 of `docs/plans/multi-agent.md`: hosted sessions get no per-session token.
- Plan: `docs/plans/multi-agent.md` → Phase 4, security rules S1–S6, decision D4

## Summary

Agents reach the board's tools only through `scripts/mcp-stdio.js`. The shim reads the agent token from the data folder. It finds the calling session from its own process, never from tool arguments. The board checks that claim against live process state. Every session uses this one path, hosted or not. Hosted sessions get no per-session token.

## Terms

| Term | Meaning |
| --- | --- |
| Agent token | `<data>/events-token` (0600): accepted on `/api/events` and `/mcp` only. Never the board token |
| Shim | `scripts/mcp-stdio.js <claude|codex> [--dir <data>]`: the MCP server the agent starts over stdio |
| Claim | The `X-Kanbash-Claim` header the shim sends: `{agent, session, pid}` (Claude) or `{agent, pid}` (Codex) |
| Writer lock | `<CODEX_HOME>/thread-writer-locks/<thread id>.lock`: Codex holds it open while a process writes that thread (spike D-3) |

## Context

- Spike (2026-12-08, Claude Code 2.1.339, Codex 0.174.0, macOS):
  - Claude Code gives each stdio MCP server `CLAUDE_CODE_SESSION_ID` (its own session id) and `CLAUDE_PID`.
  - Codex gives no id variables. For `codex exec` and the Codex TUI, the MCP server's parent is the Codex process. That process holds the writer lock of the thread it writes.
  - The Codex app-server daemon holds the locks of many threads.
- A model with a shell can read every file of the user, the board token included. So no token can stop a hostile agent from claiming another session. What a token can do is keep the model out of the identity choice.
- A per-session token for hosted sessions needs the token in the agent's environment. Codex passes only a short list of variables to MCP servers, so it also needs `env_vars` config. Then the board must store a token per task across restarts.

## Decision

1. **One path for every session.** The board's tools reach an agent only through the shim. Hosted Codex tasks get it through `-c mcp_servers.kanbash.*` on their command line, with no write to `config.toml`. Other sessions get it from "Connect messages" (rule 6).
2. **No identity in tool arguments.** No tool takes a session, sender or agent argument (S3). The model cannot choose who it speaks as.
3. **Claude identity.** The shim sends `CLAUDE_CODE_SESSION_ID` and `CLAUDE_PID`. The board then checks three things:
   1. A Claude card with that session id exists.
   2. The pid is alive.
   3. When the board knows the card's pid, the two pids are equal.
4. **Codex identity.** The shim sends its parent pid. The board itself runs `lsof` on that process, and on up to three of its ancestors, to find the writer lock it holds. Exactly one lock gives the thread id. No lock or more than one lock (the app-server daemon) is refused.
5. **Refusals.** A claim that does not check out gets HTTP 403 with a JSON-RPC error. The shim turns it into a tool error, so the model reads the reason.
6. **Connect messages.** Settings → Agents shows the exact command, `claude mcp add --scope user kanbash -- …` or `codex mcp add kanbash -- …`. Two clicks run it. The board reads the config files but does not write them (D1). The command holds no token (S4).
7. **Per-session tokens are not built.** They give nothing more than rule 4 for Codex. For Claude, the session would still be a claim from Claude Code's own environment.

## Consequences

- A process that runs as the user can read the agent token and claim any live session. The same process can read the board token and open a shell, so this rule adds no new exposure. It is listed in README "Known risks".
- Codex identity needs `lsof` (macOS, most Linux). On Windows, Codex tool calls are refused until another way exists (D-6).
- A Codex thread is known only after its first turn: Codex creates the lock when it first writes the thread.
- A Codex process killed hard (for example `tmux kill-server`) leaves its lock file behind. A left-over file has no holder, so it matches no process.

## Decisions

| Decision | Reason |
| --- | --- |
| Identity from the process, not a per-session token | Same strength against a shell-capable agent; one path for hosted and observed sessions; no token storage |
| The board, not the shim, maps a Codex pid to a thread | The board checks the claim itself; the shim sends only a pid |
| The shim answers `initialize` and `tools/list` itself | A board that is down does not make the agent mark the server as failed |
| `/mcp` answers JSON only (no event stream, no MCP session) | Delivery is pull-only (rule 5); nothing to push |
| The agent token is the events token | S2 already limits it to `/api/events` and `/mcp`; one secret file less |

## How to check

1. `node --test test/messages.test.js`. The tests show:
   - `/mcp` refuses requests without the agent token, with only the board cookie, and from a browser.
   - A claim for another process gets 403.
   - The Codex identity comes from the writer lock.
2. With Connect messages on, ask a Claude session to call `list_sessions`. Its own card has `"you": true`.
3. Start a Codex task on the board and ask it to call `list_sessions`. Its own card has `"you": true`.
