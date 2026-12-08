'use strict';
// Phase R: finished work in In Review. A result check appears, Mark as done takes the card out and the choice
// survives a board restart, a new `result:` brings it back, and questions stay above result checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { repo, iso, jsonl, codexRollout, claudeTranscript, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const SID = '22222222-3333-4444-8555-666666666666';
const CID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const turn = (n, result) => [
	{ timestamp: iso(), type: 'event_msg', payload: { type: 'task_started', turn_id: `t${n}` } },
	{ timestamp: iso(), type: 'event_msg', payload: { type: 'user_message', message: `step ${n}` } },
	{ timestamp: iso(), type: 'event_msg', payload: { type: 'task_complete', turn_id: `t${n}`, last_agent_message: `Done.\nresult: ${result}` } },
];

test('In Review: result check, Mark as done, restart, new result, order', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const claude = { FAKE_CLAUDE_AGENTS: JSON.stringify([{ sessionId: SID, cwd: dir, state: 'idle', status: 'idle', name: 'asks', startedAt: Date.now() }]) };
	let board = await startBoard(claude);
	t.after(() => board.stop());
	await board.req('GET', '/api/board'); // the first build records reviewSince: everything below is newer
	await new Promise((r) => setTimeout(r, 50));
	claudeTranscript(board.claudeDir, SID, dir, [
		{ type: 'user', sessionId: SID, cwd: dir, timestamp: iso(), message: { role: 'user', content: 'go' } },
		{ type: 'assistant', sessionId: SID, cwd: dir, timestamp: iso(), message: { id: 'm1', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'needs input: which port?' }] } },
	]);
	const file = codexRollout(board.codexHome, CID, [{ timestamp: iso(), type: 'session_meta', payload: { id: CID, cwd: dir, cli_version: '0.174.0', originator: 'codex_cli_rs', source: 'cli' } }, ...turn(1, 'first')]);
	const key = `codex:${CID}`;
	const get = async () => (await board.req('GET', '/api/board')).body;
	const until = async (fn) => {
		for (let i = 0; i < 40; i++) {
			const b = await get();
			if (fn(b)) return b;
			await new Promise((r) => setTimeout(r, 200));
		}
		throw new Error('never settled');
	};
	let b = await until((x) => x.cards.some((c) => c.key === key && c.column === 'needs') && x.cards.some((c) => c.sessionId === SID && c.column === 'needs'));
	const card = b.cards.find((c) => c.key === key);
	assert.deepEqual(card.needs.map((n) => [n.kind, n.text]), [['result', 'first']]);
	assert.equal(b.inbox[b.inbox.length - 1].kind, 'result', 'result checks come after the question');
	assert.ok(b.inbox[0].kind !== 'result');

	assert.equal((await board.req('POST', `/api/cards/${encodeURIComponent(key)}/done`)).status, 200);
	assert.equal((await board.req('POST', '/api/cards/nope/done')).status, 404);
	b = await get();
	assert.notEqual(b.cards.find((c) => c.key === key).column, 'needs');
	assert.ok(!b.inbox.some((i) => i.key === key));

	await board.stop();
	board = await startBoard(claude, { home: board.home });
	b = await until((x) => x.cards.some((c) => c.key === key));
	assert.notEqual(b.cards.find((c) => c.key === key).column, 'needs', 'still out after a restart');

	fs.appendFileSync(file, jsonl(turn(2, 'second')));
	b = await until((x) => (x.cards.find((c) => c.key === key) || {}).column === 'needs');
	assert.equal(b.cards.find((c) => c.key === key).needs[0].text, 'second');
});
