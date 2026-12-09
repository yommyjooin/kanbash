'use strict';
// The board's HTTP API against a server of its own: sign-in, origin and host checks, input checks, and cards built
// from fixture session files of both agents. Stand-in CLIs (test/fixtures) answer instead of claude and codex.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, repo, iso, claudeTranscript, codexRollout, startBoard, request } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const SID = '11111111-2222-4333-8444-555555555555';

test('board API', { skip }, async (t) => {
	const claudeRepo = repo({ 'CLAUDE.md': '- rule\n' });
	const codexRepo = repo({ 'AGENTS.md': '- rule\n' });
	const board = await startBoard({
		FAKE_CLAUDE_AGENTS: JSON.stringify([{ sessionId: SID, cwd: claudeRepo, state: 'idle', status: 'idle', name: 'fixture session', startedAt: Date.now() - 60000 }]),
	});
	t.after(() => board.stop());

	claudeTranscript(board.claudeDir, SID, claudeRepo, [
		{ type: 'user', sessionId: SID, cwd: claudeRepo, version: '2.1.300', gitBranch: 'main', timestamp: iso(5000), message: { role: 'user', content: 'Add tests' } },
		{
			type: 'assistant',
			sessionId: SID,
			cwd: claudeRepo,
			version: '2.1.300',
			timestamp: iso(4000),
			message: { id: 'msg_1', role: 'assistant', model: 'claude-test-model', content: [{ type: 'text', text: 'Which runner?\nneeds input: pick node:test or vitest' }], usage: { input_tokens: 10, output_tokens: 5 } },
		},
	]);
	codexRollout(board.codexHome, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', [
		{ timestamp: iso(9000), type: 'session_meta', payload: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', cwd: codexRepo, cli_version: '0.174.0', originator: 'codex_cli_rs', source: 'cli', git: { branch: 'main' } } },
		{ timestamp: iso(8000), type: 'turn_context', payload: { model: 'gpt-test' } },
		{ timestamp: iso(7000), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
		{ timestamp: iso(7000), type: 'event_msg', payload: { type: 'user_message', message: 'Fix the bug' } },
		{ timestamp: iso(6000), type: 'event_msg', payload: { type: 'agent_message', message: 'Fixed.\nresult: the bug is fixed' } },
		{ timestamp: iso(6000), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Fixed.\nresult: the bug is fixed' } },
	]);

	await t.test('sign-in: no key 401; the token cookie opens nothing; a foreign Host 421', async () => {
		assert.equal((await request(board.port, 'GET', '/api/board')).status, 401);
		assert.equal((await request(board.port, 'GET', '/api/board', { cookie: board.token })).status, 401);
		assert.equal((await board.req('GET', '/api/board')).status, 200);
		assert.equal((await board.req('GET', '/api/board', { headers: { Host: 'evil.example:80' } })).status, 421);
	});

	await t.test('app install (6a): manifest, icons and the page need no key; the favicon and the API do', async () => {
		const m = await request(board.port, 'GET', '/manifest.webmanifest');
		assert.equal(m.status, 200);
		assert.match(m.headers['content-type'], /application\/manifest\+json/);
		assert.equal(m.body.name, 'Kanbash');
		for (const i of m.body.icons) assert.equal((await request(board.port, 'GET', i.src)).status, 200, i.src);
		assert.equal((await request(board.port, 'GET', '/favicon.ico')).status, 401, 'the favicon stays behind the key (a probe gets only a proof, ADR 0005)');
		assert.equal((await request(board.port, 'GET', '/icons/nope.png')).status, 401);
		const page = await request(board.port, 'GET', `/?t=${board.token}`);
		assert.equal(page.status, 200, 'the page signs itself in (ADR 0006)');
		assert.equal(page.headers['set-cookie'], undefined);
		assert.ok(!page.body.includes(board.token), 'the page holds no token');
	});

	await t.test('a write from another origin is 403, even with the key', async () => {
		const r = await board.req('PUT', '/api/settings', { headers: { Origin: 'http://evil.example' }, body: { editor: 'x' } });
		assert.equal(r.status, 403);
	});

	await t.test('cards from both agents: version, model, column', async () => {
		let cards = [];
		for (let i = 0; i < 30 && cards.length < 2; i++) {
			cards = (await board.req('GET', '/api/board')).body.cards || [];
			if (cards.length < 2) await new Promise((r) => setTimeout(r, 200));
		}
		const c = cards.find((x) => x.sessionId === SID);
		assert.ok(c, 'Claude card');
		assert.equal(c.version, '2.1.300');
		assert.equal(c.model, 'claude-test-model');
		assert.equal(c.column, 'needs', 'a needs input: line puts it in In Review');
		assert.equal(c.needs[0].text, 'pick node:test or vitest');
		const x = cards.find((y) => y.agent === 'codex');
		assert.ok(x, 'Codex card');
		assert.equal(x.version, '0.174.0');
		assert.equal(x.model, 'gpt-test');
		assert.equal(x.originator, 'codex_cli_rs');
		assert.equal(x.origin, 'cli');
		assert.equal(x.result, 'the bug is fixed');
	});

	await t.test('agents: both CLIs found with their versions; no sign-in in an empty home', async () => {
		const r = await board.req('GET', '/api/agents?fresh=1');
		assert.equal(r.status, 200);
		const by = Object.fromEntries(r.body.agents.map((a) => [a.id, a]));
		assert.equal(by.claude.cli.version, '9.9.9');
		assert.equal(by.codex.cli.version, '8.8.8');
		assert.equal(by.claude.auth.signedIn, false);
		assert.equal(by.codex.auth.signedIn, false);
		assert.deepEqual(by.claude.seen, [{ version: '2.1.300', count: 1 }]);
		assert.equal(r.body.user.codex, null);
	});

	await t.test('instructions: 404 for a folder the board does not list; state for one it does', async () => {
		assert.equal((await board.req('GET', '/api/instructions?repo=/nope')).status, 404);
		assert.equal((await board.req('GET', '/api/instructions')).status, 404);
		let r;
		for (let i = 0; i < 30; i++) {
			r = await board.req('GET', `/api/instructions?repo=${encodeURIComponent(claudeRepo)}`);
			if (r.status === 200) break;
			await new Promise((res) => setTimeout(res, 200));
		}
		assert.equal(r.status, 200);
		assert.equal(r.body.state, 'claude-only');
		const c = await board.req('GET', `/api/instructions?repo=${encodeURIComponent(codexRepo)}`);
		assert.equal(c.body.state, 'codex-only');
		// Rule 9: another spelling of a listed folder (here a symlink) is the same repository.
		const link = path.join(tmp(), 'link');
		fs.symlinkSync(claudeRepo, link);
		const l = await board.req('GET', `/api/instructions?repo=${encodeURIComponent(link)}`);
		assert.equal(l.status, 200);
		assert.equal(l.body.state, 'claude-only');
	});

	await t.test('bad input: 400 with a reason, 404 for unknown cards', async () => {
		const cases = [
			['PUT', '/api/settings', {}, 400],
			['PUT', '/api/settings', { editor: 'a\nb' }, 400],
			['PUT', '/api/settings', { roots: 'not a list' }, 400],
			['PUT', '/api/hosting', {}, 400],
			['PUT', '/api/hosting', { host: 'github.com', service: 'nope' }, 400],
			['POST', '/api/cards', {}, 400],
			['POST', '/api/converse', {}, 400],
			['GET', '/api/cards/nope/detail', undefined, 404],
			['GET', '/api/cards/nope/base', undefined, 404],
		];
		for (const [method, p, body, want] of cases) {
			const r = await board.req(method, p, { body });
			assert.equal(r.status, want, `${method} ${p} ${JSON.stringify(body)}`);
			assert.ok(r.body && r.body.error, `${method} ${p}: an error message`);
		}
	});

	await t.test('labels: set, shown on the card, cleared; bad input 400; unknown card 404', async () => {
		const put = (key, labels) => board.req('PUT', `/api/cards/${encodeURIComponent(key)}/labels`, { body: { labels } });
		const r = await put(SID, 'bug, Client A, BUG');
		assert.equal(r.status, 200);
		assert.deepEqual(r.body.labels, ['bug', 'Client A']);
		const card = () => board.req('GET', '/api/board').then((x) => x.body.cards.find((c) => c.sessionId === SID));
		for (let i = 0; i < 30 && !(await card()).labels.length; i++) await new Promise((res) => setTimeout(res, 200));
		assert.deepEqual((await card()).labels, ['bug', 'Client A']);
		assert.equal((await put(SID, ['x'.repeat(33)])).status, 400);
		assert.equal((await put('nope', ['a'])).status, 404);
		assert.deepEqual((await put(SID, '')).body.labels, []);
	});

	await t.test('labels: a backlog card keeps the labels it was made with', async () => {
		const r = await board.req('POST', '/api/cards', { body: { title: 'later', cwd: codexRepo, labels: 'ops, docs' } });
		assert.equal(r.status, 201);
		assert.deepEqual(r.body.labels, ['ops', 'docs']);
		let c;
		for (let i = 0; i < 30 && !c; i++) {
			c = (await board.req('GET', '/api/board')).body.cards.find((x) => x.key === 'card:' + r.body.id);
			if (!c) await new Promise((res) => setTimeout(res, 200));
		}
		assert.equal(c.column, 'backlog');
		assert.deepEqual(c.labels, ['ops', 'docs']);
		const bad = await board.req('POST', '/api/cards', { body: { title: 'x', cwd: codexRepo, labels: ['a,b'] } });
		assert.equal(bad.status, 400);
	});

	await t.test('CR-56 to CR-59: unknown cards 404, a backlog force is 400, template reads write nothing, HEAD is GET', async () => {
		for (const [m, p] of [['PUT', '/api/cards/card:nope/spec'], ['POST', '/api/cards/card:nope/archive'], ['POST', '/api/cards/card:nope/unarchive']])
			assert.equal((await board.req(m, p, { body: {} })).status, 404, `${m} ${p}`);
		const r = await board.req('POST', '/api/cards', { body: { title: 'force', cwd: codexRepo } });
		const key = 'card:' + r.body.id;
		assert.equal((await board.req('PUT', `/api/cards/${encodeURIComponent(key)}/spec`, { body: { goal: 'g' } })).status, 200, 'a new card is found');
		assert.equal((await board.req('POST', `/api/cards/${encodeURIComponent(key)}/remove`, { body: { force: 'x' } })).status, 400);
		assert.equal((await board.req('POST', `/api/cards/${encodeURIComponent(key)}/remove`, { body: {} })).status, 200);
		const data = path.join(board.home, '.claude-board', 'board.json');
		const before = fs.existsSync(data) && JSON.parse(fs.readFileSync(data, 'utf8')).templates;
		const g = await board.req('PATCH', '/api/templates/not-a-template');
		assert.deepEqual([g.status, g.body.code], [404, 'no-template']);
		if (!before) assert.equal(JSON.parse(fs.readFileSync(data, 'utf8')).templates || null, null, 'no templates were written');
		const h = await request(board.port, 'HEAD', '/api/version', { key: board.key });
		assert.equal(h.status, 200);
	});

	await t.test('new task: a model name the board cannot pass on is a 400 bad-model, not a silent default', async () => {
		const post = (model) => board.req('POST', '/api/cards', { body: { title: 'm', cwd: codexRepo, model } });
		for (const bad of ['has space', '--x;rm', 'a'.repeat(61), '$(x)']) {
			const r = await post(bad);
			assert.equal(r.status, 400, bad);
			assert.equal(r.body.code, 'bad-model');
		}
		const ok = await post('anthropic/claude-sonnet-4.5:beta[1m]');
		assert.equal(ok.status, 201);
		assert.equal(ok.body.options.model, 'anthropic/claude-sonnet-4.5:beta[1m]');
		assert.equal((await post('')).body.options.model, null);
	});

	await t.test('worktrees (2a): listed per board repository; remove only a safe one, only in a listed repository', async () => {
		const wt = require('../lib/worktrees');
		const safe = await wt.add(claudeRepo, 'api-safe');
		const busy = await wt.add(claudeRepo, 'api-busy');
		t.after(() => fs.rmSync(busy.path, { recursive: true, force: true })); // dirty on purpose: the board never removes it
		fs.writeFileSync(path.join(busy.path, 'x.txt'), 'x');
		let r;
		for (let i = 0; i < 30; i++) {
			r = await board.req('GET', '/api/worktrees');
			if (r.body.repos && r.body.repos.length) break;
			await new Promise((res) => setTimeout(res, 200));
		}
		const mine = r.body.repos.find((x) => fs.realpathSync(x.repo) === claudeRepo);
		assert.ok(mine, 'the card repository is listed');
		assert.equal(mine.worktrees.length, 2);
		assert.equal(r.body.removable, 1);
		const rm = (body) => board.req('POST', '/api/worktrees/remove', { body });
		assert.equal((await rm({})).status, 400);
		assert.equal((await rm({ repo: tmp(), path: safe.path })).status, 404);
		const no = await rm({ repo: mine.repo, path: busy.path });
		assert.equal(no.status, 409);
		assert.equal(no.body.code, 'unsafe');
		assert.equal((await rm({ repo: mine.repo, path: '/etc' })).status, 409, 'a path outside the repository is refused');
		assert.equal((await rm({ repo: mine.repo, path: safe.path })).status, 200);
		assert.ok(!fs.existsSync(safe.path));
	});

	await t.test('events (3): only the events token opens /api/events; an approval request is In Review until the next event', async () => {
		const tokenFile = path.join(board.home, '.claude-board', 'events-token');
		const et = fs.readFileSync(tokenFile, 'utf8').trim();
		assert.notEqual(et, board.token, 'not the board token (S1)');
		const ev = (body, headers = { Authorization: `Bearer ${et}` }) => request(board.port, 'POST', '/api/events', { headers, body });
		const approval = { agent: 'claude', event: 'PermissionRequest', session: SID, tool: 'Bash' };
		assert.equal((await ev(approval, {})).status, 401);
		assert.equal((await ev(approval, { Authorization: `Bearer ${board.token}` })).status, 401, 'the board token is not an events token');
		assert.equal((await board.req('POST', '/api/events', { body: approval })).status, 401, 'the board key is not enough');
		assert.equal((await ev(approval, { Authorization: `Bearer ${et}`, Origin: `http://127.0.0.1:${board.port}` })).status, 403);
		assert.equal((await ev({ ...approval, event: 'Nope' })).status, 400);
		assert.equal((await ev({ ...approval, session: '../x' })).status, 400);
		assert.equal((await ev(approval)).status, 204);
		const card = async () => (await board.req('GET', '/api/board')).body;
		let b = await card();
		let c = b.cards.find((x) => x.sessionId === SID);
		assert.equal(c.column, 'needs');
		assert.equal(c.needs[0].kind, 'approval');
		assert.equal(c.needs[0].text, 'Bash');
		assert.ok(b.inbox.some((i) => i.kind === 'approval' && i.key === c.key));
		assert.equal((await ev({ ...approval, event: 'PostToolUse' })).status, 204);
		b = await card();
		c = b.cards.find((x) => x.sessionId === SID);
		assert.ok(!c.needs.some((n) => n.kind === 'approval'), 'answered: no longer waiting');
	});

	await t.test('events (3): scripts/notify.js forwards a hook to the board and prints nothing', async () => {
		const { execFileSync } = require('child_process');
		const input = JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: SID, tool_name: 'Edit', tool_input: { secret: 'never sent' } });
		const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'notify.js'), 'claude'], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_BOARD_DIR: path.join(board.home, '.claude-board'), CLAUDE_BOARD_PORT: String(board.port) } });
		assert.equal(out, '');
		const c = (await board.req('GET', '/api/board')).body.cards.find((x) => x.sessionId === SID);
		assert.equal(c.needs[0].text, 'Edit');
		await request(board.port, 'POST', '/api/events', { headers: { Authorization: `Bearer ${fs.readFileSync(path.join(board.home, '.claude-board', 'events-token'), 'utf8').trim()}` }, body: { agent: 'claude', event: 'Stop', session: SID } });
	});

	await t.test('stream (3): /api/stream needs the key (?k=) and says "changed" after an event', async () => {
		assert.equal((await request(board.port, 'GET', '/api/stream')).status, 401);
		assert.equal((await request(board.port, 'GET', '/api/stream', { cookie: board.token })).status, 401);
		const http = require('http');
		const got = await new Promise((resolve, reject) => {
			const req = http.get({ host: '127.0.0.1', port: board.port, path: `/api/stream?k=${board.key}`, headers: { Host: `127.0.0.1:${board.port}` } }, (res) => {
				let b = '';
				res.on('data', (d) => {
					b += d;
					if (b.includes('data: changed')) (req.destroy(), resolve(true));
				});
			});
			req.on('error', reject);
			setTimeout(() => request(board.port, 'POST', '/api/events', { headers: { Authorization: `Bearer ${fs.readFileSync(path.join(board.home, '.claude-board', 'events-token'), 'utf8').trim()}` }, body: { agent: 'claude', event: 'Stop', session: SID } }), 200);
			setTimeout(() => (req.destroy(), resolve(false)), 3000);
		});
		assert.ok(got, 'a "changed" message within 3 s');
	});

	await t.test('hooks (3): plan per agent from the board\'s own config folders; bad input 400; apply writes only there', async () => {
		const r = await board.req('GET', '/api/hooks');
		assert.equal(r.status, 200);
		assert.deepEqual(r.body.agents.map((a) => a.agent), ['claude', 'codex']);
		assert.ok(r.body.agents[0].file.startsWith(board.claudeDir));
		assert.equal((await board.req('POST', '/api/hooks', { body: { agent: 'x', action: 'install' } })).status, 400);
		assert.equal((await board.req('POST', '/api/hooks', { body: { agent: 'codex', action: 'wipe' } })).status, 400);
		const a = await board.req('POST', '/api/hooks', { body: { agent: 'codex', action: 'install' } });
		assert.equal(a.body.installed, true);
		assert.ok(fs.existsSync(path.join(board.codexHome, 'hooks.json')));
		assert.equal((await board.req('POST', '/api/hooks', { headers: { Origin: 'http://evil.example' }, body: { agent: 'codex', action: 'remove' } })).status, 403);
	});

	await t.test('inbox: Mark as done hides the item', async () => {
		const before = (await board.req('GET', '/api/board')).body.inbox;
		const item = before.find((i) => i.text === 'pick node:test or vitest');
		assert.ok(item);
		assert.equal((await board.req('POST', `/api/inbox/${encodeURIComponent(item.id)}/dismiss`)).status, 200);
		const after = (await board.req('GET', '/api/board')).body.inbox;
		assert.ok(!after.some((i) => i.id === item.id));
		// The card keeps a "reviewed" time for the ✓ marker.
		assert.ok((await board.req('GET', '/api/board')).body.cards.some((c) => c.reviewedAt));
	});
});

test('a CLAUDE_BOARD_CLAUDE path that does not exist counts as "Claude not found"', { skip }, async (t) => {
	const board = await startBoard({ CLAUDE_BOARD_CLAUDE: '/nonexistent/kanbash-test/claude' });
	t.after(() => board.stop());
	const r = (await board.req('GET', '/api/board')).body;
	assert.equal(r.clis.claude, false);
	assert.equal(r.error, 'claude-not-found');
});

test('codex originOf: known originator/source pairs; unknown stays other', () => {
	const { originOf } = require('../lib/providers/codex');
	assert.equal(originOf('Codex Desktop', 'vscode'), 'desktop');
	assert.equal(originOf('codex_exec', 'exec'), 'exec');
	assert.equal(originOf('codex_cli_rs', 'cli'), 'cli');
	assert.equal(originOf('codex_vscode', 'vscode'), 'ide');
	assert.equal(originOf('something_new', null), 'other');
	assert.equal(originOf(undefined, { nested: true }), 'other');
});
