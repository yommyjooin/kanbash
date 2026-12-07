# Claude Board

A local kanban for every Claude Code session on this machine. Click a card to open its terminal and keep working. Decisions the sessions wait on collect in one inbox.

## Run

```bash
cd ~/Development/claude-board
npm install        # once; postinstall makes node-pty's helper executable
npm start          # prints the URL with a one-time token and opens it
```

| Variable | Default | Use |
| --- | --- | --- |
| `CLAUDE_BOARD_PORT` | `4777` | Listen port (always `127.0.0.1`) |
| `CLAUDE_BOARD_DIR` | `~/.claude-board` | Board data: specs, backlog cards, dismissed inbox items |

## Terms

| Term | Meaning |
| --- | --- |
| Card | One Claude Code session, or one backlog task made on the board |
| Spec | Goal, doing now, do, don't, done when, how to verify. Stored by the board, not by Claude Code |
| Inbox item | Something a session waits on you for |
| Background session | A session the Claude daemon runs (`claude --bg`); the board can attach to it |
| Interactive session | A session running in some terminal window; the board cannot take over that window |

## Columns

| Column | Rule |
| --- | --- |
| 대기 | Board card not started |
| 진행 중 | Job state `working` or process status `busy` |
| 내 확인 필요 | Anything in the card's needs list (see Inbox) |
| 유휴 | Process alive, nothing pending |
| 완료 · 중단 | Job `done`/`failed`/`stopped`, or the process is gone |

## Inbox sources

1. `needs` in `~/.claude/jobs/<id>/state.json` (set by the daemon).
2. An `AskUserQuestion` with no answer yet in the transcript.
3. A `needs input:` line in the last assistant message, when the session is not working.
4. Job state `blocked` with none of the above (shows the job detail).

"처리 완료" hides an item. The same text never comes back. New text from the same session shows as a new item.

## Terminal behaviour

| Card | What the terminal does |
| --- | --- |
| Background session | `claude attach <id>`, starts on open |
| Finished interactive session | `claude --bg --resume <sessionId>`, then attach |
| Interactive session still running elsewhere | Asks first: resuming makes a **copy** session (the CLI says so) |
| Backlog card | "세션 시작" runs `claude --bg -n <title>` with the spec as the first prompt, then attaches |
| Any card | "이 폴더에서 셸 열기" opens a login shell in the session folder |

Closing the drawer detaches only. A background session keeps running. Ctrl+Z inside the attach view also detaches.

## Data sources (read-only)

| Data | Source |
| --- | --- |
| Session list | `claude agents --json --all` |
| Job state, needs, result | `~/.claude/jobs/<id>/state.json`, `timeline.jsonl` |
| Interactive process status | `~/.claude/sessions/<pid>.json` |
| Task progress | `~/.claude/tasks/<sessionId>/*.json` |
| Title, prompts, last reply, PR links, questions | `~/.claude/projects/*/<sessionId>.jsonl` (parsed incrementally) |
| Subagents | `<transcript>/subagents/*.meta.json` and `Agent` tool calls |
| Agent ↔ agent messages | `SendMessage` calls and `<agent-message from=…>` (in-session) |
| Session ↔ session messages | `SendMessage` to a non-subagent name, `<cross-session-message from=…>` |

These are Claude Code internals. Every field is read defensively; a format change shows as missing data, not a crash.

## Rules

1. The server listens on `127.0.0.1` only. Enforced in `server.js` `listen`.
2. Every request needs the per-start token cookie (401 otherwise). A wrong `Host` gets 421 (DNS-rebinding guard).
3. Cross-origin POST/PUT/DELETE get 403. WebSocket upgrades need a same-origin `Origin` (403 otherwise), because the socket spawns shells.
4. The board never writes into `~/.claude`. Its own state is in `CLAUDE_BOARD_DIR`.
5. "세션 중지" runs `claude stop <id>` after a confirm dialog.

## Spec drafting

"트랜스크립트로 초안 작성" sends a digest (first request, latest prompt, task list, last reply) to `claude -p --model haiku` with tools off. Review the draft, then save. A new board card sends its spec to the session as the first prompt and asks for `needs input:` / `result:` lines and a task list, so the card can track it.

## How to check

1. `npm start`, open the URL. The columns fill within ~2 s.
2. Click a background card. The terminal shows the live session view.
3. `+ 새 태스크` with model `haiku` → "추가하고 바로 시작". A session starts and attaches; the card moves to 진행 중, then 완료.
4. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4777/api/board` → `401`.

## Limits

- An interactive session running in another terminal window cannot be mirrored. Its card shows status, transcript data and the copy option.
- Hangul in the terminal shows small gaps when no Korean monospace font (e.g. D2Coding) is installed.
- Status refreshes every 4 s by polling.
