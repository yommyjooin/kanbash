#!/bin/zsh
# Runs Claude Board as a macOS LaunchAgent: starts at login, restarts if it exits.
# Usage: scripts/launchd.sh install | uninstall | status | restart
set -euo pipefail

LABEL="local.claude-board"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
APP_DIR="${0:A:h:h}"
DATA_DIR="${CLAUDE_BOARD_DIR:-$HOME/.claude-board}"
DOMAIN="gui/$(id -u)"

case "${1:-}" in
install)
	# Prefer a stable Homebrew node: an nvm path breaks when the nvm default changes.
	NODE_BIN="$([[ -x /opt/homebrew/bin/node ]] && echo /opt/homebrew/bin/node || command -v node)"
	[[ -x "$NODE_BIN" ]] || { echo "node not found on PATH" >&2; exit 1; }
	mkdir -p "$HOME/Library/LaunchAgents" "$DATA_DIR"
	cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array><string>$NODE_BIN</string><string>$APP_DIR/server.js</string></array>
	<key>WorkingDirectory</key><string>$APP_DIR</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
		<key>CLAUDE_BOARD_DIR</key><string>$DATA_DIR</string>
	</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>StandardOutPath</key><string>$DATA_DIR/server.log</string>
	<key>StandardErrorPath</key><string>$DATA_DIR/server.log</string>
</dict>
</plist>
EOF
	launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
	# bootout returns before the job is gone; bootstrap fails with error 5 until it is.
	for _ in {1..20}; do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
	launchctl bootstrap "$DOMAIN" "$PLIST"
	sleep 1
	echo "Installed. Board: http://127.0.0.1:${CLAUDE_BOARD_PORT:-4777}/?t=$(cat "$DATA_DIR/token")"
	;;
uninstall)
	launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
	rm -f "$PLIST"
	echo "Removed $LABEL."
	;;
restart)
	launchctl kickstart -k "$DOMAIN/$LABEL"
	echo "Restarted."
	;;
status)
	launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E 'state =|pid =|last exit' || echo "Not installed."
	;;
*)
	echo "Usage: $0 install | uninstall | status | restart" >&2
	exit 2
	;;
esac
