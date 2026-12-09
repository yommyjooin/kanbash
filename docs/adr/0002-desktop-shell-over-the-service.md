# ADR 0002 — Desktop shell over the service

- Status: Accepted (Gini, 2026-12-08: plan `docs/plans/multi-agent.md` decisions D5, D12, D13; "Electron dependency OK" 2026-12-08)
- Plan: `docs/plans/multi-agent.md` → Phase 6b

## Summary

Kanbash ships as an Electron app. The app is only a window, a tray icon, a hotkey and notifications over the board service at `http://127.0.0.1:<port>`. The service runs `server.js` with the app's own runtime, so a user needs no Node. Quitting the app stops nothing.

## Terms

| Term | Meaning |
| --- | --- |
| Service | `server.js` under launchd (macOS) or systemd `--user` (Linux), label `local.claude-board` / `claude-board.service` |
| Shell | The Electron app: `desktop/main.js` |
| App runtime | The Electron binary run with `ELECTRON_RUN_AS_NODE=1`: plain Node, no window |
| Data folder | `~/.claude-board` (`CLAUDE_BOARD_DIR`): `port`, `token`, `board.json` |

## Context

- 6a (installed web app) cannot show a tray count, take a global hotkey, notify with no window open, or run without Node.
- Sessions, hosted terminals and snapshots live in the service. A shell that owned them would end them when it quits (the xanvan problem).
- node-pty 1.1 is N-API with prebuilt binaries for macOS and Windows: one binary works under Node and under Electron (D-8).
- Builds are unsigned (D13). Unsigned auto-update is a supply-chain risk, so there is no auto-update.

## Decision

1. **The service owns everything.** The shell never starts agents or terminals. Closing the window hides it; Quit closes the shell only.
2. **Find, then start.** The shell reads `port` and `token` from the data folder and asks `GET /favicon.ico` ~~with the cookie (204 = our board)~~ with a probe nonce; 204 with the right HMAC proof = our board (ADR 0005, 2026-12-09: the cookie never goes to an unknown program). No answer:
   1. Service installed → start it (`launchctl kickstart` / `systemctl --user start`).
   2. Not installed → a dialog: **Install the background service** (recommended), or **Run while the app is open** (a child process; it ends with the app, and the dialog says so).
3. **One runtime.** A service the shell installs runs `<app binary> <app>/server.js` with `ELECTRON_RUN_AS_NODE=1`. The app is packaged without asar, so `server.js`, `scripts/notify.js` and node-pty run from disk.
4. **Hooks without Node.** The hook command (Phase 3) uses `node` on PATH when there is one. Otherwise it is `ELECTRON_RUN_AS_NODE=1 <app binary> <app>/scripts/notify.js <agent>`.
5. **Versions match.** The service sends its version in an `X-Kanbash-Version` header on `/favicon.ico`. When the shell installed the service and the versions differ (the app was replaced), the shell restarts the service. A service from a git checkout (`npm run service:install`) is never restarted by the shell.
6. **Security.**
   - ~~The shell sets the `cb_token` cookie (HttpOnly, SameSite=Strict) for the board origin from the token file. No token in a URL.~~ 2026-12-09 (ADR 0006): the shell opens the window with a one-time code made from the token file. The page trades it for a sign-in key. The tray poll sends a key made from the token file. Once a day the shell writes a fresh key into its open windows. At start it deletes the cookie it set before. No token in a URL.
   - The window loads only the board origin. Other links open in the system browser. Pop-ups to the board origin (the terminal window) open as shell windows with the same settings.
   - `contextIsolation`, `sandbox`, no `nodeIntegration`, no preload. The page has no Node access.
   - Only the notification permission is granted, and only to the board origin.
7. **Tray and notifications.** The shell polls `/api/board` every 10 s. The tray shows the In Review count (the page badge's number: `inbox` items). A new In Review item shows a notification with the card name and kind only. Clicking it shows the window.
8. **Hotkey and login.** `Cmd/Ctrl+Shift+K` shows or hides the window. "Open at login" (tray menu) opens the shell hidden. The service starts at login by itself.
9. **Packages.** electron-builder: macOS `.dmg` (arm64, x64), Windows NSIS, Linux AppImage and `.deb`. App id and name `kanbash` / Kanbash (D5). Unsigned (D13), with README steps (C10). Each OS builds its own package (node-pty is native).
10. **Windows service.** A logon task (`schtasks`) is the Windows service. It needs a Windows machine to build and check (D-6), so it ships later. Until then the Windows app uses "Run while the app is open".

## Consequences

- One download (~100 MB) holds everything. A user with Node and a git checkout keeps working as today; the shell connects to their service.
- `npm test` keeps running under system Node; the Electron dev dependency is not needed for it.
- No auto-update: a new version is a new download. The shell then restarts the service it installed.
- On macOS, an unsigned app needs one "Open anyway" in System Settings → Privacy & Security.

## Decisions

| Decision | Reason |
| --- | --- |
| Electron, not Tauri or native (D12) | One runtime for the shell and the service; same Chromium for xterm on every OS |
| No asar | `ELECTRON_RUN_AS_NODE` and launchd run files from disk; native modules and `spawn-helper` must be real files |
| Shell restarts only a service it installed | A developer's checkout service runs code the shell does not own |
| Poll, not the event stream, for the tray | 10 s is enough for a count; the page keeps the instant path (Phase 3) |
| No auto-update | Builds are unsigned (D13) |

## How to check

1. `npm run desktop` (development): the window shows the board; the tray shows the In Review count.
2. `npm run dist:mac`: open `dist/Kanbash-<version>-arm64.dmg`, drag to Applications, open it.
3. Quit the app: `npm run service:status` still says running; a background session keeps working.
4. With the service uninstalled, open the app: it offers the install. After Install, `~/Library/LaunchAgents/local.claude-board.plist` runs the app binary with `ELECTRON_RUN_AS_NODE=1`.
