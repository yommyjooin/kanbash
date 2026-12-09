'use strict';
// The New task form's server side (Phase U batch C): read-only mode, base branch and submodules, the drafter
// (Claude, else Codex, else 400), and the "Done when" checklist.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { repo, git, tmp, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';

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

test('new task: read-only mode per agent, base branch and submodules', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	git(dir, 'branch', 'dev');
	const made = [];
	const b = await startBoard({ KANBASH_TMUX: '' });
	t.after(async () => {
		await b.stop();
		for (const d of made) fs.rmSync(d, { recursive: true, force: true });
	});
	const post = (body) => b.req('POST', '/api/cards', { body: { title: 'T', cwd: dir, ...body } });

	assert.equal((await post({ readOnly: 'yes' })).body.code, 'bad-request');
	assert.equal((await post({ submodules: 'no' })).body.code, 'bad-request');
	assert.equal((await post({ agent: 'opencode', readOnly: true })).body.code, 'no-read-only');
	for (const bad of ['-x', 'a..b', 'has space', 'a;b', 'x'.repeat(101)]) assert.equal((await post({ base: bad })).body.code, 'bad-base', bad);

	const claude = await post({ readOnly: true });
	assert.equal(claude.status, 201);
	assert.deepEqual([claude.body.options.readOnly, claude.body.options.permissionMode], [true, 'plan']);
	assert.equal((await post({ readOnly: true, permissionMode: 'acceptEdits' })).body.options.permissionMode, 'acceptEdits', 'Advanced wins');
	assert.equal((await post({ permissionMode: 'default' })).body.options.permissionMode, null, '"default" is no Claude mode any more');
	const edit = await post({ readOnly: false });
	assert.deepEqual([edit.body.options.readOnly, edit.body.options.permissionMode], [false, null]);

	const wt = await post({ agent: 'codex', worktree: true, base: 'dev', submodules: false });
	assert.deepEqual([wt.body.options.base, wt.body.options.submodules], ['dev', false]);
	const out = await pane(b, { mode: 'start', key: `card:${wt.body.id}` }, /fake-codex start/);
	assert.match(out, /worktree .* \(from dev\)/);
	made.push(...[...out.matchAll(/worktree (\S+)/g)].map((m) => m[1].replace('~', b.home))); // Array: Node 20 has no iterator .map
	assert.equal((await post({})).body.options.submodules, true);

	const ro = await post({ agent: 'codex', readOnly: true });
	assert.match(await pane(b, { mode: 'start', key: `card:${ro.body.id}` }, /fake-codex start/), /fake-codex start --sandbox read-only/);
});

test('draft-task: Claude when found, else Codex, else 400 no-drafter; the text goes through as it is', { skip }, async (t) => {
	const log = path.join(tmp(), 'draft.jsonl');
	const url = 'https://tracker.example.com/T-1';
	const c = await startBoard({ FAKE_CLAUDE_DRAFT_LOG: log });
	t.after(() => c.stop());
	assert.equal((await c.req('GET', '/api/board')).body.drafter, 'claude');
	assert.equal((await c.req('POST', '/api/draft-task', { body: { text: '  ' } })).status, 400);
	const r = await c.req('POST', '/api/draft-task', { body: { text: `Fix the login ${url}` } });
	assert.equal(r.status, 200);
	assert.deepEqual(r.body, { title: 'Claude draft', goal: 'Drafted by Claude', doing: '', dos: ['claude do'], donts: [], done: ['claude done'], verify: [] });
	const sent = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[0]);
	assert.ok(sent.input.includes(`Fix the login ${url}`));
	assert.deepEqual(sent.args.slice(0, 3), ['-p', '--model', 'haiku']);

	const clog = path.join(tmp(), 'codex.jsonl');
	const x = await startBoard({ KANBASH_CLAUDE: '/nonexistent/claude', FAKE_CODEX_DRAFT_LOG: clog });
	t.after(() => x.stop());
	assert.equal((await x.req('GET', '/api/board')).body.drafter, 'codex');
	const rx = await x.req('POST', '/api/draft-task', { body: { text: 'Add a retry' } });
	assert.equal(rx.status, 200);
	assert.equal(rx.body.title, 'Codex draft');
	assert.deepEqual(rx.body.done, ['codex done']);
	const args = JSON.parse(fs.readFileSync(clog, 'utf8').trim().split('\n')[0]).args;
	assert.deepEqual(args.slice(0, 3), ['exec', '--sandbox', 'read-only']);
	assert.deepEqual(fs.readdirSync(path.join(x.home, '.kanbash')).filter((f) => f.startsWith('draft-')), [], 'the answer file is deleted');

	const n = await startBoard({ KANBASH_CLAUDE: '/nonexistent/claude', KANBASH_CODEX: '/nonexistent/codex' });
	t.after(() => n.stop());
	assert.equal((await n.req('GET', '/api/board')).body.drafter, null);
	const rn = await n.req('POST', '/api/draft-task', { body: { text: 'x' } });
	assert.equal(rn.status, 400);
	assert.equal(rn.body.code, 'no-drafter');
});

