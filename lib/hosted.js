// Hosted sessions (plan multi-agent Phase 2b): agents the board starts and keeps running, for agents without a
// daemon of their own (Codex; Claude has `claude --bg`). With tmux ≥ 3.2 they live on the board's own tmux socket
// and survive a board restart; without it (or on Windows) the board holds the terminal and it ends with the board (D2).
// The socket is the board's own (`-L cb-<hash of the data folder>`, `-f /dev/null`): never the user's tmux server or
// config, so the user's key bindings and sessions are untouched.
'use strict';
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { ENV, IS_WIN, findOnPath } = require('./platform');

const DATA = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const SOCKET = 'cb-' + crypto.createHash('sha1').update(DATA).digest('hex').slice(0, 8);
const BUFFER_MAX = 256 * 1024; // board-held terminals replay this much output to a pane that attaches later

/** tmux ≥ 3.2 (extended keys), or null. CLAUDE_BOARD_TMUX = '' turns tmux off. */
function findTmux() {
	if (IS_WIN || process.env.CLAUDE_BOARD_TMUX === '') return null;
	const bin = process.env.CLAUDE_BOARD_TMUX || findOnPath(['tmux']);
	if (!bin) return null;
	try {
		const v = execFileSync(bin, ['-V'], { env: ENV, encoding: 'utf8', timeout: 5000 }).trim(); // "tmux 3.8" / "tmux next-3.6"
		const m = v.match(/(\d+)\.(\d+)/);
		if (!m || Number(m[1]) < 3 || (Number(m[1]) === 3 && Number(m[2]) < 2)) return null;
		return { bin, version: v };
	} catch {
		return null;
	}
}
let TMUX = findTmux();

// -u: the pane is UTF-8 (xterm.js always is). Without it a client with no UTF-8 locale shows Korean as "_".
const tmuxArgs = (args) => ['-u', '-L', SOCKET, '-f', '/dev/null', ...args];
function tmux(args) {
	return new Promise((resolve, reject) =>
		execFile(TMUX.bin, tmuxArgs(args), { env: ENV, timeout: 10000, windowsHide: true }, (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve(out))),
	);
}

/** A tmux session name from a card id: [a-z0-9-] only (tmux treats ':' and '.' as target separators). */
const nameFor = (id) => 'kb-' + String(id).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);

// ---------- board-held terminals (no tmux) ----------
const held = new Map(); // name -> { pty, buf, clients:Set, exit: null | code, startedAt }
let pty = null;
const ptyModule = () => pty || (pty = require('node-pty'));

/**
 * Starts a hosted session. cmd: [file, args]. Returns { name, via: 'tmux' | 'board' }. Throws when the name is taken.
 * The first prompt is part of args (never typed or pasted into the terminal).
 */
async function start({ id, cwd, cmd, cols = 120, rows = 32 }) {
	const name = nameFor(id);
	if (await alive(name)) throw Object.assign(new Error(`a hosted session ${name} already runs`), { code: 'exists' });
	const [file, args] = cmd;
	if (TMUX) {
		await tmux(['new-session', '-d', '-s', name, '-x', String(cols), '-y', String(rows), '-c', cwd, '--', file, ...args]);
		// No status bar (the pane head is the board's); keep a long history; no tmux prefix surprises in the pane.
		for (const o of [['status', 'off'], ['history-limit', '50000'], ['extended-keys', 'on'], ['mouse', 'on']]) await tmux(['set-option', '-t', name, ...o]).catch(() => {});
		return { name, via: 'tmux' };
	}
	const p = ptyModule().spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: ENV });
	const h = { pty: p, buf: '', clients: new Set(), exit: null, startedAt: Date.now() };
	p.onData((d) => {
		h.buf = (h.buf + d).slice(-BUFFER_MAX);
		for (const fn of h.clients) fn.data(d);
	});
	p.onExit(({ exitCode }) => {
		h.exit = exitCode;
		for (const fn of h.clients) fn.exit(exitCode);
	});
	held.set(name, h);
	return { name, via: 'board' };
}

/** True while the session runs. A tmux session ends with its process (remain-on-exit is off). */
async function alive(name) {
	if (held.has(name)) return held.get(name).exit === null;
	if (!TMUX) return false;
	return tmux(['has-session', '-t', '=' + name]).then(() => true, () => false);
}

/** Names of the running hosted sessions: { name: 'tmux' | 'board' }. */
async function list() {
	const out = {};
	for (const [n, h] of held) if (h.exit === null) out[n] = 'board';
	if (TMUX) {
		const s = await tmux(['list-sessions', '-F', '#{session_name}']).catch(() => '');
		for (const n of s.split('\n').filter((x) => x.startsWith('kb-'))) out[n] = 'tmux';
	}
	return out;
}

/**
 * Connects a pane. For tmux: returns [file, args] to spawn in a pty (`tmux attach`); closing the pane detaches only.
 * For a board-held terminal: returns { held } with replay and write/resize/detach functions.
 */
function attach(name, sink) {
	const h = held.get(name);
	if (h) {
		sink.data(h.buf);
		if (h.exit !== null) sink.exit(h.exit);
		h.clients.add(sink);
		return {
			held: true,
			write: (d) => h.exit === null && h.pty.write(d),
			resize: (c, r) => h.exit === null && h.pty.resize(c, r),
			detach: () => h.clients.delete(sink),
		};
	}
	if (!TMUX) return null;
	return { held: false, cmd: [TMUX.bin, tmuxArgs(['attach-session', '-t', '=' + name])] };
}

async function kill(name) {
	const h = held.get(name);
	if (h) {
		if (h.exit === null) h.pty.kill();
		held.delete(name);
		return;
	}
	if (TMUX) await tmux(['kill-session', '-t', '=' + name]).catch(() => {});
}

/**
 * Types text into a running hosted session as one bracketed paste, then Enter, like the Spec tab's Send does in a pane
 * (ADR 0004 A7). Resolves false when the session does not run.
 */
async function type(name, text) {
	const h = held.get(name);
	const enter = () => new Promise((r) => setTimeout(r, 400));
	if (h) {
		if (h.exit !== null) return false;
		h.pty.write(`\x1b[200~${text}\x1b[201~`);
		await enter();
		if (h.exit === null) h.pty.write('\r');
		return true;
	}
	if (!TMUX || !(await alive(name))) return false;
	await tmux(['set-buffer', '-b', 'kb-auto', '--', text]);
	await tmux(['paste-buffer', '-p', '-d', '-b', 'kb-auto', '-t', '=' + name]);
	await enter();
	await tmux(['send-keys', '-t', '=' + name, 'Enter']);
	return true;
}

const info = () => ({ via: TMUX ? 'tmux' : 'board', tmux: TMUX && TMUX.version, socket: TMUX ? SOCKET : null });
/** Tests: switch tmux off or back on. */
const _setTmux = (on) => (TMUX = on ? findTmux() : null);

/**
 * Applies a pane's size. With `claim`, it first goes one row off and back: tmux and `claude attach` follow the
 * last active client, and they ignore a resize to the same size, so the pane in view would stay cut off.
 */
function resizeTo(fn, msg) {
	const c = Math.min(Math.max(msg.cols | 0, 20), 400);
	const r = Math.min(Math.max(msg.rows | 0, 5), 200);
	if (msg.claim) fn(c, r > 5 ? r - 1 : r + 1);
	fn(c, r);
}

module.exports = { start, alive, list, attach, kill, type, info, nameFor, resizeTo, SOCKET, _setTmux };
