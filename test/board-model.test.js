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

test('CR-30: a `needs input:` the user already answered leaves In Review (Claude, Codex)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const ASK = '55555555-5555-4555-8555-555555555555';
	const b = await startBoard({
		FAKE_CLAUDE_AGENTS: JSON.stringify([
			{ sessionId: SID, cwd: dir, state: 'idle', status: 'idle', name: 'answered', startedAt: Date.now() - 60000 },
			{ sessionId: ASK, cwd: dir, state: 'idle', status: 'idle', name: 'asking', startedAt: Date.now() - 60000 },
		]),
	});
	t.after(() => b.stop());
	const asks = (s, at) => ({ type: 'assistant', sessionId: s, cwd: dir, timestamp: iso(at), message: { id: 'm' + at, role: 'assistant', model: 'x', content: [{ type: 'text', text: 'needs input: which port?' }] } });
	const says = (s, at, text) => ({ type: 'user', sessionId: s, cwd: dir, timestamp: iso(at), message: { role: 'user', content: text } });
	claudeTranscript(b.claudeDir, SID, dir, [says(SID, 9000, 'go'), asks(SID, 8000), says(SID, 2000, '8080')]);
	claudeTranscript(b.claudeDir, ASK, dir, [says(ASK, 9000, 'go'), asks(ASK, 8000)]);
	const CX = 'cccccccc-dddd-4eee-8fff-000000000001';
	const ev = (at, payload) => ({ timestamp: iso(at), type: 'event_msg', payload });
	codexRollout(b.codexHome, CX, [
		{ timestamp: iso(9000), type: 'session_meta', payload: { id: CX, cwd: dir, cli_version: '0.174.0', originator: 'codex_cli_rs', source: 'cli' } },
		ev(9000, { type: 'task_started', turn_id: 't1' }),
		ev(9000, { type: 'user_message', message: 'deploy' }),
		ev(8000, { type: 'task_complete', turn_id: 't1', last_agent_message: 'needs input: which environment?' }),
		ev(2000, { type: 'user_message', message: 'staging' }),
	]);
	const x = await until(b, (x) => x.cards.some((c) => c.sessionId === ASK && c.column === 'needs'));
	const col = (pred) => x.cards.find(pred).column;
	assert.notEqual(col((c) => c.sessionId === SID), 'needs');
	assert.equal(col((c) => c.key === `codex:${CX}`), 'idle');
});

test('CR-29: a Codex turn_aborted ends the turn', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard();
	t.after(() => b.stop());
	const CX = 'cccccccc-dddd-4eee-8fff-000000000002';
	const ev = (at, payload) => ({ timestamp: iso(at), type: 'event_msg', payload });
	const file = codexRollout(b.codexHome, CX, [
		{ timestamp: iso(9000), type: 'session_meta', payload: { id: CX, cwd: dir, cli_version: '0.174.0', originator: 'codex_cli_rs', source: 'cli' } },
		ev(9000, { type: 'task_started', turn_id: 't1' }),
		ev(9000, { type: 'user_message', message: 'run it' }),
	]);
	const key = `codex:${CX}`;
	await until(b, (x) => (x.cards.find((c) => c.key === key) || {}).column === 'working');
	fs.appendFileSync(file, jsonl([ev(1000, { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' })]));
	await until(b, (x) => (x.cards.find((c) => c.key === key) || {}).column === 'idle', 'the aborted turn still shows as working');
	const det = (await b.req('GET', `/api/cards/${encodeURIComponent(key)}/detail`)).body;
	assert.equal(det.timeline[0].state, 'turn aborted');
});
