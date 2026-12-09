'use strict';
// CR-23: git calls the user waits for run before background refreshes when all slots are busy.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const { tmp } = require('./helpers');

process.env.CLAUDE_BOARD_DIR = tmp('kanbash-queue-');
const started = [];
// Stand-in execFile: each call waits until the test ends it.
cp.execFile = (bin, args, opts, cb) => {
	started[started.length] = { name: args[args.length - 1], cb };
};
const changes = require('../lib/changes');

test('git queue: a user call waiting behind background calls starts first (CR-23)', async () => {
	const done = [];
	const run = (name, bg) => (bg ? changes.background(() => changes.git('/r', [name])) : changes.git('/r', [name])).then(() => done.unshift(name));
	const all = [run('u1'), run('u2'), run('b1', true), run('b2', true), run('b3', true), run('u3')];
	assert.deepEqual(started.map((c) => c.name), ['u1', 'u2', 'b1'], 'three slots');
	started[0].cb(null, '');
	assert.equal(started[3].name, 'u3', 'the freed slot goes to the user call, not the older background ones');
	started[1].cb(null, '');
	assert.equal(started[4].name, 'b2');
	for (const c of started.slice(2)) c.cb(null, '');
	started[5].cb(null, '');
	await Promise.all(all);
	assert.equal(done.length, 6);
});
