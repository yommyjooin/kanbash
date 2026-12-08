// Everything that differs between macOS, Linux and Windows: where `claude` is, how to open a URL, which shell to run.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const HOME = os.homedir();

// Claude Code moves its config with CLAUDE_CONFIG_DIR; ~/.claude.json then lives inside that folder.
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR ? path.join(CLAUDE_DIR, '.claude.json') : path.join(HOME, '.claude.json');

// A service (launchd, systemd) starts with a bare PATH: add the usual install folders of claude and node.
const EXTRA_PATH = (
	IS_WIN
		? [path.join(HOME, '.local', 'bin'), process.env.APPDATA && path.join(process.env.APPDATA, 'npm')]
		: [path.join(HOME, '.local', 'bin'), path.join(HOME, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin']
).filter((d) => d && fs.existsSync(d));
const ENV = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
ENV.PATH = [...EXTRA_PATH, process.env.PATH || process.env.Path || ''].join(path.delimiter);
if (IS_WIN) ENV.Path = ENV.PATH;

/** Expands a leading ~ and resolves to an absolute path. */
function expandHome(p) {
	return path.resolve(String(p || '').replace(/^~(?=$|[\\/])/, HOME));
}

/** Shows a path with ~ for the home folder. */
function tildify(p) {
	const s = String(p || '');
	return s === HOME || s.startsWith(HOME + path.sep) ? '~' + s.slice(HOME.length) : s;
}

function findOnPath(names) {
	for (const dir of ENV.PATH.split(path.delimiter)) {
		for (const n of names) {
			const f = dir && path.join(dir, n);
			if (f && fs.existsSync(f)) return f;
		}
	}
	return null;
}

// CLAUDE_BOARD_CLAUDE wins; then PATH (with the extra folders); then the user's login shell, which knows
// PATH entries a service does not (nvm, custom rc files).
function resolveClaude() {
	if (process.env.CLAUDE_BOARD_CLAUDE) return process.env.CLAUDE_BOARD_CLAUDE;
	const onPath = findOnPath(IS_WIN ? ['claude.exe', 'claude.cmd'] : ['claude']);
	if (onPath) return onPath;
	if (!IS_WIN) {
		try {
			const sh = process.env.SHELL || '/bin/sh';
			const out = execFileSync(sh, ['-lc', 'command -v claude'], { env: ENV, timeout: 10000 }).toString().trim();
			if (out && fs.existsSync(out)) return out;
		} catch {}
	}
	return null;
}
const CLAUDE_FOUND = resolveClaude();
const CLAUDE_BIN = CLAUDE_FOUND || 'claude';
// npm's Windows shim (claude.cmd) cannot be spawned directly: it needs cmd.exe.
const NEEDS_SHELL = IS_WIN && /\.(cmd|bat)$/i.test(CLAUDE_BIN);

/** Runs the claude CLI and calls back like execFile. */
function runClaude(args, opts, cb) {
	const o = { env: ENV, windowsHide: true, ...opts };
	if (NEEDS_SHELL) return execFile(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', CLAUDE_BIN, ...args], o, cb);
	return execFile(CLAUDE_BIN, args, o, cb);
}

/** [file, args] for spawning claude in a pty. */
function claudeCommand(args) {
	return NEEDS_SHELL ? [process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', CLAUDE_BIN, ...args]] : [CLAUDE_BIN, args];
}

/** [file, args] for an interactive shell. */
function shellCommand() {
	if (IS_WIN) return [process.env.COMSPEC || 'cmd.exe', []];
	return [process.env.SHELL || (fs.existsSync('/bin/zsh') && IS_MAC ? '/bin/zsh' : '/bin/bash'), ['-l']];
}

/** Opens a URL in the default browser; does nothing where no opener exists (a headless server). */
function openUrl(url) {
	const cb = () => {};
	if (IS_MAC) return execFile('open', [url], cb);
	if (IS_WIN) return execFile(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', 'start', '""', url], { windowsHide: true }, cb);
	return execFile('xdg-open', [url], cb);
}

/** The folder of a Claude Code worktree path, split into [original repo, worktree name], or null. */
const WORKTREE_RE = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/;
function splitWorktree(cwd) {
	const m = WORKTREE_RE.exec(String(cwd || ''));
	return m ? { repo: m[1], name: m[2] } : null;
}

module.exports = {
	findOnPath,
	IS_WIN,
	IS_MAC,
	HOME,
	CLAUDE_DIR,
	CLAUDE_JSON,
	ENV,
	CLAUDE_BIN,
	CLAUDE_FOUND,
	runClaude,
	claudeCommand,
	shellCommand,
	openUrl,
	expandHome,
	tildify,
	splitWorktree,
};
