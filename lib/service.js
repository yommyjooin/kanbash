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
const { env, dataDir, NAMES } = require('./env');
const DATA_DIR = dataDir();
const PORT = env('PORT') || '4777';
const LABEL = 'local.kanbash';
const OLD_LABEL = 'local.claude-board'; // the name before 0.2.0: install and uninstall remove it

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
function envFor(nodeBin, runAsNode) {
	const out = { PATH: servicePath(nodeBin), KANBASH_DIR: DATA_DIR };
	// The desktop app's binary runs as plain Node with this (ADR 0002): the service needs no Node install.
	if (runAsNode) out.ELECTRON_RUN_AS_NODE = '1';
	// KANBASH_TMUX='' means "tmux off": an empty value is kept too.
	for (const k of NAMES) if (env(k) || (k === 'TMUX' && env(k) === '')) out['KANBASH_' + k] = env(k);
	for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) if (process.env[k]) out[k] = process.env[k];
	return out;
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
const OLD_PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${OLD_LABEL}.plist`);
/** Removes the service installed under the old name, if any; a note for the output, or ''. */
function macRemoveOld() {
	if (!fs.existsSync(OLD_PLIST)) return '';
	run('launchctl', ['bootout', `${DOMAIN()}/${OLD_LABEL}`], true);
	fs.rmSync(OLD_PLIST, { force: true });
	return `Removed the old service ${OLD_LABEL}.\n`;
}
const mac = {
	install(opts = {}) {
		const old = macRemoveOld();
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
		return `${old}Installed (launchd, ${node}). Board: ${boardUrl()}`;
	},
	uninstall() {
		const old = macRemoveOld();
		run('launchctl', ['bootout', `${DOMAIN()}/${LABEL}`], true);
		fs.rmSync(PLIST, { force: true });
		return `${old}Removed ${LABEL}.`;
	},
	restart() {
		const r = run('launchctl', ['kickstart', '-k', `${DOMAIN()}/${LABEL}`], true);
		return r.status === 0 ? 'Restarted.' : notInstalled();
	},
	status() {
		const r = run('launchctl', ['print', `${DOMAIN()}/${LABEL}`], true);
		const lines = r.status === 0 ? r.stdout.split('\n').filter((l) => /^\s*(state|pid|last exit code) =/.test(l)) : [];
		return lines.length ? lines.map((l) => l.trim()).join('\n') : notInstalled();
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
const UNIT_NAME = 'kanbash.service';
const OLD_UNIT_NAME = 'claude-board.service'; // the name before 0.2.0: install and uninstall remove it
const UNIT = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'systemd', 'user', UNIT_NAME);
const OLD_UNIT = path.join(path.dirname(UNIT), OLD_UNIT_NAME);
function linuxRemoveOld() {
	if (!fs.existsSync(OLD_UNIT)) return '';
	run('systemctl', ['--user', 'disable', '--now', OLD_UNIT_NAME], true);
	fs.rmSync(OLD_UNIT, { force: true });
	run('systemctl', ['--user', 'daemon-reload'], true);
	return `Removed the old service ${OLD_UNIT_NAME}.\n`;
}
const sq = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
const linux = {
	install(opts = {}) {
		if (run('systemctl', ['--user', '--version'], true).status !== 0)
			throw Object.assign(new Error('systemd user services are not available here. Run the board with `npm start` (or in tmux/screen) instead.'), { status: 1 });
		const old = linuxRemoveOld();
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
		return `${old}Installed (systemd --user, ${node}). Board: ${boardUrl()}\nTo keep it running after you log out: loginctl enable-linger $USER`;
	},
	uninstall() {
		const old = linuxRemoveOld();
		run('systemctl', ['--user', 'disable', '--now', UNIT_NAME], true);
		fs.rmSync(UNIT, { force: true });
		run('systemctl', ['--user', 'daemon-reload'], true);
		return `${old}Removed ${UNIT_NAME}.`;
	},
	restart() {
		const r = run('systemctl', ['--user', 'restart', UNIT_NAME], true);
		return r.status === 0 ? 'Restarted.' : notInstalled();
	},
	status() {
		const r = run('systemctl', ['--user', 'is-active', UNIT_NAME], true);
		return fs.existsSync(UNIT) ? `state = ${r.stdout.trim() || 'unknown'}` : notInstalled();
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
/** "Not installed", or how to move a service still installed under the old name. */
function notInstalled() {
	const old = process.platform === 'darwin' ? OLD_PLIST : OLD_UNIT;
	return fs.existsSync(old) ? `Installed under the old name ${path.basename(old)}. Run once: npm run service:install` : 'Not installed. Run: npm run service:install';
}
const installed = () => (process.platform === 'darwin' ? fs.existsSync(PLIST) : process.platform === 'linux' ? fs.existsSync(UNIT) : false);

module.exports = { impl, installed, supported: !!impl, LABEL, OLD_LABEL, UNIT_NAME, DATA_DIR, boardUrl, plistText, unitText, envFor };
