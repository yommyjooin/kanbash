'use strict';
// Edit a task that has not started (feature U, 2026-12-10): PATCH /api/cards/:key takes the fields of POST /api/cards,
// all optional, under the same rules; 404 for an unknown card; 409 `started` once the task has started or starts now.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { repo, tmp, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ENV = { KANBASH_TMUX: '', SHELL: '/bin/sh' };

function openPane(b, q) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q, k: b.key })}`, {
			headers: { Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const closed = new Promise((r) => ws.on('close', r));
		ws.on('message', (m) => {
			const j = JSON.parse(m);
			if (j.type === 'out') out += j.data;
		});
		ws.on('open', () => resolve({ ws, out: () => out, closed }));
		ws.on('error', reject);
	});
}

test('PATCH /api/cards/:key: the same rules as POST, partial updates, 404 (feature U)', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	const other = fs.realpathSync(repo({ 'b.txt': 'b\n' }));
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	const made = await b.req('POST', '/api/cards', {
		body: { title: 'First', cwd: dir, labels: ['x'], goal: 'G', dos: 'd1\nd2', done: 'ok', readOnly: true, worktree: true, base: 'main', model: 'haiku' },
	});
	assert.equal(made.status, 201);
	const key = `/api/cards/${encodeURIComponent('card:' + made.body.id)}`;
	const patch = (body) => b.req('PATCH', key, { body });

	// Every bad field answers PATCH exactly as it answers POST.
	const bad = [
		{ title: '' },
		{ title: 'a\x1bb' },
		{ title: 'tab\there' },
		{ cwd: '/nonexistent/folder' },
		{ cwd: '' },
		{ labels: Array.from({ length: 9 }, (_, i) => 'l' + i) },
		{ labels: ['x'.repeat(33)] },
		{ agent: 'nobody' },
		{ model: 'has space' },
		{ readOnly: 'yes' },
		{ submodules: 'no' },
		{ agent: 'opencode' }, // the card is read-only: opencode has none
		{ base: '-x' },
		{ base: 'a..b' },
	];
	for (const body of bad) {
		const post = await b.req('POST', '/api/cards', { body: { title: 'T', cwd: dir, readOnly: true, ...body } });
		const p = await patch(body);
		assert.equal(post.status, 400, JSON.stringify(body));
		assert.deepEqual([p.status, p.body], [post.status, post.body], JSON.stringify(body));
	}
	assert.equal((await b.req('PATCH', key, { body: '[1]' })).body.code, 'bad-request');

	// Only the fields sent change; the rest stays.
	const r = await patch({ title: '  Second  ', labels: ['y', 'Y', 'z'], done: ['done 1', 'done 2'] });
	assert.equal(r.status, 200);
	assert.equal(r.body.title, 'Second');
	assert.deepEqual(r.body.labels, ['y', 'z']);
	assert.deepEqual(r.body.spec.done, ['done 1', 'done 2']);
	assert.equal(r.body.spec.goal, 'G');
	assert.deepEqual(r.body.spec.dos, ['d1', 'd2']);
	assert.equal(r.body.cwd, dir);
	assert.deepEqual(r.body.options, made.body.options);

	// Folder, agent and options; the read-only default mode follows the new mode.
	const o = await patch({ cwd: other, agent: 'codex', readOnly: false, base: null, model: '' });
	assert.equal(o.status, 200, JSON.stringify(o.body));
	assert.equal(o.body.cwd, other);
	assert.deepEqual([o.body.options.agent, o.body.options.readOnly, o.body.options.permissionMode, o.body.options.base, o.body.options.model], ['codex', false, null, null, null]);
	assert.equal(o.body.options.worktree, true, 'not sent: kept');
	// "Repository unknown" turns the worktree off and starts in the first repository folder.
	const f = await patch({ agent: 'claude', findRepo: true });
	assert.deepEqual([f.body.options.findRepo, f.body.options.worktree], [true, false]);
	// Leaving "repository unknown" needs a folder.
	assert.equal((await patch({ findRepo: false })).body.error, 'title and folder are required');
	const back = await patch({ findRepo: false, cwd: dir, worktree: true, permissionMode: 'acceptEdits' });
	assert.deepEqual([back.body.cwd, back.body.options.findRepo, back.body.options.worktree, back.body.options.permissionMode], [dir, false, true, 'acceptEdits']);
	// A chosen mode stays when the read-only setting changes.
	assert.equal((await patch({ readOnly: true })).body.options.permissionMode, 'acceptEdits');

	// The board shows the edit, with the options the dialog reads.
	const card = (await b.req('GET', '/api/board')).body.cards.find((c) => c.key === 'card:' + made.body.id);
	assert.equal(card.name, 'Second');
	assert.deepEqual(card.labels, ['y', 'z']);
	assert.equal(card.options.permissionMode, 'acceptEdits');

	// A template id must name a template; an unknown one takes it away.
	const tpl = (await b.req('GET', '/api/templates')).body.templates[0];
	assert.equal((await patch({ templateId: tpl.id })).body.options.templateId, tpl.id);
	assert.equal('templateId' in (await patch({ templateId: 'gone' })).body.options, false);

	// Unknown cards.
	assert.equal((await b.req('PATCH', '/api/cards/card%3Anope', { body: { title: 'x' } })).status, 404);
	assert.equal((await b.req('PATCH', '/api/cards/some-session', { body: { title: 'x' } })).status, 404);
});

test('PATCH /api/cards/:key: 409 started during a start and after it (feature U, CR-08)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const bgLog = path.join(tmp(), 'bg.jsonl');
	const b = await startBoard({ ...ENV, FAKE_CLAUDE_BG_LOG: bgLog });
	t.after(() => b.stop());
	// A slow, allowed start command holds the start lock while it runs.
	const slow = `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 1500)"`;
	assert.equal((await b.req('PUT', '/api/automations', { body: { enabled: true } })).status, 200);
	assert.equal((await b.req('PUT', '/api/automations', { body: { repo: dir, start: slow } })).status, 200);
	const file = path.join(b.home, '.kanbash', 'board.json');
	const j = JSON.parse(fs.readFileSync(file, 'utf8'));
	j.automations.allowed.push(require('crypto').createHash('sha256').update(slow).digest('hex'));
	fs.writeFileSync(file, JSON.stringify(j));

	const made = await b.req('POST', '/api/cards', { body: { title: 'Starts', cwd: dir, worktree: false } });
	const id = made.body.id;
	await b.req('GET', '/api/board');
	const p = await openPane(b, { mode: 'start', key: `card:${id}` });
	for (let i = 0; i < 60 && !/start command in/.test(p.out()); i++) await wait(50);
	const during = await b.req('PATCH', `/api/cards/card%3A${id}`, { body: { title: 'Changed' } });
	assert.deepEqual([during.status, during.body.code], [409, 'started']);
	const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).cards.find((c) => c.id === id);
	for (let i = 0; i < 100 && !saved().jobId; i++) await wait(50);
	p.ws.close();
	assert.ok(saved().jobId);
	const after = await b.req('PATCH', `/api/cards/card%3A${id}`, { body: { title: 'Changed' } });
	assert.deepEqual([after.status, after.body.code], [409, 'started']);
	assert.equal(saved().title, 'Starts', 'the start used the title from before; no edit came after it');
	assert.match(fs.readFileSync(bgLog, 'utf8'), /"Starts"/);
});

test('PATCH /api/cards/:key: an agent whose CLI is missing is 400 no-cli, as in POST (feature U)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({ ...ENV, KANBASH_CODEX: '/nonexistent/codex' });
	t.after(() => b.stop());
	const made = await b.req('POST', '/api/cards', { body: { title: 'T', cwd: dir } });
	const post = await b.req('POST', '/api/cards', { body: { title: 'T', cwd: dir, agent: 'codex' } });
	const p = await b.req('PATCH', `/api/cards/card%3A${made.body.id}`, { body: { agent: 'codex' } });
	assert.deepEqual([p.status, p.body], [400, post.body]);
	assert.equal(p.body.code, 'no-cli');
});
