'use strict';
// Phase 5: opencode and Antigravity tasks made on the board start hosted (board-held terminal, no tmux), join the
// session the agent writes, ask another agent, and Remove stops them and archives the card but keeps the conversation.
// Uses the stand-in CLIs; the tests write the agents' databases themselves.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');
const { repo, startBoard } = require('./helpers');

let sqlite = null;
try {
	execFileSync('sqlite3', ['-version'], { stdio: 'ignore' });
	sqlite = 'sqlite3';
} catch {}
const skip = (process.platform === 'win32' && 'the stand-in CLIs are #! scripts') || (!sqlite && 'no sqlite3 CLI');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (v) => (v === null || v === undefined ? 'null' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

function pane(b, query, until) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...query })}`, {
			headers: { Cookie: `cb_token=${b.token}`, Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const timer = setTimeout(() => ws.close(), 6000);
		ws.on('message', (raw) => {
			const m = JSON.parse(raw);
			if (m.type === 'out') out += m.data;
			if (until.test(out)) ws.close();
		});
		ws.on('close', () => (clearTimeout(timer), resolve(out)));
		ws.on('error', reject);
	});
}
async function cardOf(b, id) {
	for (let i = 0; i < 40; i++) {
		const c = (await b.req('GET', '/api/board')).body.cards.find((x) => x.kind === 'hosted' && x.hosted && x.hosted.boardCard === id);
		if (c) return c;
		await wait(150);
	}
	return null;
}

test('hosted opencode task: start with --prompt, link, Ask, Remove keeps the conversation (Phase 5)', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	const b = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => b.stop());

	const res = await b.req('POST', '/api/cards', { body: { title: 'Port check', cwd: dir, agent: 'opencode', model: 'ignored-model', goal: 'Fix the port check' } });
	assert.equal(res.status, 201);
	const id = res.body.id;
	const out = await pane(b, { mode: 'start', key: `card:${id}` }, /fake-opencode --prompt/);
	assert.match(out, /\$ opencode … \(spec as first prompt\) in /);
	assert.match(out, /fake-opencode --prompt .*Fix the port check/s);
	assert.doesNotMatch(out, /ignored-model/, 'the interactive start takes no model');

	// The session opencode writes for the task: same folder, started after it.
	const data = path.join(b.home, '.local', 'share', 'opencode');
	fs.mkdirSync(data, { recursive: true });
	const now = Date.now();
	execFileSync(sqlite, [path.join(data, 'opencode.db')], {
		input: [
			'create table session_v2 (id text primary key, project_id text, parent_id text, slug text, directory text, title text, version text, model text, time_created integer, time_updated integer, time_busy integer, time_idle integer, idle_outcome text, time_archived integer, time_suspended integer);',
			'create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, data text);',
			'create table session_part (message_id text, session_id text, ordinal integer, type text, data text);',
			'create table credential (id text primary key);',
			`insert into session_v2 values (${['ses_task00000001', 'p1', null, 's', dir, 'Fix the port check', '2.4.6', null, now, now, now, null, null, null, null].map(q).join(', ')});`,
		].join('\n'),
	});
	const c = await cardOf(b, id);
	assert.ok(c, 'the task card joins its opencode session');
	assert.deepEqual([c.key, c.name, c.hosted.alive, c.hosted.via, c.column], ['opencode:ses_task00000001', 'Port check', true, 'board', 'working']);

	// Ask: an opencode card asks Claude (the stand-in Claude CLI is there), read-only.
	const ask = await b.req('POST', `/api/cards/${encodeURIComponent(c.key)}/ask`, { body: { question: 'Is this right?' } });
	assert.equal(ask.status, 201);
	assert.deepEqual([ask.body.options.agent, ask.body.options.readOnly, ask.body.options.permissionMode], ['claude', true, 'plan']);
	assert.match(fs.readFileSync(ask.body.promptFile, 'utf8'), /Another coding agent \(opencode\)/);

	// Remove: stops the terminal, keeps the conversation, archives its card, forgets the task.
	const rm = await b.req('POST', `/api/cards/${encodeURIComponent(c.key)}/remove`, { body: {} });
	assert.equal(rm.status, 200);
	assert.match(rm.body.output, /Stopped the hosted terminal/);
	assert.match(rm.body.output, /Kept the opencode conversation \(opencode -s ses_task00000001 continues it\)/);
	const after = (await b.req('GET', '/api/board')).body.cards.find((x) => x.key === 'opencode:ses_task00000001');
	assert.deepEqual([after.kind, after.archived, !!after.hosted], ['observed', true, false]);
	assert.ok(!(await b.req('GET', '/api/board')).body.cards.some((x) => x.key === `card:${id}`), 'the task card is gone');

	// An observed session the board did not start: nothing to end, so no Remove.
	assert.equal((await b.req('POST', `/api/cards/${encodeURIComponent(c.key)}/remove`, { body: {} })).body.code, 'not-supported');
});

test('hosted Antigravity task: start with -i, --model and read-only as --mode plan; unknown agents refused (Phase 5)', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	const b = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => b.stop());

	assert.equal((await b.req('POST', '/api/cards', { body: { title: 'x', cwd: dir, agent: 'gemini' } })).body.code, 'bad-agent');
	const res = await b.req('POST', '/api/cards', { body: { title: 'Agy task', cwd: dir, agent: 'antigravity', model: 'gemini-test', goal: 'Read the code' } });
	assert.equal(res.status, 201);
	const out = await pane(b, { mode: 'start', key: `card:${res.body.id}` }, /fake-agy --model/);
	assert.match(out, /fake-agy --model gemini-test -i .*Read the code/s);

	// Read-only (no board path sets it for Antigravity yet: Ask sends to Claude or Codex) maps to plan mode.
	const { startArgs } = require('../lib/providers/antigravity');
	assert.deepEqual(startArgs('go', { readOnly: true }), ['--mode', 'plan', '-i', 'go']);
});
