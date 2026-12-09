// The board as a background service that starts at login and restarts on exit (used by `npm run service:*` and the
// desktop app, ADR 0002). macOS: launchd LaunchAgent. Linux: systemd user unit. Windows: none yet (ADR 0002 rule 10).
// install({ node, appDir, runAsNode }): the desktop app passes its own binary, its app folder and runAsNode.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
const HOME = os.homedir();
const DATA_DIR = process.env.CLAUDE_BOARD_DIR || path.join(HOME, '.claude-board');
const PORT = process.env.CLAUDE_BOARD_PORT || '4777';
const LABEL = 'local.claude-board';

function run(file, args, quiet) {
	const r = spawnSync(file, args, { encoding: 'utf8' });
	if (!quiet && r.stderr) process.stderr.write(r.stderr);
	return r;
}
function sleep(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function boardUrl() {
	// The board saves the port it ended up on (it moves when another program holds the default).
	let port = PORT;
	try {
		port = process.env.CLAUDE_BOARD_PORT || fs.readFileSync(path.join(DATA_DIR, 'port'), 'utf8').trim() || PORT;
	} catch {}
	try {
		// A single-use code, never the token: install output stays in terminal scrollback (SEC-2).
		return require('./signin').signInLink(port, fs.readFileSync(path.join(DATA_DIR, 'token'), 'utf8').trim());
	} catch {
		return `http://127.0.0.1:${port}/ (run \`npm run url\` once the service has started)`;
	}
}

// A version-manager node (nvm, fnm) disappears when its version is removed; prefer a system install.
function stableNode() {
	const cur = process.execPath;
	if (!/[\\/](\.nvm|\.fnm|fnm|\.asdf)[\\/]/.test(cur)) return cur;
	for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) if (fs.existsSync(p)) return p;
	console.warn(`Warning: node comes from a version manager (${cur}). The service stops working if that version is removed.`);
	return cur;
}

