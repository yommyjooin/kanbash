'use strict';
// Phase 5: Antigravity CLI (`agy`) conversations, observed (read-only). The test writes a conversation_summaries.db
// with the table that agy 1.5.25 creates (schema copied 2026-12-09) and checks cards, columns, the drawer, resume and
// inventory. The status strings and time formats are guesses until a signed-in run confirms them (plan, Phase 5).
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
const WebSocket = require('ws');
const { repo, startBoard } = require('./helpers');

let sqlite = null;
try {
	execFileSync('sqlite3', ['-version'], { stdio: 'ignore' });
	sqlite = 'sqlite3';
} catch {}
const skip = (process.platform === 'win32' && 'the stand-in CLIs are #! scripts') || (!sqlite && 'no sqlite3 CLI');

const SCHEMA =
	'CREATE TABLE `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT "",`preview` text NOT NULL DEFAULT "",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT "",`source` text NOT NULL DEFAULT "",`project_id` text NOT NULL DEFAULT "",`agent_name` text NOT NULL DEFAULT "",`parent_conversation_id` text NOT NULL DEFAULT "",`nesting_depth` integer NOT NULL DEFAULT 0,`battle_id` text NOT NULL DEFAULT "",`winning_conversation_id` text NOT NULL DEFAULT "",`not_fully_idle` numeric NOT NULL DEFAULT false,`killed` numeric NOT NULL DEFAULT false,`last_user_input_time` datetime NOT NULL,`last_user_input_step_index` integer NOT NULL DEFAULT -1,`app_data_dir` text NOT NULL DEFAULT "",`raw_summary` blob,`group_id` text NOT NULL DEFAULT "",PRIMARY KEY (`conversation_id`));';
