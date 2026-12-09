'use strict';
// Pure helpers of review batch 1b: pane wiring (CR-03). No board, no terminal.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const panes = require('../lib/panes');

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
