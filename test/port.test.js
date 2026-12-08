'use strict';
// Rule 8: one board per OS user and data folder (board.lock, review R3). A busy port held by another program moves the board; its own running board does not.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { startBoard, freePort } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const occupy = (port) => new Promise((resolve) => { const s = net.createServer().listen(port, '127.0.0.1', () => resolve(s)); });

test('a port held by another program: the board moves to the next one and saves it', { skip }, async (t) => {
	const busy = await freePort();
	const other = await occupy(busy);
	t.after(() => other.close());
	const board = await startBoard({}, { savedPort: busy });
	t.after(() => board.stop());
	assert.notEqual(board.port, busy);
	assert.ok(board.port > busy && board.port < busy + 20);
	assert.match(board.log(), new RegExp(`Port ${busy} is used by another program`));
	assert.equal(Number(fs.readFileSync(path.join(board.home, '.claude-board', 'port'), 'utf8')), board.port);
	assert.equal((await board.req('GET', '/api/settings')).status, 200);
});

test('the same user\'s board already on the port: a second start says so and exits 0', { skip }, async (t) => {
	const first = await startBoard();
	t.after(() => first.stop());
	const second = await startBoard({}, { home: first.home, port: first.port, wait: false });
	assert.equal(second.exitCode(), 0);
	assert.match(second.log(), /already running on this data folder/);
});

test('one board per data folder: a second board on another port exits 0 and leaves the port file (review R3)', { skip }, async (t) => {
	const first = await startBoard();
	t.after(() => first.stop());
	const portFile = path.join(first.home, '.claude-board', 'port');
	const before = fs.readFileSync(portFile, 'utf8');
	const second = await startBoard({}, { home: first.home, port: await freePort(), wait: false });
	assert.equal(second.exitCode(), 0);
	assert.match(second.log(), /already running on this data folder/);
	assert.match(second.log(), new RegExp(`127\\.0\\.0\\.1:${first.port}/`));
	assert.equal(fs.readFileSync(portFile, 'utf8'), before, 'the port file still names the first board');
	assert.equal((await first.req('GET', '/api/settings')).status, 200, 'the first board still answers');
});

test('CLAUDE_BOARD_PORT held by another program: the board does not move and exits 1', { skip }, async (t) => {
	const busy = await freePort();
	const other = await occupy(busy);
	t.after(() => other.close());
	const board = await startBoard({}, { port: busy, wait: false });
	assert.equal(board.exitCode(), 1);
	assert.match(board.log(), /CLAUDE_BOARD_PORT is set/);
});
