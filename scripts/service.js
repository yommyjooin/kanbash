#!/usr/bin/env node
// Runs Kanbash as a background service that starts at login and restarts on exit.
// macOS: launchd LaunchAgent. Linux: systemd user unit. Windows: not supported; use `npm start`.
// Usage: node scripts/service.js install | uninstall | restart | status
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
const HOME = os.homedir();
const { env, dataDir, NAMES } = require('../lib/env');
const DATA_DIR = dataDir();
const PORT = env('PORT') || '4777';
const LABEL = 'local.kanbash';
const OLD_LABEL = 'local.claude-board'; // the service name before the rename; install and uninstall remove it
const cmd = process.argv[2];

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
		port = env('PORT') || fs.readFileSync(path.join(DATA_DIR, 'port'), 'utf8').trim() || PORT;
	} catch {}
	try {
		return `http://127.0.0.1:${port}/?t=${fs.readFileSync(path.join(DATA_DIR, 'token'), 'utf8').trim()}`;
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
function envFor(nodeBin) {
	const out = { PATH: servicePath(nodeBin), KANBASH_DIR: DATA_DIR };
	// KANBASH_TMUX='' means "tmux off": an empty value is kept too.
	for (const k of NAMES) if (env(k) || (k === 'TMUX' && env(k) === '')) out['KANBASH_' + k] = env(k);
	for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) if (process.env[k]) out[k] = process.env[k];
	return out;
}
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------- macOS ----------
const PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${LABEL}.plist`);
const DOMAIN = () => `gui/${process.getuid()}`;
const OLD_PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${OLD_LABEL}.plist`);
function macRemoveOld() {
	if (!fs.existsSync(OLD_PLIST)) return;
	run('launchctl', ['bootout', `${DOMAIN()}/${OLD_LABEL}`], true);
	fs.rmSync(OLD_PLIST, { force: true });
	console.log(`Removed the old service ${OLD_LABEL}.`);
}
const mac = {
	install() {
		macRemoveOld();
		const node = stableNode();
		const env = envFor(node);
		fs.mkdirSync(path.dirname(PLIST), { recursive: true });
		fs.mkdirSync(DATA_DIR, { recursive: true });
		const log = path.join(DATA_DIR, 'server.log');
		fs.writeFileSync(
			PLIST,
			`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array><string>${xml(node)}</string><string>${xml(path.join(APP_DIR, 'server.js'))}</string></array>
	<key>WorkingDirectory</key><string>${xml(APP_DIR)}</string>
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
`,
		);
		run('launchctl', ['bootout', `${DOMAIN()}/${LABEL}`], true);
		// bootout returns before the job is gone; bootstrap fails with error 5 until it is.
		for (let i = 0; i < 20 && run('launchctl', ['print', `${DOMAIN()}/${LABEL}`], true).status === 0; i++) sleep(500);
		const r = run('launchctl', ['bootstrap', DOMAIN(), PLIST]);
		if (r.status !== 0) process.exit(r.status || 1);
		sleep(1500);
		console.log(`Installed (launchd, ${node}). Board: ${boardUrl()}`);
	},
	uninstall() {
		macRemoveOld();
		run('launchctl', ['bootout', `${DOMAIN()}/${LABEL}`], true);
		fs.rmSync(PLIST, { force: true });
		console.log(`Removed ${LABEL}.`);
	},
	restart() {
		const r = run('launchctl', ['kickstart', '-k', `${DOMAIN()}/${LABEL}`]);
		console.log(r.status === 0 ? 'Restarted.' : 'Not installed. Run: npm run service:install');
	},
	status() {
		const r = run('launchctl', ['print', `${DOMAIN()}/${LABEL}`], true);
		const lines = r.status === 0 ? r.stdout.split('\n').filter((l) => /^\s*(state|pid|last exit code) =/.test(l)) : [];
		console.log(lines.length ? lines.map((l) => l.trim()).join('\n') : 'Not installed.');
	},
};

// ---------- Linux (systemd --user) ----------
const UNIT_NAME = 'kanbash.service';
const OLD_UNIT_NAME = 'claude-board.service';
const UNIT = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'systemd', 'user', UNIT_NAME);
const sq = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
function linuxRemoveOld() {
	const old = path.join(path.dirname(UNIT), OLD_UNIT_NAME);
	if (!fs.existsSync(old)) return;
	run('systemctl', ['--user', 'disable', '--now', OLD_UNIT_NAME], true);
	fs.rmSync(old, { force: true });
	run('systemctl', ['--user', 'daemon-reload'], true);
	console.log(`Removed the old service ${OLD_UNIT_NAME}.`);
}
const linux = {
	install() {
		if (run('systemctl', ['--user', '--version'], true).status !== 0) {
			console.error('systemd user services are not available here. Run the board with `npm start` (or in tmux/screen) instead.');
			process.exit(1);
		}
		linuxRemoveOld();
		const node = stableNode();
		const env = envFor(node);
		fs.mkdirSync(path.dirname(UNIT), { recursive: true });
		fs.mkdirSync(DATA_DIR, { recursive: true });
		fs.writeFileSync(
			UNIT,
			`[Unit]
Description=Kanbash (local kanban for coding-agent sessions)

[Service]
ExecStart=${sq(node)} ${sq(path.join(APP_DIR, 'server.js'))}
WorkingDirectory=${APP_DIR}
${Object.entries(env)
	.map(([k, v]) => `Environment=${sq(`${k}=${v}`)}`)
	.join('\n')}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`,
		);
		run('systemctl', ['--user', 'daemon-reload']);
		const r = run('systemctl', ['--user', 'enable', '--now', UNIT_NAME]);
		if (r.status !== 0) process.exit(r.status || 1);
		sleep(1500);
		console.log(`Installed (systemd --user, ${node}). Board: ${boardUrl()}`);
		console.log('To keep it running after you log out: loginctl enable-linger $USER');
	},
	uninstall() {
		linuxRemoveOld();
		run('systemctl', ['--user', 'disable', '--now', UNIT_NAME], true);
		fs.rmSync(UNIT, { force: true });
		run('systemctl', ['--user', 'daemon-reload'], true);
		console.log(`Removed ${UNIT_NAME}.`);
	},
	restart() {
		const r = run('systemctl', ['--user', 'restart', UNIT_NAME]);
		console.log(r.status === 0 ? 'Restarted.' : 'Not installed. Run: npm run service:install');
	},
	status() {
		const r = run('systemctl', ['--user', 'is-active', UNIT_NAME], true);
		console.log(fs.existsSync(UNIT) ? `state = ${r.stdout.trim() || 'unknown'}` : 'Not installed.');
	},
};

const impl = process.platform === 'darwin' ? mac : process.platform === 'linux' ? linux : null;
if (!impl) {
	console.error('A background service is supported on macOS (launchd) and Linux (systemd). On Windows, run `npm start`.');
	process.exit(1);
}
if (!impl[cmd]) {
	console.error('Usage: node scripts/service.js install | uninstall | restart | status');
	process.exit(2);
}
impl[cmd]();
