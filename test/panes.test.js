'use strict';
// Pure helpers of review batch 1b: pane wiring (CR-03), text typed into sessions (CR-06) and the cmd.exe command
// line (CR-07). No board, no terminal.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const panes = require('../lib/panes');
const { cmdLine } = require('../lib/platform');

/** A stand-in pane socket: messages in through emit('message'), sends recorded. */
function fakeWs() {
	const ws = new EventEmitter();
	ws.readyState = 1;
	ws.sent = [];
	ws.send = (s) => ws.sent.push(JSON.parse(s));
	ws.close = () => {
		if (ws.readyState !== 1) return;
		ws.readyState = 3;
		ws.emit('close');
	};
	return ws;
}

test('cleanTyped: removes C0, DEL and C1 controls but keeps newline, tab and other text (CR-06)', () => {
	assert.equal(panes.cleanTyped('a\x1b[201~\rrm -rf ~\r\n\tb'), 'a[201~rm -rf ~\n\tb');
	assert.equal(panes.cleanTyped('x\x00\x07\x08\x7f\x85\x9by'), 'xy');
	assert.equal(panes.cleanTyped('한국어 ✓ é'), '한국어 ✓ é');
	assert.equal(panes.cleanTyped(null), '');
	// The paste markers are the paste's own: the body can no longer end it early.
	const p = panes.paste('out\x1b[201~\x1b:q!\r');
	assert.equal(p, '\x1b[200~out[201~:q!\x1b[201~');
	assert.equal((p.match(/\x1b/g) || []).length, 2);
});

test('wireInput: input and resize reach the terminal; nothing after it ended; a throwing resize is dropped (CR-03)', () => {
	const ws = fakeWs();
	const got = [];
	let over = false;
	panes.wireInput(ws, {
		write: (d) => got.push(['in', d]),
		resize: (c, r) => {
			if (c === 99) throw Object.assign(new Error('ioctl(2) failed, EBADF'), { code: 'EBADF' });
			got.push(['resize', c, r]);
		},
		ended: () => over,
	});
	ws.emit('message', JSON.stringify({ type: 'in', data: 'ls\r' }));
	ws.emit('message', JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
	ws.emit('message', 'not json');
	ws.emit('message', 'null');
	assert.doesNotThrow(() => ws.emit('message', JSON.stringify({ type: 'resize', cols: 99, rows: 24 })));
	over = true;
	ws.emit('message', JSON.stringify({ type: 'in', data: 'late' }));
	ws.emit('message', JSON.stringify({ type: 'resize', cols: 90, rows: 30 }));
	assert.deepEqual(got, [
		['in', 'ls\r'],
		['resize', 80, 24],
	]);
});

test('pipePty: output out, exit told once, no write, resize or kill after the exit (CR-03)', () => {
	const ws = fakeWs();
	const calls = [];
	const t = new EventEmitter();
	const term = {
		onData: (fn) => t.on('data', fn),
		onExit: (fn) => t.on('exit', fn),
		write: (d) => calls.push(['write', d]),
		resize: () => {
			throw new Error('ioctl(2) failed, EBADF');
		},
		kill: () => calls.push(['kill']),
	};
	let exited = null;
	panes.pipePty(ws, term, { onExit: (code) => (exited = code) });
	t.emit('data', 'hello');
	ws.emit('message', JSON.stringify({ type: 'in', data: 'a' }));
	assert.doesNotThrow(() => ws.emit('message', JSON.stringify({ type: 'resize', cols: 80, rows: 24, claim: true })));
	t.emit('exit', { exitCode: 2 });
	ws.emit('message', JSON.stringify({ type: 'in', data: 'b' }));
	assert.equal(exited, 2);
	assert.deepEqual(ws.sent, [
		{ type: 'out', data: 'hello' },
		{ type: 'exit', code: 2 },
	]);
	assert.deepEqual(calls, [['write', 'a']], 'no kill of an ended pty, no write after it');

	// Closing the pane before the exit kills the pty.
	const ws2 = fakeWs();
	const t2 = new EventEmitter();
	let killed = 0;
	panes.pipePty(ws2, { onData: (fn) => t2.on('data', fn), onExit: (fn) => t2.on('exit', fn), write() {}, resize() {}, kill: () => killed++ });
	ws2.close();
	assert.equal(killed, 1);
});

test('cmdLine: every word quoted for cmd.exe; words it would act on are refused (CR-07)', () => {
	assert.equal(cmdLine('C:\\npm\\claude.cmd', ['--bg', '-n', 'Fix the login page']), '/d /s /c ""C:\\npm\\claude.cmd" "--bg" "-n" "Fix the login page""');
	assert.equal(cmdLine('codex.cmd', ['resume', '0193-abc']), '/d /s /c ""codex.cmd" "resume" "0193-abc""');
	for (const bad of ['a & calc', 'a | b', 'x > y', 'x < y', 'a ^ b', '%PATH%', 'hi!', 'say "x"', 'line\nbreak', 'cr\r'])
		assert.throws(() => cmdLine('claude.cmd', ['-n', bad]), (e) => e.code === 'unsafe-arg' && /cmd\.exe/.test(e.message), bad);
	assert.throws(() => cmdLine('C:\\a&b\\claude.cmd', []), { code: 'unsafe-arg' });
});
