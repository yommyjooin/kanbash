'use strict';
// Phase 2b through the board: a Codex task made on the board starts hosted in its own worktree, joins its Codex
// session, survives a board restart, attaches again, and resumes after it ends. Uses the stand-in codex CLI.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');
const { repo, git, startBoard } = require('./helpers');
const hosted = require('../lib/hosted');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hasTmux = hosted.info().via === 'tmux';
const skip = process.platform === 'win32' ? 'the stand-in CLIs are #! scripts' : !hasTmux && 'no tmux ≥ 3.2';
const socketOf = (home) => 'cb-' + crypto.createHash('sha1').update(path.join(home, '.claude-board')).digest('hex').slice(0, 8);

/** Opens a pane socket and collects its output until `until` matches or the socket closes. */
function pane(b, q, until) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q })}`, {
			headers: { Cookie: `cb_token=${b.token}`, Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const done = () => (ws.close(), resolve(out));
		const timer = setTimeout(done, 8000);
		ws.on('message', (raw) => {
			const m = JSON.parse(raw);
			if (m.type === 'out') out += m.data;
			if (until.test(out)) (clearTimeout(timer), done());
		});
		ws.on('close', () => (clearTimeout(timer), resolve(out)));
		ws.on('error', reject);
	});
}
async function cardOf(b, id, ok = () => true) {
	for (let i = 0; i < 40; i++) {
		const c = (await b.req('GET', '/api/board')).body.cards.find((x) => x.hosted && x.hosted.boardCard === id);
		if (c && ok(c)) return c;
		await wait(150);
	}
	return null;
}

test('hosted Codex task: worktree, link, restart, attach, end, resume', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	let b = await startBoard();
	const sock = socketOf(b.home);
	const made = [];
	t.after(async () => {
		await b.stop();
		try {
			execFileSync('tmux', ['-L', sock, 'kill-server'], { stdio: 'ignore' });
		} catch {}
		fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`, sock), { force: true });
		for (const d of made) fs.rmSync(d, { recursive: true, force: true }); // the worktree folder sits beside the temp repo
	});

	const bad = await b.req('POST', '/api/cards', { body: { title: 'x', cwd: dir, agent: 'gemini' } });
	assert.equal(bad.status, 400);
	assert.equal(bad.body.code, 'bad-agent');

	const res = await b.req('POST', '/api/cards', { body: { title: 'Hosted task', cwd: dir, agent: 'codex', model: 'gpt-test', worktree: true, goal: 'Do the thing' } });
	assert.equal(res.status, 201);
	const id = res.body.id;
	assert.deepEqual([res.body.options.agent, res.body.options.worktree, res.body.options.model], ['codex', true, 'gpt-test']);

	const out = await pane(b, { mode: 'start', key: `card:${id}` }, /fake-codex start/);
	assert.match(out, /worktree .*--hosted-task on agent\/hosted-task-[0-9a-f]{6}/);
	assert.match(out, /fake-codex start --model gpt-test in .*--hosted-task/);
	assert.match(out, /fake-codex config mcp_servers\.kanbash\.command mcp_servers\.kanbash\.args/, 'Phase 4 tools through -c, not config.toml');

	const c = await cardOf(b, id, (x) => x.kind === 'hosted');
	assert.ok(c, 'the board card joins its Codex session');
	assert.equal(c.kind, 'hosted');
	assert.equal(c.name, 'Hosted task');
	assert.equal(c.hosted.alive, true);
	assert.equal(c.hosted.via, 'tmux');
	made.push(c.cwd);
	assert.match(c.cwd, /--hosted-task$/);
	assert.match(git(c.cwd, 'branch', '--show-current'), /^agent\/hosted-task-/);
	const all = (await b.req('GET', '/api/board')).body.cards;
	assert.equal(all.filter((x) => x.key === `card:${id}`).length, 0, 'one card, not two');

	// A board restart keeps the session: it runs on the board's own tmux socket.
	await b.stop();
	b = await startBoard({}, { home: b.home });
	const again = await cardOf(b, id, (x) => x.kind === 'hosted');
	assert.equal(again.hosted.alive, true);
	assert.equal(again.sessionId, c.sessionId);
	// The old backlog key still opens it; attach shows the running screen.
	assert.match(await pane(b, { mode: 'hosted', key: `card:${id}` }, /fake-codex start/), /fake-codex start/);

	// It ends; the card says so, and Resume continues the same Codex session in a new hosted terminal.
	execFileSync('tmux', ['-L', sock, 'kill-session', '-t', '=' + c.hosted.name]);
	const ended = await cardOf(b, id, (x) => !x.hosted.alive);
	assert.equal(ended.column, 'done');
	assert.match(await pane(b, { mode: 'hosted', key: ended.key }, /ended/), /has ended/);
	assert.match(await pane(b, { mode: 'resume', key: ended.key }, /fake-codex resume/), new RegExp(`fake-codex resume ${c.sessionId}`));
	const back = await cardOf(b, id, (x) => x.hosted.alive);
	assert.equal(back.key, c.key, 'still the same card after the resume');
});

test('hosted Codex task without tmux: the board holds it and says it ends with the board', { skip: process.platform === 'win32' && 'the stand-in CLIs are #! scripts' }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => b.stop());
	const id = (await b.req('POST', '/api/cards', { body: { title: 'Held task', cwd: dir, agent: 'codex' } })).body.id;
	const out = await pane(b, { mode: 'start', key: `card:${id}` }, /fake-codex start/);
	assert.match(out, /ends when the board stops/);
	assert.doesNotMatch(out, /worktree/, 'no worktree unless asked');
	const c = await cardOf(b, id, (x) => x.kind === 'hosted');
	assert.equal(c.hosted.via, 'board');
	assert.equal(c.hosted.alive, true);
	assert.equal((await b.req('GET', '/api/board')).body.hostedVia, 'board');
	assert.equal(fs.realpathSync(c.cwd), dir);
});
