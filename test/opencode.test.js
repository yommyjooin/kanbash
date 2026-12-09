'use strict';
// Phase 5: opencode sessions, observed (read-only). The test writes an opencode.db with the tables and columns that
// opencode 2.4.6 uses (spike D-9, 2026-12-09) and checks cards, columns, the drawer timeline, resume and inventory.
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

const SCHEMA = `
create table session_v2 (id text primary key, project_id text not null, parent_id text, slug text not null, directory text not null, title text, version text not null, model text, time_created integer, time_updated integer, time_busy integer, time_idle integer, idle_outcome text, time_archived integer, time_suspended integer);
create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer, data text);
create table session_part (message_id text, session_id text, ordinal integer, type text, data text);
create table credential (id text primary key);`;
const q = (v) => (v === null || v === undefined ? 'null' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** One session with a user message and, when `reply` is set, an assistant answer and an idle record. */
function session(id, dir, o) {
	const t0 = o.updated - 5000;
	const rows = [
		`insert into session_v2 values (${[id, 'p1', o.parent || null, 'slug', dir, o.title || null, '2.4.6', JSON.stringify({ id: 'big-pickle', providerID: 'opencode' }), t0, o.updated, o.busy ? o.updated - 1000 : t0, o.busy ? null : o.updated, o.busy ? null : o.outcome || 'succeeded', o.archived || null, null].map(q).join(', ')});`,
		`insert into session_message values (${[id + '_u', id, 'user', 1, t0, JSON.stringify({ time: { created: t0 }, text: o.prompt })].map(q).join(', ')});`,
	];
	if (o.reply) {
		rows.push(`insert into session_message values (${[id + '_a', id, 'assistant', 2, t0 + 10, JSON.stringify({ time: { created: t0 + 10 }, finish: 'stop', tokens: { input: 100, output: 5, reasoning: 2, cache: { read: 10, write: 0 } } })].map(q).join(', ')});`);
		o.reply.forEach((text, i) => rows.push(`insert into session_part values (${[id + '_a', id, i, 'text', JSON.stringify({ type: 'text', text })].map(q).join(', ')});`));
		if (!o.busy) rows.push(`insert into session_message values (${[id + '_i', id, 'idle', 3, o.updated, JSON.stringify({ time: { created: o.updated }, outcome: o.outcome || 'succeeded' })].map(q).join(', ')});`);
	}
	if (o.answer) rows.push(`insert into session_message values (${[id + '_u2', id, 'user', 4, o.updated, JSON.stringify({ time: { created: o.updated }, text: o.answer })].map(q).join(', ')});`);
	return rows.join('\n');
}

function pane(b, q, until) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q })}`, {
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

test('opencode: sessions from opencode.db, columns from busy/idle and the server, resume with -s, inventory (Phase 5)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => b.stop());
	const data = path.join(b.home, '.local', 'share', 'opencode');
	const state = path.join(b.home, '.local', 'state', 'opencode');
	fs.mkdirSync(data, { recursive: true });
	fs.mkdirSync(state, { recursive: true });
	const now = Date.now();
	const sql = [
		SCHEMA,
		session('ses_done00000001', dir, { updated: now - 60000, title: 'Fix the port check', prompt: 'fix the port check', reply: ['Fixed.\n', 'result: the port file is written'] }),
		session('ses_busy00000002', dir, { updated: now - 30 * 60000, prompt: 'run the long build', busy: true }),
		session('ses_dead00000003', dir, { updated: now - 30 * 60000, prompt: 'a run whose server died', busy: true }),
		session('ses_need00000004', dir, { updated: now - 120000, prompt: 'deploy?', reply: ['needs input: which environment?'] }),
		session('ses_fail00000005', dir, { updated: now - 3 * 3600000, prompt: 'old and failed', reply: ['boom'], outcome: 'failed' }),
		session('ses_child0000006', dir, { updated: now - 1000, prompt: 'a subagent', parent: 'ses_done00000001' }),
		session('ses_arch00000007', dir, { updated: now - 1000, prompt: 'archived', archived: now - 500 }),
		session('ses_old000000008', dir, { updated: now - 40 * 86400000, prompt: 'too old' }),
		session('ses_week00000009', dir, { updated: now - 2 * 86400000, prompt: 'two days ago', reply: ['done'] }),
		session('ses_answ00000010', dir, { updated: now - 60000, prompt: 'deploy?', reply: ['needs input: which environment?'], answer: 'staging' }),
	].join('\n');
	execFileSync(sqlite, [path.join(data, 'opencode.db')], { input: sql });

	// The shared server runs and started before the run (pid 1 stands in for it): a busy session is In Progress
	// however old its write.
	const bootedAt = Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', '1'], { env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, encoding: 'utf8' }).trim() + ' UTC');
	const oldServer = bootedAt < now - 31 * 60000;
	fs.writeFileSync(path.join(state, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:1', pid: oldServer ? 1 : process.pid }));
	let cards = (await b.req('GET', '/api/board')).body.cards.filter((c) => c.agent === 'opencode');
	const by = Object.fromEntries(cards.map((c) => [c.sessionId, c]));
	assert.deepEqual(Object.keys(by).sort(), ['ses_busy00000002', 'ses_dead00000003', 'ses_done00000001', 'ses_fail00000005', 'ses_need00000004', 'ses_answ00000010', 'ses_week00000009'].sort(), 'no sub-sessions, archived or old ones');
	const done = by.ses_done00000001;
	assert.deepEqual([done.key, done.kind, done.title, done.model, done.version, done.column], ['opencode:ses_done00000001', 'observed', 'Fix the port check', 'opencode/big-pickle', '2.4.6', 'idle']);
	assert.equal(fs.realpathSync(done.cwd), fs.realpathSync(dir));
	assert.equal(done.intent, 'fix the port check');
	assert.equal(done.result, 'the port file is written');
	if (oldServer) assert.equal(by.ses_busy00000002.column, 'working');
	assert.equal(by.ses_need00000004.column, 'needs');
	assert.equal(by.ses_need00000004.needs[0].text, 'which environment?');
	assert.equal(by.ses_answ00000010.column, 'idle', 'CR-30: a newer user message answered the question');
	assert.equal(by.ses_fail00000005.failed, 'failed');
	assert.equal(by.ses_fail00000005.column, 'done');

	// The server is gone: a "busy" row with no write for a while is a dead run, not work in progress.
	fs.writeFileSync(path.join(state, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:1', pid: 999999 }));
	cards = (await b.req('GET', '/api/board')).body.cards.filter((c) => c.agent === 'opencode');
	assert.equal(cards.find((c) => c.sessionId === 'ses_dead00000003').column, 'idle');
	// CR-32: a server runs, but it started after the run (this test process stands in for it): the run's server died.
	fs.writeFileSync(path.join(state, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:1', pid: process.pid }));
	cards = (await b.req('GET', '/api/board')).body.cards.filter((c) => c.agent === 'opencode');
	assert.equal(cards.find((c) => c.sessionId === 'ses_dead00000003').column, 'idle');

	// Drawer: one timeline entry per user message.
	const det = (await b.req('GET', '/api/cards/opencode%3Ases_done00000001/detail')).body;
	assert.equal(det.timeline.length, 1);
	assert.equal(det.timeline[0].state, 'turn done');
	assert.match(det.timeline[0].detail, /fix the port check/);

	// Resume runs `opencode -s <id>` in the session's folder.
	const out = await pane(b, { mode: 'resume', key: 'opencode:ses_done00000001' }, /fake-opencode -s/);
	assert.match(out, /\$ opencode -s ses_done00000001/);
	assert.match(out, /fake-opencode -s ses_done00000001 in /);

	// Remove: the board did not start this session, so there is nothing to end (Archive hides the card).
	assert.equal((await b.req('POST', '/api/cards/opencode%3Ases_done00000001/remove', { body: {} })).body.code, 'not-supported');
	// Ask the other agent: a read-only Claude card (the stand-in Claude CLI is there).
	assert.equal((await b.req('POST', '/api/cards/opencode%3Ases_done00000001/ask', { body: { question: 'x' } })).body.options.agent, 'claude');

	// Inventory: the CLI and its version; no stored provider credentials.
	const inv = (await b.req('GET', '/api/agents?fresh=1')).body.agents.find((a) => a.id === 'opencode');
	assert.equal(inv.cli.version, '7.7.7');
	assert.deepEqual(inv.auth, { signedIn: false, mode: null });
	assert.equal(inv.seen[0].version, '2.4.6');
	// Usage: in = input + cache, out = output + reasoning, per assistant message; four today, one two days ago.
	assert.deepEqual([inv.usage.day, inv.usage.week, inv.usage.ready], [{ in: 440, out: 28 }, { in: 550, out: 35 }, true]);
});
