'use strict';
// Board model fixes of the 2026-12-09 code review, batch 2: one bad card, failed sources, In Review rules, linking.
// Uses the stand-in CLIs and fixture session files; no real agent runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { repo, iso, tmp, jsonl, claudeTranscript, codexRollout, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const SID = '33333333-4444-4555-8666-777777777777';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(b, fn, what = 'never settled') {
	for (let i = 0; i < 50; i++) {
		const x = (await b.req('GET', '/api/board')).body;
		if (fn(x)) return x;
		await wait(150);
	}
	throw new Error(what);
}

test('CR-15: one session that fails to build hides no other card', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({
		FAKE_CLAUDE_AGENTS: JSON.stringify([
			{ sessionId: SID, cwd: dir, state: 'idle', status: 'idle', name: 'good', startedAt: Date.now() - 60000 },
			{ sessionId: '44444444-4444-4444-8444-444444444444', cwd: dir, state: 'idle', name: 'bad', startedAt: 'not a date' },
		]),
	});
	t.after(() => b.stop());
	const x = (await b.req('GET', '/api/board')).body;
	assert.deepEqual(x.cards.filter((c) => c.agent === 'claude').map((c) => c.name), ['good']);
	await b.req('GET', '/api/board');
	assert.equal(b.log().match(/claude card 44444444/g).length, 1, 'named once in the log');
});
