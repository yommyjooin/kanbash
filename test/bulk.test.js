'use strict';
// PM-F18: bulk actions, manual only. Archive Done cards older than N days (undo = unarchive the returned keys),
// and mark every result check reviewed while questions stay.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { repo, iso, codexRollout, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const DAY = 86400000;
const id = (n) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const rollout = (board, n, dir, agoMs, lastText, open = false) => {
	const at = (later) => iso(agoMs - later); // records in time order: the user message comes before the answer
	const file = codexRollout(board.codexHome, id(n), [
		{ timestamp: at(0), type: 'session_meta', payload: { id: id(n), cwd: dir, cli_version: '0.174.0', originator: 'codex_cli_rs', source: 'cli' } },
		{ timestamp: at(500), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
		{ timestamp: at(500), type: 'event_msg', payload: { type: 'user_message', message: `task ${n}` } },
		...(open ? [] : [{ timestamp: at(1000), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: lastText } }]),
	]);
	const when = new Date(Date.now() - agoMs);
	fs.utimesSync(file, when, when); // the board reads the file time too
	return `codex:${id(n)}`;
};
const until = async (board, fn) => {
	for (let i = 0; i < 40; i++) {
		const b = (await board.req('GET', '/api/board')).body;
		if (fn(b)) return b;
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error('never settled');
};

test('archive-bulk: archives old Done cards only, returns keys, validates days, undo by unarchive', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const board = await startBoard();
	t.after(() => board.stop());
	await board.req('GET', '/api/board');
	const old = rollout(board, 1, dir, 10 * DAY, 'Done.');
	const mid = rollout(board, 2, dir, 3 * DAY, 'Done.');
	const recent = rollout(board, 3, dir, 3 * 3600000, 'Done.');
	const working = rollout(board, 4, dir, 2 * 60000, '', true);
	const b = await until(board, (x) => [old, mid, recent, working].every((k) => x.cards.some((c) => c.key === k)));
	assert.equal(b.cards.find((c) => c.key === working).column, 'working');
	assert.equal(b.cards.find((c) => c.key === recent).column, 'done');

	for (const body of [{}, { olderThanDays: 0 }, { olderThanDays: 366 }, { olderThanDays: 1.5 }, { olderThanDays: '7' }]) {
		const r = await board.req('POST', '/api/cards/archive-bulk', { body });
		assert.equal(r.status, 400, JSON.stringify(body));
		assert.equal(r.body.code, 'bad-days');
	}

	let r = await board.req('POST', '/api/cards/archive-bulk', { body: { olderThanDays: 7 } });
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { archived: 1, keys: [old] });
	r = await board.req('POST', '/api/cards/archive-bulk', { body: { olderThanDays: 1 } });
	assert.deepEqual(r.body, { archived: 1, keys: [mid] }, 'the card archived before is not counted again');
	let cards = (await board.req('GET', '/api/board')).body.cards;
	const by = (k) => cards.find((c) => c.key === k);
	assert.equal(by(old).archived, true);
	assert.equal(by(mid).archived, true);
	assert.equal(by(recent).archived, false, 'a card from 3 hours ago is younger than 1 day');
	assert.equal(by(working).archived, false, 'In Progress is never archived');

	for (const k of [old, mid]) assert.equal((await board.req('POST', `/api/cards/${encodeURIComponent(k)}/unarchive`)).status, 200);
	cards = (await board.req('GET', '/api/board')).body.cards;
	assert.equal(by(old).archived, false);
	assert.equal(by(mid).archived, false);
});

test('done-results: marks result checks, leaves questions in In Review', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const board = await startBoard();
	t.after(() => board.stop());
	await board.req('GET', '/api/board'); // records reviewSince: the rollouts below are newer
	await new Promise((r) => setTimeout(r, 50));
	const r1 = rollout(board, 1, dir, 1000, 'Done.\nresult: first');
	const r2 = rollout(board, 2, dir, 1000, 'Done.\nresult: second');
	const ask = rollout(board, 3, dir, 1000, 'needs input: which port?');
	let b = await until(board, (x) => [r1, r2, ask].every((k) => (x.cards.find((c) => c.key === k) || {}).column === 'needs'));
	assert.equal(b.cards.find((c) => c.key === ask).needs[0].kind, 'input');

	const r = await board.req('POST', '/api/review/done-results');
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { marked: 2 });
	b = (await board.req('GET', '/api/board')).body;
	assert.notEqual(b.cards.find((c) => c.key === r1).column, 'needs');
	assert.notEqual(b.cards.find((c) => c.key === r2).column, 'needs');
	assert.equal(b.cards.find((c) => c.key === ask).column, 'needs', 'the question stays');
	assert.deepEqual((await board.req('POST', '/api/review/done-results')).body, { marked: 0 }, 'nothing left to mark');
});