const q = (v) => (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** gorm's sqlite time text in +09:00 ("2026-12-09 01:03:00.123456789+09:00"). */
function gormTime(ms) {
	const d = new Date(ms + 9 * 3600000).toISOString(); // shift, then print with the +09:00 offset
	return `${d.slice(0, 10)} ${d.slice(11, 19)}.${d.slice(20, 23)}456789+09:00`;
}

function row(id, dir, o) {
	const t = o.rfc ? new Date(o.updated).toISOString() : gormTime(o.updated);
	const cols = {
		conversation_id: id,
		title: o.title || '',
		preview: o.preview || '',
		step_count: o.steps || 4,
		last_modified_time: t,
		workspace_uris: JSON.stringify(o.noFolder ? [] : ['file://' + dir]),
		status: o.status || 'CASCADE_RUN_STATUS_IDLE',
		source: 'CONVERSATION_SOURCE_CLI',
		agent_name: 'default',
		parent_conversation_id: o.parent || '',
		not_fully_idle: o.notFullyIdle ? 1 : 0,
		killed: o.killed ? 1 : 0,
		last_user_input_time: t,
	};
	return `insert into conversation_summaries (${Object.keys(cols).join(', ')}) values (${Object.values(cols).map(q).join(', ')});`;
}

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

/** Whether an agy process runs on this machine: the "stale running" rule only applies when none does. */
function agyRunning() {
	try {
		return String(execFileSync('ps', ['-axo', 'comm='])).split('\n').some((l) => /^(antigravity|agy)$/.test(path.basename(l.trim())));
	} catch {
		return true;
	}
}

test('antigravity: time formats the index may use', () => {
	const { timeOf } = require('../lib/providers/antigravity');
	assert.equal(timeOf('2026-12-09 01:03:00.123456789+09:00'), Date.parse('2026-12-08T16:03:00.123Z'));
	assert.equal(timeOf('2026-12-08T16:03:00Z'), Date.parse('2026-12-08T16:03:00Z'));
	assert.equal(timeOf('2026-12-08 16:03:00'), Date.parse('2026-12-08T16:03:00Z'), 'no zone: UTC');
	assert.equal(timeOf(1765209780), 1765209780000);
	assert.ok(Number.isNaN(timeOf('')));
});

test('antigravity: conversations from conversation_summaries.db, columns, resume with --conversation, inventory (Phase 5)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({ KANBASH_TMUX: '' });
	t.after(() => b.stop());
	const data = path.join(b.home, '.gemini', 'antigravity-cli');
	fs.mkdirSync(data, { recursive: true });
	const now = Date.now();
	// WAL mode like agy's file. agy removes -wal and -shm when it exits; the test does the same after a checkpoint, so
	// a plain read-only open fails and the board must read the file as immutable.
	const sql = [
		'PRAGMA journal_mode=WAL;',
		SCHEMA,
		row('conv-done-0001', dir, { updated: now - 60000, title: 'Fix the port check', preview: 'Fixed.\nresult: the port file is written' }),
		row('conv-run-00002', dir, { updated: now - 20000, status: 'CASCADE_RUN_STATUS_RUNNING', rfc: true }),
		row('conv-wait-0003', dir, { updated: now - 20000, notFullyIdle: true }),
		row('conv-stale-004', dir, { updated: now - 30 * 60000, status: 'CASCADE_RUN_STATUS_RUNNING' }),
		row('conv-need-0005', dir, { updated: now - 120000, preview: 'needs input: which environment?' }),
		row('conv-kill-0006', dir, { updated: now - 3 * 3600000, killed: true, status: 'CASCADE_RUN_STATUS_RUNNING' }),
		row('conv-child-007', dir, { updated: now - 1000, parent: 'conv-done-0001' }),
		row('conv-old-00008', dir, { updated: now - 40 * 86400000 }),
		row('conv-nofld-009', dir, { updated: now - 60000, noFolder: true }),
	].join('\n');
	// CR-32: an agy process runs, but it started after the stale run was asked for (a stand-in named agy).
	const realAgy = agyRunning();
	const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kanbash-agy-')), 'agy');
	fs.symlinkSync(process.execPath, bin);
	const agy = spawn(bin, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	t.after(() => (agy.kill(), fs.rmSync(path.dirname(bin), { recursive: true, force: true })));
	const db = path.join(data, 'conversation_summaries.db');
	execFileSync(sqlite, [db], { input: sql + '\nPRAGMA wal_checkpoint(TRUNCATE);' });
	for (const x of ['-wal', '-shm']) fs.rmSync(db + x, { force: true });
	// agy's real file fails a plain read-only open once its WAL files are gone; some SQLite builds (CI runners) open
	// this test file anyway. The board reads it as immutable either way, which the checks below cover.
	try {
		execFileSync(sqlite, ['-readonly', db, 'select count(*) from conversation_summaries'], { stdio: 'pipe' });
		t.diagnostic('this sqlite3 opens the file read-only; the immutable read is still what is tested');
	} catch {}

	const cards = (await b.req('GET', '/api/board')).body.cards.filter((c) => c.agent === 'antigravity');
	const by = Object.fromEntries(cards.map((c) => [c.sessionId, c]));
	assert.deepEqual(Object.keys(by).sort(), ['conv-done-0001', 'conv-kill-0006', 'conv-need-0005', 'conv-nofld-009', 'conv-run-00002', 'conv-stale-004', 'conv-wait-0003'], 'no sub-conversations or old ones');
	const done = by['conv-done-0001'];
	assert.deepEqual([done.key, done.kind, done.title, done.model, done.column], ['antigravity:conv-done-0001', 'observed', 'Fix the port check', null, 'idle']);
	assert.equal(fs.realpathSync(done.cwd), fs.realpathSync(dir));
	assert.equal(done.result, 'the port file is written');
	assert.ok(Math.abs(Date.parse(done.updatedAt) - (now - 60000)) < 1000, 'gorm time with an offset');
	assert.equal(by['conv-run-00002'].column, 'working', 'RUNNING, written just now');
	assert.equal(by['conv-wait-0003'].column, 'working', 'not_fully_idle');
	if (!realAgy) assert.equal(by['conv-stale-004'].column, 'idle', 'RUNNING, no agy process older than the run, no write for 30 min: the run died');
	assert.equal(by['conv-need-0005'].column, 'needs');
	assert.equal(by['conv-need-0005'].needs[0].text, 'which environment?');
	assert.deepEqual([by['conv-kill-0006'].failed, by['conv-kill-0006'].column], ['killed', 'done']);
	assert.deepEqual([by['conv-nofld-009'].cwd, by['conv-nofld-009'].resumable], [null, false]);

	// Drawer: the index holds no turns; one entry with the step count.
	const det = (await b.req('GET', '/api/cards/antigravity%3Aconv-done-0001/detail')).body;
	assert.equal(det.timeline.length, 1);
	assert.match(det.timeline[0].detail, /4 steps/);

	// Resume runs `agy --conversation <id>` in the conversation's folder.
	const out = await pane(b, { mode: 'resume', key: 'antigravity:conv-done-0001' }, /fake-agy --conversation/);
	assert.match(out, /\$ agy --conversation conv-done-0001/);
	assert.match(out, /fake-agy --conversation conv-done-0001 in /);

	// Remove: the board did not start this session, so there is nothing to end (Archive hides the card).
	assert.equal((await b.req('POST', '/api/cards/antigravity%3Aconv-done-0001/remove', { body: {} })).body.code, 'not-supported');
	// Ask the other agent: a read-only Claude card (the stand-in Claude CLI is there).
	assert.equal((await b.req('POST', '/api/cards/antigravity%3Aconv-done-0001/ask', { body: { question: 'x' } })).body.options.agent, 'claude');

	// Inventory: the CLI and its version; the sign-in state is unknown (system keychain, not read).
	const inv = (await b.req('GET', '/api/agents?fresh=1')).body.agents.find((a) => a.id === 'antigravity');
	assert.equal(inv.cli.version, '1.9.9');
	assert.deepEqual(inv.auth, { signedIn: null, mode: null });
	assert.equal(inv.upgrade, 'brew upgrade --cask antigravity-cli');
	assert.equal(inv.usage, null);
});
