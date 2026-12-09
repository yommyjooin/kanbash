// Everything that differs between macOS, Linux and Windows: where `claude` is, how to open a URL, which shell to run.
'use strict';
const { env } = require('./env');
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

// A service (launchd, systemd) starts with a bare PATH: add the usual install folders of agent CLIs and node.
// KANBASH_EXTRA_PATH (path-delimited) adds the user's own folders first.
const EXTRA_PATH = [
	...String(env('EXTRA_PATH') || '')
		.split(path.delimiter)
		.map((d) => d && expandHome(d)),
	...(IS_WIN
		? [path.join(HOME, '.local', 'bin'), process.env.APPDATA && path.join(process.env.APPDATA, 'npm'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
		: [
				path.join(HOME, '.local', 'bin'),
				path.join(HOME, '.claude', 'local'),
				path.join(HOME, '.npm-global', 'bin'),
				path.join(HOME, '.volta', 'bin'),
				path.join(HOME, '.bun', 'bin'),
				'/opt/homebrew/bin',
				'/usr/local/bin',
				'/snap/bin',
			]),
].filter((d) => d && fs.existsSync(d));
const ENV = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
// System tool folders go last: a launchd service's PATH has no /usr/sbin, where macOS keeps lsof (Phase 4 identity,
// Codex writer locks; C16, 2026-12-09).
const SYSTEM_PATH = IS_WIN ? [] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const basePath = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
ENV.PATH = [...EXTRA_PATH, ...basePath, ...SYSTEM_PATH.filter((d) => !basePath.includes(d) && fs.existsSync(d))].join(path.delimiter);
if (IS_WIN) ENV.Path = ENV.PATH;
// A service also starts with no locale: tmux then shows non-ASCII text (Korean, emoji) as "_", and shells and
// agents fall back to ASCII. Only when no locale is set at all; a user's own LANG / LC_* always wins.
if (!IS_WIN && !ENV.LC_ALL && !ENV.LC_CTYPE && !ENV.LANG) ENV.LANG = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';

/** Expands a leading ~ and resolves to an absolute path. */
function expandHome(p) {
	return path.resolve(String(p || '').replace(/^~(?=$|[\\/])/, HOME));
}

/** Shows a path with ~ for the home folder. */
function tildify(p) {
	const s = String(p || '');
	return s === HOME || s.startsWith(HOME + path.sep) ? '~' + s.slice(HOME.length) : s;
}

/** CLI file names to look for: `name` on macOS/Linux; `.exe`, then npm's `.cmd` shim on Windows. */
const cliNames = (name) => (IS_WIN ? [`${name}.exe`, `${name}.cmd`] : [name]);

function findOnPath(names) {
	for (const dir of ENV.PATH.split(path.delimiter)) {
		for (const n of names) {
			const f = dir && path.join(dir, n);
			if (f && fs.existsSync(f)) return f;
		}
	}
	return null;
}

/**
 * Where an agent CLI is: the env override wins (KANBASH_<NAME>, then the old CLAUDE_BOARD_<NAME>); then PATH with the
 * extra folders; then the user's login shell, which knows PATH entries a service does not (nvm, custom rc files).
 * null when not found.
 */
function resolveCli(name, envVar) {
	const short = envVar && envVar.replace(/^(KANBASH_|CLAUDE_BOARD_)/, '');
	if (short && env(short)) {
		const v = env(short);
		// A path to a missing file is "not found", not a hidden spawn ENOENT later. A bare command name stays valid.
		return /[\\/]/.test(v) && !fs.existsSync(v) ? null : v;
	}
	const onPath = findOnPath(cliNames(name));
	if (onPath) return onPath;
	if (!IS_WIN) {
		try {
			const sh = process.env.SHELL || '/bin/sh';
			// The name is fixed by the caller ([a-z]+), never user input.
			const out = execFileSync(sh, ['-lc', `command -v ${name}`], { env: ENV, timeout: 10000 }).toString().trim().split('\n').pop();
			if (out && path.isAbsolute(out) && fs.existsSync(out)) return out;
		} catch {}
	}
	return null;
}

// cmd.exe parses its command line again and acts on these, even inside quotes (%, !) (CR-07, "BatBadBut").
const CMD_UNSAFE = /["&|<>^%!\r\n]/;
/**
 * The cmd.exe command line that runs bin with args, every word quoted, as editor.js does. Throws (code 'unsafe-arg')
 * when a word holds a character cmd.exe would act on: no quoting makes those safe.
 */
function cmdLine(bin, args) {
	const all = [bin, ...args].map(String);
	const bad = all.find((w) => CMD_UNSAFE.test(w));
	if (bad !== undefined)
		throw Object.assign(new Error(`Cannot run ${path.basename(bin)} through cmd.exe: an argument holds one of " & | < > ^ % ! or a line break (${JSON.stringify(bad.slice(0, 60))}). Remove it, for example from the task title.`), { code: 'unsafe-arg' });
	return `/d /s /c "${all.map((w) => `"${w}"`).join(' ')}"`;
}
/**
 * [file, args] that run `bin` with args. npm's Windows `.cmd` shims cannot be spawned directly and need cmd.exe: then
 * args is one verbatim command line (a string), which node-pty takes as it is; runCli passes it verbatim too.
 */
function cliCommand(bin, args) {
	return IS_WIN && /\.(cmd|bat)$/i.test(bin) ? [process.env.COMSPEC || 'cmd.exe', cmdLine(bin, args)] : [bin, args];
}
/** Runs an agent CLI and calls back like execFile. */
function runCli(bin, args, opts, cb) {
	let file, a;
	try {
		[file, a] = cliCommand(bin, args);
	} catch (e) {
		return process.nextTick(cb, e, '', e.message), null;
	}
	const verbatim = typeof a === 'string';
	return execFile(file, verbatim ? [a] : a, { env: ENV, windowsHide: true, ...opts, ...(verbatim ? { windowsVerbatimArguments: true } : {}) }, cb);
}

const CLAUDE_FOUND = resolveCli('claude', 'KANBASH_CLAUDE');
const CLAUDE_BIN = CLAUDE_FOUND || 'claude';

/** Runs the claude CLI and calls back like execFile. */
function runClaude(args, opts, cb) {
	return runCli(CLAUDE_BIN, args, opts, cb);
}

/** [file, args] for spawning claude in a pty. */
function claudeCommand(args) {
	return cliCommand(CLAUDE_BIN, args);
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

/**
 * A path as a comparison key (plan rule 9): the real path (symlinks resolved; on macOS also the on-disk letter case),
 * one separator, lower case on Windows. For a missing path, the real path of its nearest existing parent plus the rest.
 * Use it to compare or index paths only; show and run git in the original path.
 */
function pathKey(p) {
	if (!p) return '';
	let head = path.resolve(String(p));
	const rest = [];
	for (let i = 0; i < 64; i++) {
		try {
			head = fs.realpathSync.native(head);
			break;
		} catch {
			const up = path.dirname(head);
			if (up === head) break;
			rest.unshift(path.basename(head));
			head = up;
		}
	}
	const k = path.join(head, ...rest);
	return IS_WIN ? k.replace(/\//g, '\\').toLowerCase() : k;
}

module.exports = {
	pathKey,
	findOnPath,
	resolveCli,
	cliCommand,
	cmdLine,
	runCli,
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
