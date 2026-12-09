'use strict';
// Board model fixes of the 2026-12-09 code review, batch 2: one bad card, failed sources, In Review rules, linking.
// Uses the stand-in CLIs and fixture session files; no real agent runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { repo, iso, tmp, jsonl, claudeTranscript, codexRollout, startBoard, request } = require('./helpers');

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

test('CR-36: a sessions file whose procStart is not its pid start time makes the pid not live', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	t.after(() => child.kill());
	const OK = '66666666-6666-4666-8666-666666666666';
	const lstart = (pid) => require('child_process').execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, encoding: 'utf8' }).trim();
	const b = await startBoard({
		FAKE_CLAUDE_AGENTS: JSON.stringify([
			{ sessionId: SID, cwd: dir, state: 'idle', status: 'idle', name: 'reused', startedAt: Date.now() - 60000, pid: process.pid },
			{ sessionId: OK, cwd: dir, state: 'idle', status: 'idle', name: 'own', startedAt: Date.now() - 60000, pid: child.pid },
		]),
	});
	t.after(() => b.stop());
	const sessions = path.join(b.claudeDir, 'sessions');
	fs.mkdirSync(sessions, { recursive: true });
	fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, procStart: 'Mon Jan  1 00:00:00 2001' }));
	fs.writeFileSync(path.join(sessions, `${child.pid}.json`), JSON.stringify({ pid: child.pid, sessionId: OK, procStart: lstart(child.pid) }));
	const x = (await b.req('GET', '/api/board')).body;
	const by = (s) => x.cards.find((c) => c.sessionId === s);
	assert.deepEqual([by(SID).live, by(SID).column], [false, 'done'], 'the pid now runs another process');
	assert.deepEqual([by(OK).live, by(OK).column], [true, 'idle']);
});

test('CR-34: Mark reviewed returns an observed card to the column its provider gives (Idle), not Done', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard();
	t.after(() => b.stop());
	await b.req('GET', '/api/board'); // records reviewSince
	await wait(50);
	const CX = 'cccccccc-dddd-4eee-8fff-000000000003';
	const ev = (payload) => ({ timestamp: iso(), type: 'event_msg', payload });
	codexRollout(b.codexHome, CX, [
		{ timestamp: iso(), type: 'session_meta', payload: { id: CX, cwd: dir, cli_version: '0.174.0', originator: 'codex_cli_rs', source: 'cli' } },
		ev({ type: 'task_started', turn_id: 't1' }),
		ev({ type: 'user_message', message: 'deploy' }),
		ev({ type: 'task_complete', turn_id: 't1', last_agent_message: 'needs input: which environment?' }),
	]);
	const key = `codex:${CX}`;
	let x = await until(b, (x) => (x.cards.find((c) => c.key === key) || {}).column === 'needs');
	assert.equal(x.cards.find((c) => c.key === key).restColumn, 'idle');
	assert.equal((await b.req('POST', `/api/cards/${encodeURIComponent(key)}/done`)).status, 200);
	x = (await b.req('GET', '/api/board')).body;
	assert.equal(x.cards.find((c) => c.key === key).column, 'idle', 'a recent session with nothing to review is Idle');
});

test('CR-27: an approved request leaves In Review once the session works after it, before PostToolUse', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({
		FAKE_CLAUDE_AGENTS: JSON.stringify([{ sessionId: SID, cwd: dir, state: 'idle', status: 'busy', name: 'runs', startedAt: Date.now() - 60000, pid: process.pid }]),
	});
	t.after(() => b.stop());
	const file = path.join(b.claudeDir, 'sessions', `${process.pid}.json`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const status = (updatedAt) => fs.writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: SID, status: 'busy', updatedAt }));
	status(Date.now() - 30000);
	const et = fs.readFileSync(path.join(b.home, '.claude-board', 'events-token'), 'utf8').trim();
	const ev = (event) => request(b.port, 'POST', '/api/events', { headers: { Authorization: `Bearer ${et}` }, body: { agent: 'claude', event, session: SID, tool: 'Bash' } });
	assert.equal((await ev('PermissionRequest')).status, 204);
	let c = (await b.req('GET', '/api/board')).body.cards.find((x) => x.sessionId === SID);
	assert.deepEqual([c.column, c.needs[0] && c.needs[0].kind], ['needs', 'approval'], 'waiting for the user, though the status is busy');
	await wait(20);
	status(Date.now()); // the user approved in the terminal; the tool runs and PostToolUse comes when it ends
	c = (await b.req('GET', '/api/board')).body.cards.find((x) => x.sessionId === SID);
	assert.equal(c.column, 'working');
	assert.ok(!c.needs.some((n) => n.kind === 'approval'));
});

test('CR-28: a failed `claude agents` call keeps the last Claude cards', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const list = path.join(tmp(), 'agents.json');
	fs.writeFileSync(list, JSON.stringify([{ sessionId: SID, cwd: dir, state: 'idle', status: 'idle', name: 'kept', startedAt: Date.now() - 60000 }]));
	const b = await startBoard({ FAKE_CLAUDE_AGENTS_FILE: list });
	t.after(() => b.stop());
	let x = (await b.req('GET', '/api/board')).body;
	assert.ok(x.cards.some((c) => c.sessionId === SID));
	fs.writeFileSync(list, 'FAIL');
	x = (await b.req('GET', '/api/board')).body;
	assert.ok(x.error, 'the failure shows');
	assert.ok(x.cards.some((c) => c.sessionId === SID && c.name === 'kept'), 'the card stays');
	assert.deepEqual(x.failed, ['claude']);
});