// The service starts with a bare PATH: give it the folders of node and of each agent CLI the login shell finds
// (claude, codex), plus the usual install folders.
function servicePath(nodeBin) {
	const dirs = [path.dirname(nodeBin), path.join(HOME, '.local', 'bin'), path.join(HOME, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
	const sh = process.env.SHELL || '/bin/sh';
	for (const cli of ['codex', 'claude']) {
		try {
			const found = execFileSync(sh, ['-lc', `command -v ${cli}`], { encoding: 'utf8', timeout: 10000 }).trim().split('\n').pop();
			if (found && path.isAbsolute(found)) dirs.unshift(path.dirname(found));
		} catch {}
	}
	return [...new Set(dirs)].join(':');
}
// Values the board needs from the user's shell, copied at install: run `npm run service:install` again after
// changing one of them (restart keeps the installed copy).
const PASS_ENV = ['CLAUDE_BOARD_PORT', 'CLAUDE_BOARD_ROOTS', 'CLAUDE_BOARD_CLAUDE', 'CLAUDE_BOARD_CODEX', 'CLAUDE_BOARD_EXTRA_PATH', 'CLAUDE_BOARD_CODEX_DAYS', 'CLAUDE_BOARD_TMUX', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
function envFor(nodeBin, runAsNode) {
	const env = { PATH: servicePath(nodeBin), CLAUDE_BOARD_DIR: DATA_DIR };
	// The desktop app's binary runs as plain Node with this (ADR 0002): the service needs no Node install.
	if (runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
	// CLAUDE_BOARD_TMUX='' means "tmux off": an empty value is kept too.
	for (const k of PASS_ENV) if (process.env[k] || (k === 'CLAUDE_BOARD_TMUX' && process.env[k] === '')) env[k] = process.env[k];
	return env;
}
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The LaunchAgent for `<node> <appDir>/server.js` (pure: tests read it without installing anything). */
function plistText(node, appDir, env) {
	const log = path.join(DATA_DIR, 'server.log');
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array><string>${xml(node)}</string><string>${xml(path.join(appDir, 'server.js'))}</string></array>
	<key>WorkingDirectory</key><string>${xml(appDir)}</string>
	<key>EnvironmentVariables</key>
	<dict>
${Object.entries(env)
	.map(([k, v]) => `		<key>${k}</key><string>${xml(v)}</string>`)
	.join('\n')}
	</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>StandardOutPath</key><string>${xml(log)}</string>
	<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}
/** The systemd user unit for `<node> <appDir>/server.js` (pure). */
function unitText(node, appDir, env) {
	return `[Unit]
Description=Kanbash (local kanban for coding-agent sessions)

[Service]
ExecStart=${sq(node)} ${sq(path.join(appDir, 'server.js'))}
WorkingDirectory=${appDir}
${Object.entries(env)
	.map(([k, v]) => `Environment=${sq(`${k}=${v}`)}`)
	.join('\n')}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}

// ---------- macOS ----------
const PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${LABEL}.plist`);
const DOMAIN = () => `gui/${process.getuid()}`;
const mac = {
	install(opts = {}) {
		const node = opts.node || stableNode();
		const appDir = opts.appDir || APP_DIR;
		const env = envFor(node, opts.runAsNode);
		fs.mkdirSync(path.dirname(PLIST), { recursive: true });
		fs.mkdirSync(DATA_DIR, { recursive: true });
		fs.writeFileSync(PLIST, plistText(node, appDir, env));
		run('launchctl', ['bootout', `${DOMAIN()}/${LABEL}`], true);
		// bootout returns before the job is gone; bootstrap fails with error 5 until it is.
		for (let i = 0; i < 20 && run('launchctl', ['print', `${DOMAIN()}/${LABEL}`], true).status === 0; i++) sleep(500);
		const r = run('launchctl', ['bootstrap', DOMAIN(), PLIST]);
		if (r.status !== 0) throw Object.assign(new Error(`launchctl bootstrap failed: ${(r.stderr || '').trim()}`), { status: r.status || 1 });
		sleep(1500);
		return `Installed (launchd, ${node}). Board: ${boardUrl()}`;
	},
	uninstall() {
		run('launchctl', ['bootout', `${DOMAIN()}/${LABEL}`], true);
		fs.rmSync(PLIST, { force: true });
		return `Removed ${LABEL}.`;
	},
	restart() {
		const r = run('launchctl', ['kickstart', '-k', `${DOMAIN()}/${LABEL}`], true);
		return r.status === 0 ? 'Restarted.' : 'Not installed. Run: npm run service:install';
	},
	status() {
		const r = run('launchctl', ['print', `${DOMAIN()}/${LABEL}`], true);
		const lines = r.status === 0 ? r.stdout.split('\n').filter((l) => /^\s*(state|pid|last exit code) =/.test(l)) : [];
		return lines.length ? lines.map((l) => l.trim()).join('\n') : 'Not installed.';
	},
	/** The program the installed service runs (first ProgramArguments string), or null. */
	program() {
		try {
			const m = /<key>ProgramArguments<\/key>\s*<array><string>([^<]*)<\/string>/.exec(fs.readFileSync(PLIST, 'utf8'));
			return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null;
		} catch {
			return null;
		}
	},
};

// ---------- Linux (systemd --user) ----------
const UNIT_NAME = 'claude-board.service';
const UNIT = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'systemd', 'user', UNIT_NAME);
const sq = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
const linux = {
	install(opts = {}) {
		if (run('systemctl', ['--user', '--version'], true).status !== 0)
			throw Object.assign(new Error('systemd user services are not available here. Run the board with `npm start` (or in tmux/screen) instead.'), { status: 1 });
		const node = opts.node || stableNode();
		const appDir = opts.appDir || APP_DIR;
		const env = envFor(node, opts.runAsNode);
		fs.mkdirSync(path.dirname(UNIT), { recursive: true });
		fs.mkdirSync(DATA_DIR, { recursive: true });
		fs.writeFileSync(UNIT, unitText(node, appDir, env));
		run('systemctl', ['--user', 'daemon-reload']);
		const r = run('systemctl', ['--user', 'enable', '--now', UNIT_NAME]);
		if (r.status !== 0) throw Object.assign(new Error(`systemctl enable failed: ${(r.stderr || '').trim()}`), { status: r.status || 1 });
		sleep(1500);
		return `Installed (systemd --user, ${node}). Board: ${boardUrl()}\nTo keep it running after you log out: loginctl enable-linger $USER`;
	},
	uninstall() {
		run('systemctl', ['--user', 'disable', '--now', UNIT_NAME], true);
		fs.rmSync(UNIT, { force: true });
		run('systemctl', ['--user', 'daemon-reload'], true);
		return `Removed ${UNIT_NAME}.`;
	},
	restart() {
		const r = run('systemctl', ['--user', 'restart', UNIT_NAME], true);
		return r.status === 0 ? 'Restarted.' : 'Not installed. Run: npm run service:install';
	},
	status() {
		const r = run('systemctl', ['--user', 'is-active', UNIT_NAME], true);
		return fs.existsSync(UNIT) ? `state = ${r.stdout.trim() || 'unknown'}` : 'Not installed.';
	},
	program() {
		try {
			const m = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(fs.readFileSync(UNIT, 'utf8'));
			return m ? m[1].replace(/\\(.)/g, '$1') : null;
		} catch {
			return null;
		}
	},
};

const impl = process.platform === 'darwin' ? mac : process.platform === 'linux' ? linux : null;
const installed = () => (process.platform === 'darwin' ? fs.existsSync(PLIST) : process.platform === 'linux' ? fs.existsSync(UNIT) : false);

module.exports = { impl, installed, supported: !!impl, LABEL, DATA_DIR, boardUrl, plistText, unitText, envFor };
