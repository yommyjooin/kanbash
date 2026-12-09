// Terminal panes (review CR-03, CR-40): one wiring between a pane's WebSocket and a terminal, for every open mode.
// Messages from the page: { type: 'in', data } and { type: 'resize', cols, rows, claim? }. To the page: out and exit.
'use strict';

/** Sends terminal output to the pane while its socket is open. */
function out(ws, data) {
	if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'out', data }));
}
/** Tells the pane that its terminal ended, then closes the socket. */
function ended(ws, code) {
	if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'exit', code }));
	ws.close();
}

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

/**
 * Input and resize from the pane to a terminal t: { write, resize, ended? }. Nothing reaches t after it ended.
 * A call that still fails is dropped: node-pty throws (EBADF) when its process ended between the check and the call,
 * and a throw in a socket listener would end the board.
 */
function wireInput(ws, t) {
	ws.on('message', (raw) => {
		let msg;
		try {
			msg = JSON.parse(raw);
		} catch {
			return;
		}
		if (!msg || (t.ended && t.ended())) return;
		try {
			if (msg.type === 'in' && typeof msg.data === 'string') t.write(msg.data);
			else if (msg.type === 'resize') resizeTo(t.resize, msg);
		} catch {}
	});
}

/**
 * Wires a node-pty terminal to a pane: output out, input and resize in. Closing the pane ends only this pty.
 * onExit runs when the pty ends, before the pane hears of it.
 */
function pipePty(ws, term, { onExit } = {}) {
	let done = false;
	term.onData((d) => out(ws, d));
	term.onExit(({ exitCode }) => {
		done = true;
		if (onExit) onExit(exitCode);
		ended(ws, exitCode);
	});
	wireInput(ws, { write: (d) => term.write(d), resize: (c, r) => term.resize(c, r), ended: () => done });
	ws.on('close', () => {
		if (done) return;
		try {
			term.kill();
		} catch {}
	});
}

// C0 controls but tab and newline, DEL, and C1 controls: ESC could end a bracketed paste and type keys (CR-06).
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Text that is safe to type into a session: no control characters but newline and tab. */
const cleanTyped = (s) => String(s == null ? '' : s).replace(CONTROL, '');
/** One bracketed paste of the cleaned text: newlines stay inside one message. */
const paste = (s) => `\x1b[200~${cleanTyped(s)}\x1b[201~`;

module.exports = { out, ended, resizeTo, wireInput, pipePty, cleanTyped, paste };