test('Done when checklist: tick saved per card, counted on the card; bad item 400, unknown card 404', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	const b = await startBoard();
	t.after(() => b.stop());
	const card = (await b.req('POST', '/api/cards', { body: { title: 'Check', cwd: dir, done: 'one\ntwo\nthree' } })).body;
	const key = 'card:' + card.id;
	const get = async () => {
		for (let i = 0; i < 30; i++) {
			const c = (await b.req('GET', '/api/board')).body.cards.find((x) => x.key === key);
			if (c) return c;
			await new Promise((r) => setTimeout(r, 200));
		}
	};
	assert.deepEqual((await get()).checks, { done: 0, total: 3, items: {} });
	const url = `/api/cards/${encodeURIComponent(key)}/check`;
	const on = await b.req('POST', url, { body: { item: 'two', checked: true } });
	assert.equal(on.status, 200);
	assert.deepEqual([on.body.done, on.body.total], [1, 3]);
	assert.deepEqual((await get()).checks, { done: 1, total: 3, items: { two: true } });
	assert.equal((await b.req('POST', url, { body: { item: 'two', checked: false } })).body.done, 0);
	assert.equal((await b.req('POST', url, { body: { item: 'nope', checked: true } })).body.code, 'bad-item');
	assert.equal((await b.req('POST', url, { body: { item: 'one' } })).status, 400);
	assert.equal((await b.req('POST', '/api/cards/card%3Aabsent/check', { body: { item: 'one', checked: true } })).status, 404);
	// Editing the list keeps the ticks of the lines that stay.
	await b.req('POST', url, { body: { item: 'three', checked: true } });
	assert.equal((await b.req('PUT', `/api/cards/${encodeURIComponent(key)}/spec`, { body: { goal: '', dos: [], donts: [], done: ['three', 'four'], verify: [] } })).status, 200);
	assert.deepEqual((await get()).checks, { done: 1, total: 2, items: { three: true } });
});

test('GET /api/repos/branches lists local branches; a missing folder is 400', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	git(dir, 'branch', 'dev');
	const b = await startBoard();
	t.after(() => b.stop());
	const r = await b.req('GET', `/api/repos/branches?cwd=${encodeURIComponent(dir)}`);
	assert.deepEqual([...r.body.branches].sort(), ['dev', 'main']);
	assert.equal((await b.req('GET', '/api/repos/branches?cwd=/nonexistent/x')).status, 400);
	assert.deepEqual((await b.req('GET', `/api/repos/branches?cwd=${encodeURIComponent(tmp())}`)).body.branches, []);
});

test('claude start: a Korean-only title gets a worktree; an untrusted folder is trusted in the pane, then the task starts', { skip }, async (t) => {
	const dir = fs.realpathSync(repo({ 'a.txt': 'a\n' }));
	const log = path.join(tmp(), 'bg.jsonl');
	const made = [];
	t.after(() => {
		for (const d of made) fs.rmSync(d, { recursive: true, force: true });
	});
	const open = (b, q, stop) =>
		new Promise((resolve, reject) => {
			const msgs = [];
			const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q })}`, {
				headers: { Cookie: `cb_token=${b.token}`, Origin: `http://127.0.0.1:${b.port}` },
			});
			const timer = setTimeout(() => ws.close(), 6000);
			ws.on('message', (raw) => {
				const m = JSON.parse(raw);
				msgs.push(m);
				if (stop.includes(m.type)) ws.close();
			});
			ws.on('close', () => {
				clearTimeout(timer);
				const out = msgs.filter((m) => m.type === 'out').map((m) => m.data).join('');
				made.push(...[...out.matchAll(/worktree (\S+)/g)].map((m) => m[1].replace('~', b.home)));
				resolve({ out, msgs });
			});
			ws.on('error', reject);
		});
	const board = async (env) => {
		const b = await startBoard({ KANBASH_TMUX: '', FAKE_CLAUDE_BG_LOG: log, ...env });
		t.after(() => b.stop());
		const card = (await b.req('POST', '/api/cards', { body: { title: '테스트', cwd: dir, worktree: true } })).body;
		return { b, key: `card:${card.id}` };
	};

	const one = await board({});
	const ok = await open(one.b, { mode: 'start', key: one.key }, ['job']);
	assert.match(ok.out, /worktree \S+--task-[0-9a-f]+ on agent\/task-/, 'the card id names the worktree');
	assert.ok(ok.msgs.some((m) => m.type === 'job'));

	const two = await board({ FAKE_CLAUDE_UNTRUSTED: '1' });
	const refused = await open(two.b, { mode: 'start', key: two.key }, ['trust']);
	const trust = refused.msgs.find((m) => m.type === 'trust');
	assert.ok(trust && trust.dir.includes('--task-'), 'the pane learns why, with the folder Claude ran in');
	const asked = await open(two.b, { mode: 'trust', key: two.key }, ['trusted']);
	assert.match(asked.out, /Do you trust the files in this folder/, "Claude's own question shows in the pane");
	assert.ok(asked.msgs.some((m) => m.type === 'trusted'), 'the board sees the accepted trust');
	const started = await open(two.b, { mode: 'start', key: two.key }, ['job']);
	assert.ok(started.msgs.some((m) => m.type === 'job'), 'the start works now');
	assert.match(started.out, new RegExp(`worktree ${trust.dir.replace(two.b.home, '~').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} on`), 'the same worktree, no second one');
});
