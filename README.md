# Claude Board

A local kanban for every Claude Code session on your machine. Click a card to open its terminal and keep working. Decisions the sessions wait on collect in one inbox. The UI is in Korean or English (KO / EN switch in the top bar).

## Requirements

| Item | Needed |
| --- | --- |
| Node.js | 20 or newer |
| Claude Code CLI | Installed and signed in (`claude --version` works). Background sessions (`claude --bg`, `claude agents`) are what the board shows and attaches to |
| macOS | Nothing else |
| Linux | A C++ toolchain for node-pty: `python3`, `make`, `g++` (Debian/Ubuntu: `sudo apt install build-essential python3`) |
| Windows | Nothing else (node-pty ships Windows binaries). Status: experimental, untested |

## Install and run

```bash
unzip claude-board-<version>.zip && cd claude-board
npm install              # once; builds or unpacks node-pty for this OS
npm start                # prints the board URL (with a token) and opens it
```

Open the printed URL once. A cookie keeps you signed in, so `http://127.0.0.1:4777/` then works as a bookmark. `npm run url` prints the URL again.

## Always on

| OS | Command | What it does |
| --- | --- | --- |
| macOS | `npm run service:install` | launchd LaunchAgent `local.claude-board`: starts at login, restarts on exit |
| Linux | `npm run service:install` | systemd user unit `claude-board.service`. To keep it running after logout: `loginctl enable-linger $USER` |
| Windows | — | No service. Run `npm start` (or add it to Task Scheduler yourself) |

- `npm run service:status`, `service:restart`, `service:uninstall` manage it.
- After you change or update the code: `npm run service:restart`.
- With the service running, `npm start` finds the port in use, prints the URL, opens it and exits.
- The service uses a system node when your current node comes from nvm/fnm, because a version-manager path breaks when that version is removed.
- Logs: `~/.claude-board/server.log` (macOS), `journalctl --user -u claude-board` (Linux).

Docker is not used on purpose: the board must run the host `claude` binary with the host login, read `~/.claude`, and open shells in host repos.

## Settings (⚙ in the top bar)

| Setting | Effect |
| --- | --- |
| Language | Korean or English. Stored per browser. The first visit follows the browser language |
| Repository folders | Folders searched (two levels deep) for repository candidates in "New task". Empty = detected automatically |
| Claude Code CLI | The path the board found, or a warning when it found none |

Repository candidates come from three sources, merged and sorted by latest git activity:

1. Every folder Claude Code has run in (the `projects` keys of `~/.claude.json`; nothing else in that file is read).
2. Git repositories under the repository folders.
3. When no folders are set: common folders that exist (`~/Development`, `~/dev`, `~/code`, `~/src`, `~/projects`, `~/workspace`, `~/repos`, `~/git`, `~/Documents/GitHub`, …) plus the parent folders of the repositories from source 1.

### Environment variables

| Variable | Default | Use |
| --- | --- | --- |
| `CLAUDE_BOARD_PORT` | `4777` | Listen port (always `127.0.0.1`) |
| `CLAUDE_BOARD_DIR` | `~/.claude-board` | Board data: token, specs, backlog cards, dismissed inbox items, settings |
| `CLAUDE_BOARD_ROOTS` | (settings, else detected) | Repository folders, separated by `:` (`;` on Windows). Overrides the Settings list |
| `CLAUDE_BOARD_CLAUDE` | (found on PATH) | Full path of the `claude` executable, when the board cannot find it |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's own setting; the board reads from the same place |

UI labels below are the English ones; switch with KO / EN in the top bar.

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
| Backlog | Board card not started |
| Working | Job state `working` or process status `busy` |
| Needs you | Anything in the card's needs list (see Inbox) |
| Idle | Process alive, nothing pending |
| Done · stopped | Job `done`/`failed`/`stopped`, or the process is gone |

## Subagents

Each card lists up to 6 running or failed subagents and counts the rest. Click a row for the full list (the "Agents · messages" tab, filterable).

| Status | Rule (first match wins) |
| --- | --- |
| Done | `<task-notification>` with `completed`, or a foreground call returned a result |
| Failed | Notification `failed`, or the tool result is an error (the reason is shown) |
| Stopped | Notification `stopped`/`killed` |
| No response | Still "running", but the parent session is gone or nothing moved for 15 min |
| Running | Otherwise |

