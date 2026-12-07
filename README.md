# Claude Board

A local kanban for every Claude Code session on this machine. Click a card to open its terminal and keep working. Decisions the sessions wait on collect in one inbox.

## Run

```bash
cd ~/Development/claude-board
npm install              # once; postinstall makes node-pty's helper executable
npm start                # foreground; prints the URL with the token and opens it
npm run service:install  # or: always on via launchd (starts at login, restarts on exit)
npm run url              # print the board URL again
```

With the service installed, do not run `npm start` as well: it finds the port in use, prints the URL, opens it, and exits. The service runs `/opt/homebrew/bin/node` when it exists (an nvm path breaks when the nvm default changes). After pulling new code: `npm run service:restart`.

The token lives in `CLAUDE_BOARD_DIR/token` (mode 0600) and survives restarts. Open the URL once; the cookie keeps you signed in, so `http://127.0.0.1:4777/` works as a bookmark.

Docker is not used on purpose: the board must run the host `claude` binary with the host keychain login, read `~/.claude`, reach the daemon, and open shells in host repos. A container would need all of that mounted back in.

| Variable | Default | Use |
| --- | --- | --- |
| `CLAUDE_BOARD_PORT` | `4777` | Listen port (always `127.0.0.1`) |
| `CLAUDE_BOARD_DIR` | `~/.claude-board` | Board data: token, specs, backlog cards, dismissed inbox items, service log |
| `CLAUDE_BOARD_ROOTS` | `~/Development` | `:`-separated folders scanned (depth 2) for the repo picker; the first is the start folder for "repository unknown" |

## Terms

| Term | Meaning |
| --- | --- |
| Card | One Claude Code session, or one backlog task made on the board |
| Spec | Goal, doing now, do, don't, done when, how to verify. Stored by the board, not by Claude Code |
| Inbox item | Something a session waits on you for |
| Background session | A session the Claude daemon runs (`claude --bg`); the board can attach to it |
| Interactive session | A session running in some terminal window; the board cannot take over that window |
| Subagent | An `Agent` tool call inside a session. Shows as a child row under its card |
| Worktree | A session or subagent working in `.claude/worktrees/<name>`. Grouped under its original repository |

## Columns

| Column | Rule |
| --- | --- |
| 대기 | Board card not started |
| 진행 중 | Job state `working` or process status `busy` |
| 내 확인 필요 | Anything in the card's needs list (see Inbox) |
| 유휴 | Process alive, nothing pending |
| 완료 · 중단 | Job `done`/`failed`/`stopped`, or the process is gone |

## Subagents

Each card lists up to 6 running or failed subagents and counts the rest. Click a row for the full list (the "에이전트 · 통신" tab, filterable).

| Status | Rule (first match wins) |
| --- | --- |
| 완료 | `<task-notification>` with `completed`, or a foreground call returned a result |
| 실패 | Notification `failed`, or the tool result is an error (the reason is shown) |
| 중지 | Notification `stopped`/`killed` |
| 응답 없음 | Still "running", but the parent session is gone or nothing moved for 15 min |
| 실행 중 | Otherwise |

A background subagent's tool result only says "launched". Its real end arrives later as a `<task-notification>` in the parent transcript.

## Worktrees

