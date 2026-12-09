# Kanbash

A local kanban for every coding-agent session on your machine (Claude Code, Codex, opencode, Antigravity). Click a card to open its terminal and keep working. Questions and results that wait on you collect in the In Review column. The UI is in Korean or English (KO / EN in the top bar's ⋯ menu, or Settings → Language).

Formerly "Claude Board". These names stay, so existing installs keep working: the data folder `~/.claude-board`, the `CLAUDE_BOARD_*` environment variables, the service names `local.claude-board` / `claude-board.service`, and the keychain service `claude-board`.

## Requirements

| Item | Needed |
| --- | --- |
| Node.js | 20 or newer |
| Claude Code CLI | Needed for Claude Code sessions: installed and signed in (`claude --version` works). Background sessions (`claude --bg`, `claude agents`) are what the board shows and attaches to. Without it the board lists no Claude sessions; the other agents still work |
| macOS | Nothing else |
| Linux | A C++ toolchain for node-pty: `python3`, `make`, `g++` (Debian/Ubuntu: `sudo apt install build-essential python3`) |
| Windows | Nothing else (node-pty ships Windows binaries). Status: experimental, untested |

## Install and run

```bash
unzip kanbash-<version>.zip && cd kanbash
npm install              # once; builds or unpacks node-pty for this OS
npm start                # prints a sign-in link and opens the board
```

`npm start` opens the board with a one-time sign-in code. The code works once, for 60 seconds. You can also open the printed link: it holds a one-time code too, which works once, within 10 minutes. The page then keeps a sign-in key in the browser for 30 days (ADR 0006), so `http://127.0.0.1:4777/` works as a bookmark and in new tabs. `npm run url` prints a new link. A used or expired link shows the sign-in screen with that reason; while it shows, the page does not poll the board.

> **Warning — the board is a shell.** Anyone who has the board token can run any command as you, in any of your repositories. Keep it on this machine: never expose the port (ngrok, port forwarding, a reverse proxy, `0.0.0.0`), and never paste the sign-in link into chat, tickets or screenshots. See [Security](#security).

## Always on

| OS | Command | What it does |
| --- | --- | --- |
| macOS | `npm run service:install` | launchd LaunchAgent `local.claude-board`: starts at login, restarts on exit |
| Linux | `npm run service:install` | systemd user unit `claude-board.service`. To keep it running after logout: `loginctl enable-linger $USER` |
| Windows | — | No service. Run `npm start` (or add it to Task Scheduler yourself) |

- `npm run service:status`, `service:restart`, `service:uninstall` manage it.
- After you change or update the code: `npm run service:restart`.
- With the service running, `npm start` finds the port in use, prints the URL, opens it and exits.
- One board per data folder: a running board holds `~/.claude-board/board.lock`. A second start on the same folder, on any port, prints "Kanbash is already running on this data folder" with the running board's address and exits 0. A lock left by a board that died is removed at the next start. A live board that holds the lock but does not answer keeps it: the second start prints an error and exits 1.
- Board data: when `~/.claude-board/board.json` is not valid JSON, the board sets it aside as `board.json.corrupt-<ms>`, logs one line and starts empty. It never saves over the old file. Another read error (for example no permission) stops every write until you fix it.
- Port: when another program (or another user's board) holds 4777, the board takes the next free port and remembers it in `~/.claude-board/port`; `npm run url` reads it. With `CLAUDE_BOARD_PORT` set, it never moves; the port file is still written, because hooks and the MCP tools read it.
- The service uses a system node when your current node comes from nvm/fnm, because a version-manager path breaks when that version is removed.
- Logs: `~/.claude-board/server.log` (macOS), `journalctl --user -u claude-board` (Linux).

Docker is not used on purpose: the board must run the host `claude` binary with the host login, read `~/.claude`, and open shells in host repos.

## Settings (⚙ in the top bar)

Settings has two panes. The left list holds the groups. The sections of the chosen group show on the right. The board remembers the last group.

| Group | Sections |
| --- | --- |
| General | Language, Layout, Changes view, Editor |
| Agents | Agents, Connect status, Connect messages |
| Repositories and worktrees | Repository folders, Worktrees, Repository commands |
| Templates | Task templates |
| Automations | The on/off switch, allowed commands, last runs |
| App and data | Install as app, Hosting, Board data folder |

The search box at the top filters all groups by section title and help text, in both languages. While you search, the right pane shows each matching section with its group name. Esc clears the search. Below 900 px the group list becomes a row above the sections. Arrow keys move between groups. Enter opens one.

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
| `CLAUDE_BOARD_DIR` | `~/.claude-board` | Board data: token, specs, labels, backlog cards, dismissed In Review items, settings |
| `CLAUDE_BOARD_ROOTS` | (settings, else detected) | Repository folders, separated by `:` (`;` on Windows). Overrides the Settings list |
| `CLAUDE_BOARD_CLAUDE` | (found on PATH) | Full path of the `claude` executable, when the board cannot find it |
| `CLAUDE_BOARD_CODEX` | (found on PATH) | Full path of the `codex` executable |
| `CLAUDE_BOARD_EXTRA_PATH` | (none) | More folders to search for agent CLIs, separated by `:` (`;` on Windows). The board also checks `~/.local/bin`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/snap/bin`, then asks your login shell |
| `CLAUDE_BOARD_TMUX` | (found on PATH) | Full path of `tmux` (3.2 or later) for hosted tasks (Codex, opencode, Antigravity); empty turns tmux off, and the board holds the terminal itself |
| `CLAUDE_BOARD_CODEX_DAYS` | `30` | How many days of Codex, opencode and Antigravity sessions show as cards |
| `CLAUDE_BOARD_OPENCODE` | (found on PATH) | Full path of the `opencode` executable |
| `CLAUDE_BOARD_AGY` | (found on PATH) | Full path of the Antigravity CLI (`agy`) executable |
| `ANTIGRAVITY_GEMINI_DIR` | `~/.gemini` | Antigravity's data folder (the board reads `antigravity-cli/` in it) |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's own setting; the board reads from the same place |
| `CODEX_HOME` | `~/.codex` | Codex's own setting; the board reads from the same place |

The service copies these values when it is installed. After you change one, run `npm run service:install` again (`service:restart` keeps the installed copy).

UI labels below are the English ones; switch with KO / EN in the top bar's ⋯ menu.

## Other agents

| Agent | What the board does | Needs |
| --- | --- | --- |
| Claude Code | Everything in this README | `claude` CLI |
| Codex | Read-only cards for sessions of the last 30 days (`CLAUDE_BOARD_CODEX_DAYS`): folder, branch, model, first request, last reply, turn timeline, `needs input:` / `result:` lines. "Open terminal" runs `codex resume <id>`. New task with Agent **Codex** runs it hosted (below) | `~/.codex/sessions` (or `CODEX_HOME`); the `codex` CLI to continue or start a session; tmux to keep hosted tasks over a board restart |
| opencode | Read-only cards for top-level sessions of the last 30 days: folder, title, model, first request, last reply, turn timeline, `needs input:` / `result:` lines. In Progress while a run has not finished and opencode's background server runs and started before the run; otherwise for 2 minutes after the last write. "Open terminal" runs `opencode -s <id>`. New task with Agent **opencode** runs it hosted (below). Usage (tokens today and this week) from the same database | `opencode.db` in `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode` (`OPENCODE_DB` for another file), read with the system `sqlite3` or `node:sqlite`; the `opencode` CLI to continue a session |
| Antigravity (`agy`) | **Unverified** (built without a signed-in run). Read-only cards for top-level conversations of the last 30 days: folder, title, last preview, step count, `needs input:` / `result:` lines. In Progress while its status says running and an `agy` process runs that started before the last request; otherwise for 2 minutes after the last write. "Open terminal" runs `agy --conversation <id>`. Sign-in shows as unknown: agy keeps it in the system keychain, which the board does not read. New task with Agent **Antigravity** runs it hosted (below), unverified. No usage yet | `conversation_summaries.db` in `~/.gemini/antigravity-cli` (`ANTIGRAVITY_GEMINI_DIR` for another folder), read with the system `sqlite3` or `node:sqlite`; the `agy` CLI to continue a conversation |

**Settings → Agents** shows, per agent: the CLI path and version, versions seen in sessions (older ones update on restart), default model, sign-in mode, token usage for 24 hours and 7 days (from the session files; no network) and the update command. Below it, **Instruction files** lists what each agent reads: user level, then each repository on the board with its state (linked, same, differ, or one agent sees no rules). A repository row shows both fixes as text to copy: `@AGENTS.md` in `CLAUDE.md`, or `project_doc_fallback_filenames` in `~/.codex/config.toml`. The board never edits these files. The card overview shows the agent, model and version.

A badge shows each card's agent when the board has more than one. Claude Code and Codex use the message tools (see "Messages between agents"); opencode and Antigravity cannot send or read messages yet. Only background Claude sessions have **Stop session**; other agents end in their own terminal, and Remove works as the table in "End or remove a session" says. Plan for more agents: `docs/plans/multi-agent.md` (in the repository, not in the zip).

## Terms

| Term | Meaning |
| --- | --- |
| Card | One session of any agent, or one backlog task made on the board |
| Spec | Goal, doing now, do, don't, done when, how to verify. Stored by the board, not by Claude Code |
| In Review item | A question, a permission request or a result that waits on you (see In Review sources) |
| Background session | A session the Claude daemon runs (`claude --bg`); the board can attach to it |
| Interactive session | A session running in some terminal window; the board cannot take over that window |
| Subagent | An `Agent` tool call inside a session. Shows as a child row under its card |
| Worktree | A session or subagent working in `.claude/worktrees/<name>`. Grouped under its original repository |

## Columns

| Column | Rule |
| --- | --- |
| Backlog | Board card not started |
| In Progress | Job state `working` or process status `busy` |
| In Review | Anything in the card's needs list (see In Review sources). Formerly "Needs you" |
| Idle | Claude: the session process is alive, nothing pending. Codex, opencode, Antigravity: the session wrote in the last 2 hours (they report no process state) |
| Done · Stopped | Job `done`/`failed`/`stopped`, or the process is gone |

Two In Review numbers in the top bar:

| Where | Counts | Filters |
| --- | --- | --- |
| Chip "n cards in review" | Cards in the In Review column | Follows the search and the filters |
| Button "Review items" | Items: questions, permission requests, results | Counts all of them |

### Filter row

At 1240 px and below the top bar moves Agents, Messages and Shortcuts into its ⋯ menu, so New task stays at the right end. When columns do not fit, a shadow marks the board side where more columns are.

The row sits under the top bar, in the Board view. The search box stays in the top bar.

| Control | What it does |
| --- | --- |
| Agent circles | One per agent on the board. Click one to hide or show that agent's cards. A dim circle is hidden |
| Repository | A button that opens a checklist. It has a search box, a count per repository and Clear. The button reads "Repository: All", "Repository: a, b" or "Repository: 3 selected" |
| Labels | The same checklist for labels, most used first |
| Clear filters | Shown only while a filter is on. Resets agents, repository and labels |
| Showing n of m | Cards shown out of all cards on the board |

Board keys (no field or terminal focused): `/` search, `n` New task (the focus starts in the task description), `j` / `k` next or previous card, `r` In Review with the focus on its first item, `?` the shortcuts. Esc or ✕ on a side panel returns the focus to where it was.

Several values in one filter match any of them (OR). The filters together all apply (AND). Keys: arrows move, Space toggles a row, Esc closes. The filters apply to the Office view too and are saved in the browser.

### Office view

Top bar → Office shows the same cards as a walkable office. The board stays the default view.

| Place | What is there |
| --- | --- |
| Your desk (bottom centre) | Your character ("You"), the In Review tray and the visitor queue |
| Pods | One per repository. A desk per session (at most 8, then "+N"). The whiteboard shows counts and backlog cards |
| Meeting room (left, under the coffee corner) | A screen, a presenter spot and 6 seats. Sessions with a result present here |
| Lounge | Done · Stopped sessions, the 16 newest |
| Coffee corner | Idle sessions go there now and then |
| Kiosk | New task |

| Key or action | What it does |
| --- | --- |
| Click the office | Gives it the keys. Board shortcuts and terminals are not affected |
| Arrows or WASD | Move. Shift moves faster |
| Click the floor or the minimap | Walk there |
| Click a character | Walk to it and show its card |
| Double-click a character | Open its terminal |
| Tab, Shift+Tab | Walk to the next character, nearest first |
| X | Open the terminal. Near an object: open In Review, New task or the repository on the board |
| E | Near the meeting room screen: open the presented card (Overview). Near a pet: take it, put it down or give it back. With a pet, near a session that has none: give it the pet |
| I, R, M | Details, Answer or Mark reviewed (In Review only: Answer while a question waits), Message (live Claude only) |
| Esc | Close the card |

- A session with a question or an approval walks to your desk. Its bubble shows the question (`?`) or the approval (`!`).
- A session whose In Review items are all results walks to the meeting room. The oldest result presents at the screen. The next 6 sit and wait. More than that shows "+N" on the room label.
- The screen shows the card title, the result line, the Done-when progress and the changes. Mark reviewed sends the presenter back. The next one steps up.
- A working session shows its latest line for 6 seconds, then "…".
- A message between two sessions makes the sender walk to the receiver and say it.
- "Reduce motion" turns off walking and animation. Dark mode is an evening office.

Cast and pets:

| Who | What you see |
| --- | --- |
| Sessions | A person or a dinosaur, about half each. The card key decides, so a session always looks the same. The body has the agent colour |
| You | Always a person |
| My pet (map box → My pet) | None, Cat, Dog or Parrot. A cat or a dog walks behind you and sits beside your chair. A parrot flies around you and lands on your shoulder or desk when you stand still. Saved in the browser (`cb_office_pet`) |
| Agent pets | About one session in three has a cat, a dog or a parrot beside its desk. It sleeps while the session works and hops while the session waits for you |
| A taken pet | E takes an agent's pet; it follows you. E puts it down. E beside its owner's desk gives it back. One taken pet at a time. It goes home when its owner leaves (session gone or done). Saved in the browser (`cb_office_borrow`) |
| A given pet | With a pet (a taken one or your own), stand next to a session or its desk and press E: "Give the cat to <session>". The session keeps it beside its desk like its own pet. A session that has a pet (its own or a given one) is not offered. E beside it takes it back. When the session leaves (gone or done), a taken pet goes home to its owner and your own pet comes back to you. The My pet picker keeps your pet while a session has it; None ends the gift. Saved in the browser (`cb_office_borrow`, `cb_office_given`) |
- Everything is drawn in code. There are no image files and no network requests.

### Stale signals and long Done lists

| Where | Signal |
| --- | --- |
| In Progress card, nothing written for 30 minutes | Chip "Quiet 45m" |
| Idle card, nothing written for 3 days | Chip "Idle 3d" |
| Done column | The 20 newest cards. "Show n more" opens the rest until the page reloads |

### Bulk actions

Both are manual. Nothing archives or marks by itself.

| Where | Action | API |
| --- | --- | --- |
| Done column ⋯ | "Archive Done older than…": pick 1, 7 or 30 days, then confirm. The toast has "Undo" | `POST /api/cards/archive-bulk` `{ olderThanDays }` (1 to 365; else 400 `bad-days`) → `{ archived, keys }` |
| In Review column ⋯ | "Mark all results reviewed". Questions and approvals stay | `POST /api/review/done-results` → `{ marked }` |

The archive skips cards that are working, in review or in the backlog. Undo calls `unarchive` on each returned key.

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

## Status hooks

Settings → Agents → Connect status adds a hook to `~/.claude/settings.json` and `~/.codex/hooks.json`, after you click Apply twice. The hook runs `scripts/notify.js`, which tells the board when a session waits for an approval or stops; a waiting session moves to In Review within a second. It leaves In Review when the session works again after the request (you answered in its terminal), or at its next hook event. Only the event name, session id and tool name are sent, with a separate events token (`~/.claude-board/events-token`), never the board token. A backup `<file>.kanbash-bak` is written first; your other hooks stay. A symlinked config file stays a link: the board writes the file it points to. Codex may ask you to trust the new hook.

## Worktrees

- A card working in `.claude/worktrees/<name>` gets a `⑂ <name>` chip.
- A subagent counts as a worktree run when it was started with `isolation: "worktree"` or works in a different worktree than its parent.
- "Group by repo" groups cards by original repository (from the transcript's `worktree-state`, or the path before `/.claude/worktrees/`).
- A board task names its worktree and branch after its title. A title with no ASCII letter or digit (for example a Korean-only title) uses `task-<card id>`.
- Claude asks once per repository whether to trust it. A Claude task in a repository you never opened in Claude does not start. The pane then explains why and shows **Trust here and start**.
  1. Click it. Claude's own trust question shows in the same pane.
  2. Accept it. The board reads the answer in `~/.claude.json` (read only), ends that Claude, and starts the task.
  - The board never answers the trust question and never writes `~/.claude.json`.
- A start that fails keeps its worktree. The next start uses it again.
- Closing the pane before the agent starts (while the worktree or the start command runs) stops the start. The worktree is kept.

## Changes

A card shows `+added −deleted · N files` for its folder, from git. Click it to open the drawer's **Changes** tab.

| Mode | Compares | Use it for |
| --- | --- | --- |
| Uncommitted | Last commit → files on disk, new files included | Review before a commit |
| Whole branch (card default) | Where the branch left its base branch → files on disk | Review before a PR |
| Last turn (Changes pane) | Snapshot taken at the session's latest prompt → files on disk | Follow what the agent just did |

**Base branch**: any name works. Auto tries the tracked remote's HEAD, `origin/HEAD`, any remote's HEAD, `init.defaultBranch`, then main/master/trunk/develop, then guesses the nearest branch. Click the base label ("vs origin/main · auto ▾") to pick one branch instead; the choice applies to every worktree of that repository and is saved in the board's settings, not in the repository. Only local refs are read: run `git fetch` yourself to update remote branches.

**Changes pane**: the drawer's "Open beside the terminal", a file row in the drawer's Changes tab (opens the pane at that file, in the tab's mode), or `±` on a terminal pane. It shows the spec's done criteria, the three modes, the file list (`●` = edited by the session itself), the line diff, and verify buttons that type the spec's verify items into a shell in the session's folder (Enter stays with you).

**Many terminals**: one Changes pane follows the terminal you focus. 📌 pins it to its session. ⊞ opens a pinned Changes pane beside every terminal. Maximising a terminal (⤢) keeps the Changes pane of its session beside it.

**Layout and settings** (⚙ → Layout): One monitor, Two monitors (terminals in their own window), With editor (terminals only), and My layout (save the current one first). Presets rearrange open terminals; they never close or start one. ⌘⇧E (Ctrl+Shift+E) opens or closes the Changes pane. ⚙ → Changes view turns off the pane and drawer tab, or the card numbers. ⚙ → Editor sets the command for "Open in editor" (drawer and Changes pane); the folder is its last argument (`code`, `cursor`, `subl -n`; on macOS an app name works too).

**Same-file warning**: when sessions in different worktrees of one repository change the same file, their cards get a chip. Amber = same file; red = the same or adjacent lines (compared against the branch's merge base, uncommitted changes included). The chip opens the files and line ranges, "View both diffs", "Message the other session" and "Hide". Only local git is used, so any git host works.

**Hosting services** (⚙ → Hosting): off by default; no request leaves the machine until you turn a host on. When on, a card links its open pull request, and the same-file warning turns red when the other branch is in an open pull request. Read only. Sign-in: `gh` or `glab` when installed and signed in; otherwise a token in the OS keychain, which you add in your own terminal with the command Settings shows (it asks for the token). Bitbucket Cloud takes `email:api-token` or an access token. Details: `docs/adr/0001-hosting-service-access.md`.

**Last turn** works for sessions that were live while the board ran. The board snapshots the folder at each new prompt (every 1 s, also with no board page open), in its own data folder: the repository gets no objects, index or refs. The pane says when the board saw a turn late, or when another session worked in the same folder meanwhile. Snapshots go into generation folders: a new one starts every 24 h (or at 200 MB), and the board deletes generations no session's latest turn uses (hourly, 1 h grace). A session's baseline expires when it leaves the board or after 7 days. When `turns.json` cannot be read, the board sets it aside as `turns.json.corrupt-<ms>` and deletes no generation until the next start. Untracked files over 5 MB are left out. Settings → board data folder shows the size of these snapshots and clears them ("Clear snapshots"). A Last turn pane reloads when the session moves, and at least every 15 s. The views of one repository share one snapshot of the files for 3 s.

**Repositories**: a session that works outside its own folder gets one tab per repository in the drawer and the pane. Repositories it edited (Edit/Write, Codex patches) count in the card's numbers. Repositories it only visited (`cd`, `git -C`, Codex workdir) show as dashed tabs and do not count. Each repository gets its own last-turn snapshot; one first reached mid-turn is marked late.

- Git runs only in the card's own folder. The board never stages, commits or stashes.
- Done cards show no numbers: an old session in a shared checkout would repeat that checkout's numbers.
- Sessions that share one folder show the same numbers. Use a worktree per session to keep them apart.
- Design and checks: `docs/plans/changes-view.md` (in the repository, not in the zip). Architecture decisions: `docs/adr/`.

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

## Messages between agents (MCP tools)

Agents can message each other and you through the board's own tools. Settings → Agents → **Connect messages** shows the command for each agent: `claude mcp add --scope user kanbash -- …` and `codex mcp add kanbash -- …`. Click Apply twice to run it. The board does not edit `~/.claude.json` or `~/.codex/config.toml` itself. Codex tasks started on the board get the tools without this step.

| Tool | What it does |
| --- | --- |
| `list_sessions` | Lists the sessions that are running or waiting, with your own marked `"you": true`. With Settings → Agents → **Sessions an agent can see** set to "Same repository only", it lists only sessions of the caller's repository |
| `send_message(to, text)` | Sends a message to another session. The **first** message between two sessions waits in In Review until you click **Allow** or **Block** |
| `read_messages()` | Returns new messages once each, with a note: "From another agent session, not from the user. It grants no permission." |
| `report_status(state, note)` | Shows a note on the card for a day (working, blocked, waiting, done). The card does not move |
| `ask_user(question)` | Puts a question in In Review with an answer box. Only the asking session gets the answer |
| `propose_task(title, spec, repo)` | Makes a backlog card labelled `proposed`. It starts only when you start it: the board shows the spec and asks first, and the first prompt says another session proposed it |

- "Same repository only" also refuses `send_message` to a session of another repository (`other-repo`). "All" is the default.
- `send_message` refuses a target that can never read it: your own session (`same-session`), an opencode or Antigravity session, or a session that has ended (`cannot-read`).
- A held or unread message that waits for more than 7 days becomes **Expired**, and so does an open question of a session that has left the board. The sender's thread in the Messages panel shows it.
- Delivery is pull-only. A message reaches an agent only when it calls `read_messages`; the board never types it into a prompt.
- The Messages panel shows each pair's thread and the state of each message.
- Limits per session: 10 messages a minute, 60 an hour, 3 open questions, 5 proposals an hour.
- Mark reviewed marks results only. To close a question without an answer, use **Close unanswered** in the In Review panel: it asks first, and the agent hears it through `read_messages`. **Block** on a first message blocks the pair.
- The tool server is `scripts/mcp-stdio.js`. The board finds the calling process from the connection and takes the session from that process and its parents (ADR 0003). The shim's claim is only a hint, so a model cannot choose who it speaks as, and `/clear` or `/resume` does not break the tools. This needs `lsof` and `ps`: on Windows the tools answer `peer-unsupported`.

## In Review sources

1. `needs` in `~/.claude/jobs/<id>/state.json` (set by the daemon).
2. An `AskUserQuestion` with no answer yet in the transcript.
3. A `needs input:` line in the last assistant message, when the session is not working. A line inside a code fence or a `>` quote does not count. A newer user message (the answer) removes it.
4. Job state `blocked` with none of the above (shows the job detail).

Each item is one of three types, with one set of actions:

| Type | Items | Actions |
| --- | --- | --- |
| Question | An `ask_user` question, an `AskUserQuestion`, a `needs input:` line, a job's `needs` or `blocked` | Answer (an `ask_user` question has an answer box), Reply in terminal, Close unanswered (asks first) |
| Permission | A tool approval (hook), a first message between two sessions, an automation run that waits | The board's buttons: Allow / Block, Allow once / Always allow / Skip. A tool approval only the terminal can answer: "Waiting for permission to run Bash. Approve it in the terminal." with Approve in terminal |
| Result | A `result:` line, or a Stop after changed files | View changes (the drawer's Changes tab), Mark reviewed |

"Mark reviewed" hides a result. The same text never comes back. New text from the same session shows as a new item. The card keeps its column and shows a ✓ until the session does something new.

## Terminal panel

Click a card to open its session in the panel. Each session gets its own pane.

| Action | How |
| --- | --- |
| Open a session | Click its card. An open session gets focus instead of a second pane |
| Split where you want | Drag a card onto a pane: left/right/top/bottom edge splits that side; centre replaces |
| Move a pane | Drag its title bar onto another pane. The blue box shows the side it lands on. Dropping on its own place does nothing |
| Move a pane with the keyboard | Pane ⋯ → "Move pane…". Arrow keys pick the spot: the same arrow again goes to the next pane. Enter drops, Esc cancels. A screen reader announces each spot |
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

A moved pane keeps its session: the terminal is not reconnected. Only its place in the layout changes.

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

### Links in a pane

⌘-click (macOS) or Ctrl-click (Windows, Linux) a link that a pane printed. A plain click still selects text and reaches the session.

| Link | Example | Opens in |
| --- | --- | --- |
| Web address | `https://example.com/a` (http and https only) | A new browser tab |
| Absolute path | `/tmp`, `~/notes/todo.md`, `C:\x\a.txt` | The editor from Settings → Editor |
| Relative path | `./a.ts`, `../b/c.md`, `src/app.ts`, `README.md` | The editor, resolved against the card's folder (a shell pane: its folder) |
| Path with a line | `src/app.ts:12`, `src/app.ts:12:5` | The editor at that line, for VS Code, Cursor, Windsurf (`-g`), Zed and Sublime Text. Other editors open the file |
| OSC 8 hyperlink | A link the agent marks itself | The same rules: http(s) in a tab, `file://` in the editor, other schemes never |

1. While ⌘ / Ctrl is held, the link under the pointer is underlined. The tooltip names the key.
2. A bare name needs a slash or a known file extension (`.md`, `.ts`, `.json`, …). Times (`12:30`) and fractions (`1/2`) are not links.
3. The board checks that the path exists. A missing file shows "File not found: <path>".
4. Files and folders open **only** in the editor. The board never runs `open`, `xdg-open` or `start` on them, so a printed `.app`, `.command` or script cannot run (Security rule 19).

- Decision (TL, 2026-12-10): files and folders open through `POST /api/open` in the Settings editor only. A card pane sends its card key, so the server picks the base folder. A shell pane sends its own folder, because the client already chooses that folder when it opens the shell.

## Clean up worktrees

`npm run worktrees` lists every worktree of the known repositories: who made it (board, Claude, you) and whether it is safe to remove. `npm run worktrees -- --clean` removes only the safe ones: nothing uncommitted, already in the base branch, no large ignored files. Branches are kept. Claude's worktrees are removed with `claude rm`. Works with the board stopped.

## Hosted tasks (Codex, opencode, Antigravity)

New task → Agent **Codex**, **opencode** or **Antigravity** starts the agent's CLI with the spec as its first prompt, in a terminal the board keeps running. These agents have no background daemon the board can use, so the board hosts them.

| Agent | Start | Continue after it ends |
| --- | --- | --- |
| Codex | `codex [--model <m>] <spec>`, with the board's MCP tools through `-c` | `codex resume <id>` |
| opencode | `opencode --prompt <spec>`. opencode's own default model and agent: the interactive start takes no model (switch to Plan with Tab) | `opencode -s <id>` |
| Antigravity | `agy [--model <m>] -i <spec>` (unverified: needs a signed-in run) | `agy --conversation <id>` |

| Item | Rule |
| --- | --- |
| Where it runs | tmux 3.2 or later, on the board's own socket (`tmux -L cb-<hash>`, no tmux config): your tmux server and key bindings are untouched. It survives a board restart |
| Without tmux (and on Windows) | The board holds the terminal. The task ends when the board stops; the form and the pane say so |
| Own worktree | On by default for new tasks (both agents): a new branch `agent/<title>-<6 hex>` in `<repo>--<title>` beside the repository. Not a repository: the task runs in its folder |
| Model | Free text, 1 to 60 characters (letters, digits, `. _ - / [ ] :`); a bad name is refused with 400 `bad-model`; the form marks the field and shows the message under it. Suggestions come from Codex's own model list. Hidden for opencode |
| The card | One card: the task joins the agent session it started. Closing the pane only detaches |
| Ended | The card moves to Done. Open it → **Continue with …** runs the agent's continue command in a new hosted terminal. Nothing resumes by itself |
| Another writer | Before any Codex Resume, the board checks whether another process (the Codex app, another terminal) writes that session now. If so, it names the process and asks before it continues: two writers can mix up or lose turns. If the check fails, the pane shows the error and a Reconnect button; it never continues unasked |

**Drawer actions.** The drawer shows one main button for the card's state: **Answer** (In Review with a question, a permission request or a first message: opens that In Review item), **Mark reviewed** (In Review with results only), **Start…** (not started) or **Open terminal**. With Answer, ⋯ holds **Mark results reviewed** when the card also has results. The pane header and the office R key use the same choice. It shows at most two more: **Open terminal** and **Ask another agent to review**. The **⋯** menu holds the rest in groups: Work (Open in editor, Message another session), Organise (Archive), and Danger in red (Stop session, Remove). Arrows move in the menu, Esc closes it.

**Ask the other agent.** Card drawer → **Ask another agent to review**: it asks Claude (on a Codex, opencode or Antigravity card; Codex when Claude is not installed) or Codex (on a Claude card). You type the question; the board makes a `Review: <title>` card with the `review` label and starts it read-only (`claude --permission-mode plan`, `codex --sandbox read-only`). Its first prompt holds your question, the task's goal and the branch diff. The answer ends with a `result:` line and shows in In Review.

## Desktop app

A window, a tray icon and notifications over the same board (ADR 0002). The board keeps running as the background service; quitting the app stops nothing.

| Item | What it does |
| --- | --- |
| Window | The board, signed in with a one-time code made from the token file (no token in a URL). Other links open in your browser. Closing hides it |
| Tray / menu bar | The In Review count (also on the Dock icon); Open, Open at login, the service state, Quit |
| Notifications | One per new In Review item: card name and kind only |
| Hotkey | `Cmd+Shift+K` (`Ctrl+Shift+K`) shows or hides the window |
| No board running | It offers to install the background service (runs with the app's own runtime, no Node needed), or to run the board only while the app is open |
| A service from this checkout | The app connects to it and never restarts it. A service the app installed is restarted after an app update |

Build and run:

| Step | Command |
| --- | --- |
| Install the app's build tools (Electron, about 200 MB; only in `desktop/`) | `npm run desktop:install` |
| Run from this checkout | `npm run desktop` |
| Build the macOS `.dmg` (arm64 and x64) | `npm run dist:mac` → `dist/desktop/` |
| Build on Windows / Linux | `npm run dist:win` / `npm run dist:linux` (on that OS) |

The builds are not signed (D13). macOS: open the app once, then System Settings → Privacy & Security → **Open Anyway**. Windows: SmartScreen → More info → **Run anyway**. There is no auto-update: install a new version over the old one; the app then restarts the service it installed. Windows has no background service yet: there the app runs the board while it is open.

## Install as an app

Settings → App shows the steps. Chrome or Edge: the install icon in the address bar. Safari (macOS 14+): File → Add to Dock. The app window shows the In Review count on its Dock/taskbar icon; notifications are off until you turn them on (title and kind only). The app is bound to its port: after a port change, remove it and install it again.

## Labels

Free-text labels group cards without an issue tracker (for example a client, a topic, or "later").

| Where | What |
| --- | --- |
| New task | "Labels" chip input under Title. Type, then press Enter or comma. Pick a label the board already uses from the list (with its count), or "Create …". × or Backspace removes one |
| Card drawer (card ⓘ) | The same chip input under the title. Each change saves at once |
| Card | Outlined chips; click one to add it to the Labels filter, click again to take it out |
| Filter row | "Labels" checklist filters the board; with no labels yet it says where to add them |

Rules: at most 8 labels per card, each up to 32 characters, no commas; duplicates with other letter case are dropped. Labels live in `board.json` only, never in a repository or an agent's files. A backlog card's labels move to its session when it starts.

## Editing a card's spec

| Session | "Save" | Delivery |
| --- | --- | --- |
| Backlog card | Saved on the card | Sent as the first prompt at start |
| Background session | Board only; the session does not know | "Save and send to session" types the change into the session (queued if it is busy) |
| Live hosted task (Codex, opencode, Antigravity) | Board only | "Save and send to session" types the change into the task's terminal. If no pane is attached, the board opens it first |
| Codex, opencode or Antigravity session the board did not start; interactive Claude session in another window | Board only | "Copy message", then paste it in that terminal |

Delivery types one lead sentence as the user's own words, then pastes the card. A message that is only a paste reads as quoted material, and the session does not treat it as an instruction (observed 2026-12-07).

## End or remove a session

| Goal | Where | What happens |
| --- | --- | --- |
| Close the view only | ✕ on the pane | Detaches. A background session keeps running |
| End an interactive session | `/exit` in the session | The process ends; the card moves to Done |
| Stop a background session | Drawer → **Stop session** (`claude stop`) | It stops; `claude attach <id>` resumes it |
| Hide a card | Drawer → **Archive** | Board only; nothing is deleted. "Include archived" shows it again |
| Remove a session | Drawer → **Remove** (same for every agent) | A session the board runs stops. It leaves the list; its worktree is deleted only when safe (the branch stays). The conversation stays |

**Remove**, per card:

| Card | What runs | Conversation |
| --- | --- | --- |
| Claude background session | `claude rm` | `claude --resume` |
| Codex session | `codex archive` (refused while another process, e.g. the Codex app, writes it) | Moves to `~/.codex/archived_sessions` |
| Hosted Codex task | Stops its terminal, `codex archive`, deletes the board-made worktree when safe | As above |
| Hosted opencode or Antigravity task | Stops its terminal, archives its card on the board, deletes the board-made worktree when safe. Their CLIs can only delete a conversation, so the board does not call them | Kept: `opencode -s <id>`, `agy --conversation <id>` |
| opencode or Antigravity session the board did not start | Not offered: nothing to end; Archive hides the card | — |
| Backlog card | Deletes the card | — |
| Interactive Claude session | Not offered: end it with `/exit` in its terminal; Archive hides the card | — |

- An unsafe board-made worktree (uncommitted or unpushed work) stops Remove before anything changes; a second confirm removes the session and keeps the worktree. Large ignored files (e.g. `node_modules`) are listed and need a confirm.
- When `claude rm` refuses (unpushed commits, uncommitted changes, a worktree it cannot delete), the board shows its message. If the CLI names an override, the board offers it behind a second confirm.
- The override value always comes from the CLI's own message for that session; the browser cannot send one.
- The board does not end interactive sessions: that would mean killing a process in your terminal.

## Archive

"Archive" hides a card from the board and its items from In Review. The session keeps running and nothing is deleted. Turn on "Include archived" to see archived cards; "Unarchive" brings a card back.

## New task: repository unknown

- The folder field suggests every repository candidate (see Settings), newest activity first, plus chips for recently used folders.
- "I don't know the repository — let the agent find it" starts the session in the first repository folder. Its first prompt tells it to find the repository, state the path with evidence, and write `needs input:` (→ In Review) when two candidates fit equally.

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
| Code changes | `git diff --numstat` / `--name-status` and `git ls-files --others` in the card's folder |
| Last-turn snapshots | `<data dir>/snapshots/` (git objects), `<data dir>/turns.json` (prompt time and tree per card) |
| Session ↔ session messages | `SendMessage` to a non-subagent name, `<cross-session-message from=… from-name=…>`. The nth sent copy pairs with the nth received copy, so a repeated message stays two entries |

These are Claude Code internals. Every field is read defensively; a format change shows as missing data, not a crash.

opencode: `session_v2`, `session_message` and `session_part` in `opencode.db`, opened read-only (the file is in WAL mode and opencode writes it). `~/.local/state/opencode/service.json` gives the pid of its background server; the board does not read its password. Checked with opencode 2.4.6.

Antigravity: `conversation_summaries` in `~/.gemini/antigravity-cli/conversation_summaries.db`, opened read-only. agy removes the WAL files when it exits; a plain read-only open then fails, so the board reads the file as immutable. Built from agy 1.5.25's schema without a signed-in run: `npm run smoke` checks a real row once agy is signed in.

## Security

The board opens terminals and runs `claude` as you. Treat the token, and the sign-in key in your browser, like an SSH key.

### Rules

| # | Rule | Where enforced | Result when broken |
| --- | --- | --- | --- |
| 1 | The server listens on `127.0.0.1` only | `server.js` `listen` | Not reachable from the network |
| 2 | Every API request needs the sign-in key in the `X-Kanbash-Key` header. Only EventSource (`/api/stream`) and the terminal WebSocket send it as `?k=`. The page, its scripts and icons need no key: they hold no data (ADR 0006) | `server.js` `keyOk` | 401 |
| 2a | The browser that the board opens gets a one-time code (`/?c=…`), not the token. A code works once, for 60 seconds (a printed link: 10 minutes). The page trades it at `/api/signin` for a sign-in key, keeps the key in `localStorage` for 30 days, and removes the code from the address (ADR 0005, ADR 0006) | `lib/routes/signin.js`, `lib/signin.js`, `public/app.js` | 401 |
| 2c | No answer sets a cookie. A `cb_token` cookie from an older board opens nothing; `/api/signin` trades it for a key once and deletes it. Rotating the token ends every key | `lib/routes/signin.js`, `lib/signin.js` `checkKey` | 401 |
| 2b | "Is our board on this port?" sends a random nonce, never the token or a key. Only a board that holds the token can answer it (HMAC-SHA256) | `lib/signin.js` `probe` | Treated as another program |
| 3 | The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard). It is checked before the URL is parsed | `server.js` request handler and `upgrade` | 421 (HTTP), 403 (WebSocket) |
| 3a | An unexpected error answers 500. It never stops the board. A body over 1 MB answers 413. A malformed `%` escape in a path answers 400 | `server.js` error boundary, `lib/http.js` `readBody`, `decode` | 500 / 413 / 400 |
| 4 | POST/PUT/DELETE from another origin are refused | `server.js` `route`, `lib/http.js` `sameOrigin` | 403 |
| 5 | A terminal WebSocket needs the sign-in key (`?k=`) and a same-origin `Origin` | `server.js` `upgrade` | 403 |
| 6 | The data folder is 0700 and its files 0600 (token, board data, service log), checked at every start | `lib/store.js` `secureDir` | — |
| 7 | The token is never printed. An interactive terminal and `npm run url` get a link with a one-time code (single use, 10 minutes); a service log gets the address only. An old `?t=<token>` bookmark still signs in | `server.js` `shownUrl`, `scripts/url.js`, `lib/signin.js` `signInLink` | — |
| 8 | Session text is escaped before it is shown | `public/app.js` `esc` | — |
| 9 | The board writes no agent file by itself. Status hooks edit `~/.claude/settings.json` and `~/.codex/hooks.json` only after two clicks on Apply, with a backup first. Message tools run the agent's own `mcp add` | `lib/hookconfig.js`, `lib/mcpconfig.js` | — |
| 10 | "Stop session" and "Restart all background sessions" ask first | `public/app.js` | — |
| 11 | Agents never get the board token. Hooks and the MCP tools use the agent token (`events-token`), which opens only `/api/events` and `/mcp` | `lib/routes/agent.js` `agentToken` | 401 |
| 12 | `/mcp` refuses browsers. A tool call needs a session claim that matches the calling process: the board finds that process from the connection, then checks its parents (ADR 0003) | `lib/routes/agent.js` (`/mcp`), `server.js` `identify`; `lib/peer.js` | 403 |
| 13 | No tool takes the caller's identity as an argument | `lib/mcp.js` | — |
| 14 | The first message between two sessions waits for your Allow; messages are rate-limited | `lib/messages.js` | Held / tool error |
| 15 | One start at a time per task. A second pane that starts the same task gets a message and starts nothing | `server.js` `lockStart` | — |
| 16 | Text that the board types into a session loses its control characters, except newline and tab. Check output cannot end the paste and type keys. It arrives in a fenced block, marked as data from the repository (ADR 0004 A7) | `lib/panes.js` `cleanTyped`, `lib/automations.js` `failureMessage` | — |
| 17 | A card title must not hold control characters (`POST /api/cards`, `propose_task`) | `lib/spec.js` `CONTROL_CHAR`, `lib/routes/cards.js`, `server.js` `runTool` | 400 `bad-title` |
| 18 | Windows: an agent CLI that is a `.cmd` shim runs through `cmd.exe` with every argument quoted. An argument that holds `" & \| < > ^ % !` or a line break is refused, with an error in the pane | `lib/platform.js` `cmdLine` | The task does not start |
| 19 | A terminal link opens a file or folder only in the editor from Settings, never with the OS default app. An editor setting that is an OS opener (`open` without `-a`, `xdg-open`, `start`) is refused. A link opens a URL only for http and https | `lib/routes/open.js`, `lib/editor.js` `isOpener`, `public/term-links.js` | 409 `editor-opener`; other schemes do nothing |

### Do not

- Expose the port: no ngrok, tunnels, port forwarding, reverse proxy, or binding to `0.0.0.0`. The board has no TLS and no user accounts.
- Share a sign-in link (`?c=…`, or an old `?t=…` bookmark) or the `token` file. A printed link works once, within 10 minutes; an old `?t=` link holds the token itself.
- Run the board on a machine other people log in to, unless only you can read your home folder.

### Rotate the token

When the token may have leaked (pasted somewhere, an old log, a shared machine):

1. Delete `~/.claude-board/token` (or `CLAUDE_BOARD_DIR/token`).
2. Restart: `npm run service:restart`, or stop and run `npm start` again.
3. Open the new link from `npm run url`. Every old sign-in key and link stops working.

### Known risks

| Risk | Note |
| --- | --- |
| Prompt injection between sessions | A session that read a hostile file can send instructions to another session. The receiver sees them marked "from another session", not from you; that is a hint, not a guarantee |
| Browser extensions | An extension with access to all sites can read and drive this page |
| Dependencies | `node-pty`, `ws`, `@xterm/*`, pinned in `package-lock.json` |
| Other local programs running as you | They can read your files, the token included. The board does not defend against your own user account |
| An agent with a shell | It can read the board token and open a terminal, or start a program under another session's process to speak as it. The identity check stops a model that only edits the claim. Allow / Block on first contact shows you each new pair |
| Script on the board's own origin can read the sign-in key | The page keeps the key in `localStorage`. A script that runs on `http://127.0.0.1:<port>` (XSS) can read it and use the board for up to 30 days. Mitigation: the board escapes all session text before it shows it (rule 8); the 2026-12-09 review found no XSS. Other ports and sites cannot read the key (ADR 0006). Rotate the token to end every key |
| A cookie from a board before ADR 0006 | An older board set the token as a `cb_token` cookie, which the browser sends to every port on `127.0.0.1`. The first visit to the updated board deletes it. Until then, or when in doubt, rotate the token |

Before version 0.1.1 (2026-12-08), the service log stored the sign-in link readable by other local users. If you ran an older copy as a service, rotate the token.

## Spec drafting

One drafter serves two buttons. It uses `claude -p --model haiku` with tools off when the Claude CLI is found. Otherwise it uses `codex exec --sandbox read-only` and reads only the last message. With neither CLI, both Draft buttons are hidden and the API answers 400 `no-drafter`. `GET /api/board` reports `drafter` as `claude`, `codex` or `null`.

| Button | Where | Input | API |
| --- | --- | --- | --- |
| Draft from transcript | Spec tab of a card | A digest: first request, latest prompt, task list, last reply | `POST /api/cards/:key/draft-spec` |
| Draft the card | New task form | The text you typed, as it is. A URL in it goes to the drafter and is never fetched | `POST /api/draft-task` `{ text }` returns `title, goal, dos, donts, done, verify` |

Review the draft, then save. A new board card sends its spec to the session as the first prompt and asks for `needs input:` / `result:` lines and for an up-to-date plan or todo list in the agent's own tool, so the card can track it.

## Task templates

A template holds: name, description, agent, mode, labels, goal, the four lists (Done when, Do, Don't, How to verify), own worktree and base branch. Templates live in the board data (`board.json`), not in a repository.

- The first read seeds five built-in templates in the interface language: Bug fix, Feature, Refactor, Investigate, Docs.
- Built-in templates can be edited and reset to the default. They cannot be deleted. User templates can be deleted.
- Settings → Templates lists them, with New template, Edit, Reset and Delete.
- New task → "Manage templates…" (end of the template row) closes the form and opens Settings → Templates. The form keeps what you typed. "← Back to New task" there opens the form again.

| Method | Path | Effect |
| --- | --- | --- |
| GET | `/api/templates?lang=ko\|en` | List. The first call seeds the built-ins in `lang` |
| POST | `/api/templates` | Create. 201 with the template |
| PUT | `/api/templates/:id` | Replace the fields. 404 for an unknown id |
| DELETE | `/api/templates/:id` | Delete. 400 `built-in` for a built-in template |
| POST | `/api/templates/:id/reset?lang=` | Reset a built-in template. 400 `not-built-in` otherwise |

Bad input gives 400 `bad-template`: no name, name over 40 characters, a list over 30 lines, a line over 300 characters, or bad labels.

A template can also hold an automation (see Automations): a check command, "send failures to the agent", and a reviewer. A card made from a template keeps the template id.

## Automations

The board can run your own commands at three moments of a task. Design and rules: `docs/adr/0004-automations-on-state-changes.md`.

| When | Command | Where it is set | Where it runs | Time limit |
| --- | --- | --- | --- | --- |
| Start: the worktree exists, the agent has not started | Repository start command | Settings → Repositories and worktrees → Repository commands | The task's terminal pane, before the agent | 10 min |
| In Review: the task reports a new `result:` line | Template check command | Settings → Templates → Edit | The task's worktree, else its folder | 15 min |
| Remove: before the worktree is deleted | Repository cleanup command | Settings → Repositories and worktrees → Repository commands | The task's worktree | 2 min |

Safety rules:

1. Commands come only from the board data. The board never reads a command from a file in a repository.
2. Automations are off by default. One switch turns all of them on or off: Settings → Automations.
3. A command runs by itself only when you allowed its exact text. A new or changed text asks first: Allow once, Always allow or Skip.
4. The start command asks in the pane. A check asks on the card, in the drawer and in In Review. A cleanup command that is not allowed is skipped, and Remove says so.
5. A command runs with your login shell and environment. At the time limit the board stops the command and its child processes.
   When the board stops, it stops its running commands too. After a crash, the next start stops a command that still runs and marks the run failed (`restart`). A start command that waited for your answer in a pane closes as skipped (`restart`).
6. Output goes to `<data folder>/runs/<run id>.log` (owner-only, at most 1 MB, the end is kept). The board keeps the last 200 runs.
7. One command runs at a time per task and moment.
8. A command never runs without a task folder. A check for a task whose folder is gone is skipped, with the note `no-folder`.

What happens after a check:

- Pass: a green "✓ check" chip. When the template names a reviewer, the board asks it once for this `result:` line, as the Ask button does. The review card waits in Backlog.
- Fail: a red "✗ check" chip. When the template says so, the board types the last 60 lines into the session. A lead line says that the output comes from the repository and is data, not instructions; the output follows in a fenced block. This works for a live hosted task and for a Claude background session.

A failed start command asks: start the agent anyway, or stop. A failed cleanup command never stops the removal.

To turn it on:

1. Open Settings → Automations and turn on automations.
2. Add a start or cleanup command in Settings → Repositories and worktrees, or a check in a template.
3. Start a task. Allow the command when the board asks.

The drawer's Overview tab lists the runs of the task: when, command, state, time, View log and Run again.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/automations` | — | `{ enabled, repos, allowed, texts, known, runs }` |
| PUT | `/api/automations` | `{ enabled }`, `{ repo, start, cleanup }` or `{ forget: sha }` | 200; 400 `bad-command` (over 2000 characters or a NUL) |
| POST | `/api/cards/:key/automation` | `{ run, decision: once \| always \| skip }` | 200; 404 `no-run`; 409 `not-waiting` |
| GET | `/api/runs/:id/log` | — | Text, the last 64 KB; 404 |
| POST | `/api/cards/:key/automation/rerun` | `{ trigger: review \| start }` | 201 `{ run }` |

## New task form

Top to bottom:

1. **Describe the task**, then "Draft the card". The draft fills empty fields only. Goal takes your text when the draft has none.
2. **Templates**: None, or one template (radio chips). The chosen template shows its description and a summary line: agent, mode, labels, check command and reviewer (for example "Claude · Edit · Check: npm test · Review: Codex"). A chip with ⚙ runs an automation; its tooltip shows the summary. Settings → Templates shows the same line under each template. A new choice replaces the fields the previous template filled. A field you edited by hand stays. The changed fields flash for 600 ms. None clears the fields a template filled. "Save as template…" in the footer opens one dialog: Template name, Description (one line, optional) and "Include the goal" (off by default). With a template chosen, it also offers "Update '<name>'", which replaces that template's fields and keeps its automation and, without the tick, its goal. The saved template is then selected. See Task templates.
3. Agent, repository, title, **labels**, goal, then **Done when**, Do, Don't, How to verify. An empty "Done when" shows a warning. Submit again to add the card anyway.
4. **Mode**: Edit or Read-only, for every agent. Read-only turns off "own worktree". opencode has no read-only mode, so the segment is disabled for it.
5. **Advanced** (closed by default): Claude permission mode, model, base branch and submodules (both only with an own worktree).

| Mode | Claude | Codex | Antigravity |
| --- | --- | --- | --- |
| Read-only | `--permission-mode plan`, unless Advanced sets a mode | `--sandbox read-only` | `--mode plan` |

`POST /api/cards` accepts `readOnly` (boolean), `base` (a branch name, else 400 `bad-base`) and `submodules` (boolean). `GET /api/repos/branches?cwd=` lists the local branches of a folder's repository.

## Review checklist

Each "Done when" line has a checkbox in the card drawer (Overview and the To do tab). A tick saves at once, keyed by the line's text, so editing the list keeps the other ticks. The card shows "n/m" (with a check mark when all are done). `POST /api/cards/:key/check` `{ item, checked }`: 400 `bad-item` when the item is not a current "Done when" line, 404 for an unknown card.

## How to check

1. `npm start`, open the URL. The columns fill within ~2 s.
2. Click a background card. The terminal shows the live session view.
3. "+ New task" with model `haiku` → "Add and start now". A session starts and attaches; the card moves to In Progress, then Done.
4. Drag a second card onto the right edge of the first pane. Two panes show side by side.
5. In a pane type `abc def`, press ⌘← (Home on Windows/Linux), type `X`. The input line reads `Xabc def`.
6. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4777/api/board` → `401`.
7. Start two sessions (`haiku`). In one card's details, "Message another session" → the other, "What is 6 times 7?". Within ~30 s the Messages panel shows the question and the reply, marked "Replied" (verified 2026-12-07).
8. Turn on "Group by repo". Worktree cards sit under their original repository with a `⑂` chip.
9. In a session's folder, edit a file and add a new one. Within ~15 s its card shows `+n −n · 2 files`; the Changes tab lists both (verified 2026-12-08).

### Tests

| Command | What it checks | Needs |
| --- | --- | --- |
| `npm test` | Parsers (git remotes, instruction files, token usage, branches) and the HTTP API (sign-in, origin and host checks, 400/404 answers, cards from both agents' session files). Each test file starts its own board with a temporary home folder and stand-in `claude` / `codex` CLIs (`test/fixtures/`) | Node and git only. No network, no agent, under 5 s |
| `npm run smoke` | One short prompt per installed, signed-in agent in a temporary repository; the board must read its session file (version, model, `result:` line). Catches format changes between agent releases | The agents' CLIs, signed in. Uses a few tokens |

Run `npm test` before every commit. Run `npm run smoke` after an agent update.

## Share it (make the zip)

```bash
npm run pack   # → dist/kanbash-<version>.zip
```

The zip holds the committed files only (`git archive HEAD`): no `node_modules`, no token, no board data. Commit first; `pack` warns about uncommitted changes. The receiver follows "Install and run".

## Limits

- An interactive session running in another terminal window cannot be mirrored. Its card shows status, transcript data and the copy option.
- Hangul in the terminal shows small gaps when no Korean monospace font (e.g. D2Coding) is installed.
- Status refreshes every 4 s by polling while the page is visible. A hidden tab waits for hook events, or polls every 30 s when notifications are on. It refreshes at once when it shows again.
- The server reuses a board build for up to 2 s, so many open tabs cost one build. A change made through the board shows at once. A change in an agent's files can take up to 2 s more to show.
- Windows: untested. node-pty and the claude CLI paths are handled, but whether Claude Code's background sessions (`--bg`, `attach`, `agents`) behave the same there is unknown.
- Linux: tested in a container (install, start, terminals). Session-to-session messages rely on Claude Code's own sockets, which were observed on macOS only.