A background subagent's tool result only says "launched". Its real end arrives later as a `<task-notification>` in the parent transcript.

## Worktrees

- A card working in `.claude/worktrees/<name>` gets a `⑂ <name>` chip.
- A subagent counts as a worktree run when it was started with `isolation: "worktree"` or works in a different worktree than its parent.
- "Group by repo" groups cards by original repository (from the transcript's `worktree-state`, or the path before `/.claude/worktrees/`).

## Session ↔ session messages

"Message another session" (card details) or "+ Start session chat" (Messages panel) asks one session to message another.

1. Pick the sender, the receiver and the message. "⇄" swaps the direction.
2. The board types an instruction into the **sender**: find the receiver with `ListAgents`, then `SendMessage` the pasted text. "Preview" shows the exact instruction.
3. The receiver gets it as `<cross-session-message from="uds:/tmp/cc-socks/<pid>.sock" from-name="<name>">`, marked as coming from another session, not from the user.
4. With "When a reply arrives, have the sending session summarize it for me" on, the sender waits for the reply and summarizes it in its last message.
5. The Messages panel shows one thread per session pair: "Waiting for reply" until the other side writes back, then "Replied".

| Sender | Delivery |
| --- | --- |
| Open in a pane | Typed into that pane |
| Background session | `claude attach` in a hidden pty, typed, then detached |
| Interactive session in another window | "Copy instruction"; paste it in that window |

The board does not send the message itself: Claude Code has no CLI to message a session from outside. The sender session does it, so the message carries a real sender.

## Inbox sources

1. `needs` in `~/.claude/jobs/<id>/state.json` (set by the daemon).
2. An `AskUserQuestion` with no answer yet in the transcript.
3. A `needs input:` line in the last assistant message, when the session is not working.
4. Job state `blocked` with none of the above (shows the job detail).

"Mark as done" hides an item. The same text never comes back. New text from the same session shows as a new item.

## Terminal panel

Click a card to open its session in the panel. Each session gets its own pane.

| Action | How |
| --- | --- |
| Open a session | Click its card. An open session gets focus instead of a second pane |
| Split where you want | Drag a card onto a pane: left/right/top/bottom edge splits that side; centre replaces |
| Split the focused pane | ⌘\\ / Ctrl+\\ (right), ⌘⇧\\ / Ctrl+Shift+\\ (down), or the pane header buttons |
| Resize | Drag any divider, and the bar between board and panel |
| Maximize one pane | ⌘⇧Enter / Ctrl+Shift+Enter, or ⤢ |
| Panel position, size | "Dock right" / "Dock bottom", "Maximize", Ctrl+\` to show or hide, "Open in new window" (see Terminal window) |
| Focus another pane | ⌘⌥ / Ctrl+Alt + arrow keys |

The layout, panel size and dock side are saved in the browser and restored on reload.

| Card | What its pane does |
| --- | --- |
| Background session | `claude attach <id>`, starts on open |
| Finished interactive session | `claude --bg --resume <sessionId>`, then attach |
| Interactive session still running elsewhere | Asks first: resuming makes a **copy** session (the CLI says so) |
| Backlog card | "Start session" runs `claude --bg -n <title>` with the spec as the first prompt, then attaches |

Closing a pane detaches only. A background session keeps running.

### Terminal window

"Open in new window" in the panel bar moves the terminals into their own browser window (another screen, its own size).

1. The board saves the layout, closes its own panes, and opens `/?view=terminals`. That window restores the same panes.
2. While it is open, clicking a card (or "Add and start now", or a Claude Code update) opens the terminal in that window. The board's "Terminal" button reads "Terminal window" and brings it to the front.
3. "Back to board", or closing the window, puts the terminals back in the board with the window's latest layout.
4. One window holds the terminals at a time. A board reload while the window is open does not attach them a second time.

The two windows talk over a `BroadcastChannel` (same browser, same origin). The window sends a heartbeat every 2 s; after 8 s of silence the board takes the terminals back. Allow pop-ups for the board's address if the browser blocks the window.

### Keys inside a pane

Editing keys are mapped to the readline keys Claude Code's input accepts (verified against a live session). The help panel (?) shows the keys of your OS.

| macOS | Windows / Linux | Sends | Effect |
| --- | --- | --- | --- |
| ⌘← / ⌘→ | Home / End | `^A` / `^E` | Line start / end |
| ⌥← / ⌥→ | Ctrl+← / Ctrl+→ | `ESC b` / `ESC f` | Word back / forward |
| ⌘⌫ | — | `^U` | Delete to line start |
| ⌥⌫ | Ctrl+Backspace | `^W` | Delete the previous word |
| ⇧Enter | Shift+Enter | `ESC CR` | Newline in the input |
| ⌘C / ⌘V | Ctrl+Shift+C / Ctrl+Shift+V | (local) | Copy the selection / paste |
| — | Ctrl+C with a selection | (local) | Copy; without a selection Ctrl+C reaches the session as an interrupt |
| ⌘K, ⌘↑, ⌘↓ | Ctrl+Home, Ctrl+End | (local) | Clear (macOS), scroll to top, scroll to bottom |

## Editing a card's spec

| Session | "Save" | Delivery |
| --- | --- | --- |
| Backlog card | Saved on the card | Sent as the first prompt at start |
| Background session | Board only; the session does not know | "Save and send to session" types the change into the session (queued if it is busy) |
| Interactive session in another window | Board only | "Copy message", then paste it in that window |

Delivery types one lead sentence as the user's own words, then pastes the card. A message that is only a paste reads as quoted material, and the session does not treat it as an instruction (observed 2026-12-07).

## Archive

"Archive" hides a card from the board and its items from the inbox. The session keeps running and nothing is deleted. Turn on "Include archived" to see archived cards; "Unarchive" brings a card back.

## New task: repository unknown

- The folder field suggests every repository candidate (see Settings), newest activity first, plus chips for recently used folders.
- "Repository unknown — let Claude find it" starts the session in the first repository folder. Its first prompt tells it to find the repository, state the path with evidence, and write `needs input:` (→ inbox) when two candidates fit equally.

## Claude Code updates

"Claude vX" in the top bar runs `claude update` in a pane. Sessions already running keep the old binary until "Restart all background sessions" (`claude respawn --all`, asks first and warns when sessions are working).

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
5. "Stop session" runs `claude stop <id>` after a confirm dialog.
6. The token file is created with mode 0600.

## Spec drafting

"Draft from transcript" sends a digest (first request, latest prompt, task list, last reply) to `claude -p --model haiku` with tools off. Review the draft, then save. A new board card sends its spec to the session as the first prompt and asks for `needs input:` / `result:` lines and a task list, so the card can track it.

## How to check

1. `npm start`, open the URL. The columns fill within ~2 s.
2. Click a background card. The terminal shows the live session view.
3. "+ New task" with model `haiku` → "Add and start now". A session starts and attaches; the card moves to Working, then Done.
4. Drag a second card onto the right edge of the first pane. Two panes show side by side.
5. In a pane type `abc def`, press ⌘← (Home on Windows/Linux), type `X`. The input line reads `Xabc def`.
6. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4777/api/board` → `401`.
7. Start two sessions (`haiku`). In one card's details, "Message another session" → the other, "What is 6 times 7?". Within ~30 s the Messages panel shows the question and the reply, marked "Replied" (verified 2026-12-07).
8. Turn on "Group by repo". Worktree cards sit under their original repository with a `⑂` chip.

## Share it (make the zip)

```bash
npm run pack   # → dist/claude-board-<version>.zip
```

The zip holds the committed files only (`git archive HEAD`): no `node_modules`, no token, no board data. Commit first; `pack` warns about uncommitted changes. The receiver follows "Install and run".

## Limits

- An interactive session running in another terminal window cannot be mirrored. Its card shows status, transcript data and the copy option.
- Hangul in the terminal shows small gaps when no Korean monospace font (e.g. D2Coding) is installed.
- Status refreshes every 4 s by polling.
- Windows: untested. node-pty and the claude CLI paths are handled, but whether Claude Code's background sessions (`--bg`, `attach`, `agents`) behave the same there is unknown.
- Linux: tested in a container (install, start, terminals). Session-to-session messages rely on Claude Code's own sockets, which were observed on macOS only.