- A card working in `.claude/worktrees/<name>` gets a `⑂ <name>` chip.
- A subagent counts as a worktree run when it was started with `isolation: "worktree"` or works in a different worktree than its parent.
- "저장소별 묶기" groups cards by original repository (from the transcript's `worktree-state`, or the path before `/.claude/worktrees/`).

## Session ↔ session messages

"다른 세션에 말 걸기" (card details) or "+ 세션 간 대화 시작" (통신 현황) asks one session to message another.

1. Pick the sender, the receiver and the message. "⇄" swaps the direction.
2. The board types an instruction into the **sender**: find the receiver with `ListAgents`, then `SendMessage` the pasted text. "미리보기" shows the exact instruction.
3. The receiver gets it as `<cross-session-message from="uds:/tmp/cc-socks/<pid>.sock" from-name="<name>">`, marked as coming from another session, not from the user.
4. With "답이 오면 … 요약해 주기" on, the sender waits for the reply and summarizes it in its last message.
5. 통신 현황 shows one thread per session pair: "답 기다리는 중" until the other side writes back, then "답 받음".

| Sender | Delivery |
| --- | --- |
| Open in a pane | Typed into that pane |
| Background session | `claude attach` in a hidden pty, typed, then detached |
| Interactive session in another window | "지시 복사"; paste it in that window |

The board does not send the message itself: Claude Code has no CLI to message a session from outside. The sender session does it, so the message carries a real sender.

## Inbox sources

1. `needs` in `~/.claude/jobs/<id>/state.json` (set by the daemon).
2. An `AskUserQuestion` with no answer yet in the transcript.
3. A `needs input:` line in the last assistant message, when the session is not working.
4. Job state `blocked` with none of the above (shows the job detail).

"처리 완료" hides an item. The same text never comes back. New text from the same session shows as a new item.

## Terminal panel

Click a card to open its session in the panel. Each session gets its own pane.

| Action | How |
| --- | --- |
| Open a session | Click its card. An open session gets focus instead of a second pane |
| Split where you want | Drag a card onto a pane: left/right/top/bottom edge splits that side; centre replaces |
| Split the focused pane | ⌘\\ (right), ⌘⇧\\ (down), or the pane header buttons |
| Resize | Drag any divider, and the bar between board and panel |
| Maximize one pane | ⌘⇧Enter or ⤢ |
| Panel position, size | "오른쪽에 두기"/"아래에 두기", "최대화", Ctrl+\` to show or hide |
| Focus another pane | ⌘⌥ arrow keys |

The layout, panel size and dock side are saved in the browser and restored on reload.

| Card | What its pane does |
| --- | --- |
| Background session | `claude attach <id>`, starts on open |
| Finished interactive session | `claude --bg --resume <sessionId>`, then attach |
| Interactive session still running elsewhere | Asks first: resuming makes a **copy** session (the CLI says so) |
| Backlog card | "세션 시작" runs `claude --bg -n <title>` with the spec as the first prompt, then attaches |

Closing a pane detaches only. A background session keeps running.

### Keys inside a pane

macOS editing keys are mapped to the readline keys Claude Code's input accepts (verified against a live session).

| Key | Sends | Effect |
| --- | --- | --- |
| ⌘← / ⌘→ | `^A` / `^E` | Line start / end |
| ⌥← / ⌥→ | `ESC b` / `ESC f` | Word back / forward |
| ⌘⌫ / ⌥⌫ | `^U` / `^W` | Delete to line start / previous word |
| ⇧Enter | `ESC CR` | Newline in the input |
| ⌘K, ⌘↑, ⌘↓ | (local) | Clear, scroll to top, scroll to bottom |

## Editing a card's spec

| Session | "저장" | Delivery |
| --- | --- | --- |
| Backlog card | Saved on the card | Sent as the first prompt at start |
| Background session | Board only; the session does not know | "저장하고 세션에 전달" types the change into the session (queued if it is busy) |
| Interactive session in another window | Board only | "전달 문구 복사", then paste it in that window |

Delivery types one lead sentence as the user's own words, then pastes the card. A message that is only a paste reads as quoted material, and the session does not treat it as an instruction (observed 2026-12-07).

## Archive

"보관" hides a card from the board and its items from the inbox. The session keeps running and nothing is deleted. Turn on "보관함 포함" to see archived cards; "보관 해제" brings a card back.

## New task: repository unknown

- The folder field suggests every git repo under `CLAUDE_BOARD_ROOTS`, newest activity first, plus chips for recently used folders.
- "저장소를 모름 — Claude가 찾게 하기" starts the session in the first root. Its first prompt tells it to find the repository, state the path with evidence, and write `needs input:` (→ inbox) when two candidates fit equally.

## Claude Code updates

"Claude vX" in the top bar runs `claude update` in a pane. Sessions already running keep the old binary until "백그라운드 세션 모두 재시작" (`claude respawn --all`, asks first and warns when sessions are working).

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
| Subagent end | `<task-notification>` (`<tool-use-id>`, `<status>`, `<summary>`) in the parent transcript |
| Worktree | `worktree-state` records in the transcript; subagent `cwd` lines |
| Session ↔ session messages | `SendMessage` to a non-subagent name, `<cross-session-message from=… from-name=…>`. The nth sent copy pairs with the nth received copy, so a repeated message stays two entries |

These are Claude Code internals. Every field is read defensively; a format change shows as missing data, not a crash.

## Rules

1. The server listens on `127.0.0.1` only. Enforced in `server.js` `listen`.
2. Every request needs the per-start token cookie (401 otherwise). A wrong `Host` gets 421 (DNS-rebinding guard).
3. Cross-origin POST/PUT/DELETE get 403. WebSocket upgrades need a same-origin `Origin` (403 otherwise), because the socket spawns shells.
4. The board never writes into `~/.claude`. Its own state is in `CLAUDE_BOARD_DIR`.
5. "세션 중지" runs `claude stop <id>` after a confirm dialog.
6. The token file is created with mode 0600.

## Spec drafting

"트랜스크립트로 초안 작성" sends a digest (first request, latest prompt, task list, last reply) to `claude -p --model haiku` with tools off. Review the draft, then save. A new board card sends its spec to the session as the first prompt and asks for `needs input:` / `result:` lines and a task list, so the card can track it.

## How to check

1. `npm start`, open the URL. The columns fill within ~2 s.
2. Click a background card. The terminal shows the live session view.
3. `+ 새 태스크` with model `haiku` → "추가하고 바로 시작". A session starts and attaches; the card moves to 진행 중, then 완료.
4. Drag a second card onto the right edge of the first pane. Two panes show side by side.
5. In a pane type `abc def`, press ⌘←, type `X`. The input line reads `Xabc def`.
6. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4777/api/board` → `401`.
7. Start two sessions (`haiku`). In one card's details, "다른 세션에 말 걸기" → the other, "What is 6 times 7?". Within ~30 s 통신 현황 shows the question and the reply, marked "답 받음" (verified 2026-12-07).
8. Turn on "저장소별 묶기". Worktree cards sit under their original repository with a `⑂` chip.

## Limits

- An interactive session running in another terminal window cannot be mirrored. Its card shows status, transcript data and the copy option.
- Hangul in the terminal shows small gaps when no Korean monospace font (e.g. D2Coding) is installed.
- Status refreshes every 4 s by polling.
