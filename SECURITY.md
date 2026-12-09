# Security

**English** · [한국어](SECURITY.ko.md)

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub: the repository's **Security** tab → **Report a vulnerability**. Include the version or commit, your OS, and the steps to reproduce.

You will get an answer within a week. Fixes go out as a new release with a note in the [changelog](CHANGELOG.md).

Only the latest release on `main` gets security fixes.

## Threat model

Kanbash opens terminals and runs agents (`claude`, `codex`, `opencode`, `agy`) as you. Anyone who has the board token can run any command as you, in any of your repositories. Treat the token like an SSH key. The board is built for one person on one machine.

## Rules

| # | Rule | Where enforced | Result when broken |
| --- | --- | --- | --- |
| 1 | The server listens on `127.0.0.1` only | `server.js` `listen` | Not reachable from the network |
| 2 | Every request needs the token cookie (`HttpOnly`, `SameSite=Strict`) | `server.js` request handler | 401 |
| 3 | The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard) | `server.js` request handler | 421 |
| 4 | POST/PUT/DELETE from another origin are refused | `server.js` `sameOrigin` | 403 |
| 5 | A terminal WebSocket needs the token and a same-origin `Origin` | `server.js` `upgrade` | 403 |
| 6 | The data folder is 0700 and its files 0600 (token, board data, service log), checked at every start | `lib/store.js` `secureDir` | — |
| 7 | The token is printed only to an interactive terminal; a service log gets the address without it | `server.js` `shownUrl` | — |
| 8 | Session text is escaped before it is shown | `public/app.js` `esc` | — |
| 9 | The board writes no agent file by itself. Status hooks edit `~/.claude/settings.json` and `~/.codex/hooks.json` only after two clicks on Apply, with a backup first. Message tools run the agent's own `mcp add` | `lib/hookconfig.js`, `lib/mcpconfig.js` | — |
| 10 | "Stop session" and "Restart all background sessions" ask first | `public/app.js` | — |
| 11 | Agents never get the board token. Hooks and the MCP tools use the agent token (`events-token`), which opens only `/api/events` and `/mcp` | `server.js` `agentToken` | 401 |
| 12 | `/mcp` refuses browsers. A tool call needs a session claim that matches the calling process: the board finds that process from the connection, then checks its parents ([ADR 0003](docs/adr/0003-agent-identity-for-mcp-tools.md)) | `server.js` `mcpRoute`, `identify`; `lib/peer.js` | 403 |
| 13 | No tool takes the caller's identity as an argument | `lib/mcp.js` | — |
| 14 | The first message between two sessions waits for your Allow; messages are rate-limited | `lib/messages.js` | Held / tool error |

## Do not

- Expose the port: no ngrok, tunnels, port forwarding, reverse proxy, or binding to `0.0.0.0`. The board has no TLS and no user accounts.
- Share the sign-in link (`?t=…`) or the `token` file. Browser history keeps the first sign-in link; clear it on a shared computer.
- Run the board on a machine other people log in to, unless only you can read your home folder.

## Rotate the token

When the token may have leaked (pasted somewhere, an old log, a shared machine):

1. Delete `~/.kanbash/token` (or `$KANBASH_DIR/token`; `~/.claude-board/token` on an install from before 0.2.0).
2. Restart: `npm run service:restart`, or stop and run `npm start` again.
3. Open the new link from `npm run url`. The old cookie and link stop working.

## Known risks

| Risk | Note |
| --- | --- |
| Prompt injection between sessions | A session that read a hostile file can send instructions to another session. The receiver sees them marked "from another session", not from you; that is a hint, not a guarantee |
| Browser extensions | An extension with access to all sites can read and drive this page |
| Dependencies | `node-pty`, `ws`, `@xterm/*`, pinned in `package-lock.json` |
| Other local programs running as you | They can read your files, the token included. The board does not defend against your own user account |
| An agent with a shell | It can read the board token and open a terminal, or start a program under another session's process to speak as it. The identity check stops a model that only edits the claim. Allow / Block on first contact shows you each new pair |

## Past issues

- Before 0.1.1 (2026-12-08), the service log stored the sign-in link readable by other local users. If you ran an older copy as a service, rotate the token.
