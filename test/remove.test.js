'use strict';
// One Remove for every agent: Codex sessions are archived (rollout kept in archived_sessions), hosted Codex tasks
// stop and lose a safe worktree (branch kept), an unsafe worktree refuses first, a backlog card goes, and an
// interactive Claude session is not removable from the board.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { repo, git, iso, codexRollout, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'lsof and the #! stand-in CLIs';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OID = 'dddddddd-eeee-4fff-8000-111111111111';
const BUSY = 'eeeeeeee-ffff-4000-8111-222222222222';

function startPane(b, key) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?mode=start&key=${encodeURIComponent(key)}&cols=100&rows=30`, {
			headers: { Cookie: `cb_token=${b.token}`, Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const timer = setTimeout(() => ws.close(), 6000);
		ws.on('message', (raw) => {
			out += JSON.parse(raw).data || '';
			if (/fake-codex start/.test(out)) ws.close();
		});
		ws.on('close', () => (clearTimeout(timer), resolve(out)));
		ws.on('error', reject);
	});
}
async function hostedCard(b, id) {
	for (let i = 0; i < 40; i++) {
		const c = (await b.req('GET', '/api/board')).body.cards.find((x) => x.kind === 'hosted' && x.hosted.boardCard === id);
		if (c) return c;
		await wait(150);
	}
	throw new Error('hosted card not linked');
}
const rm = (b, key, body = {}) => b.req('POST', `/api/cards/${encodeURIComponent(key)}/remove`, { body });

test('Remove works the same for every agent', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({
		CLAUDE_BOARD_TMUX: '',
		FAKE_CLAUDE_AGENTS: JSON.stringify([{ sessionId: '44444444-5555-4666-8777-888888888888', cwd: dir, state: 'idle', status: 'idle', name: 'interactive', kind: 'interactive', startedAt: Date.now() - 60000 }]),
	});
	const made = [];
	t.after(async () => {
		await b.stop();
		for (const d of made) fs.rmSync(d, { recursive: true, force: true });
	});
	const meta = (id) => [{ timestamp: iso(9000), type: 'session_meta', payload: { id, timestamp: iso(9000), cwd: dir, cli_version: '8.8.8', originator: 'codex_cli_rs', source: 'cli' } }];
	codexRollout(b.codexHome, OID, meta(OID));
	codexRollout(b.codexHome, BUSY, meta(BUSY));
	const cards = (await b.req('GET', '/api/board')).body.cards;

	// No writer-lock folder (a Codex without locks): the board cannot tell, so Remove asks first (review R15).
	const r0 = await rm(b, `codex:${OID}`);
	assert.equal(r0.status, 409);
	assert.equal(r0.body.code, 'writer-unknown');

	// Codex, observed, confirmed: archived; the conversation file is kept.
	const r1 = await rm(b, `codex:${OID}`, { writerUnknown: true });
	assert.equal(r1.status, 200, JSON.stringify(r1.body));
	assert.match(r1.body.output, /Archived session/);
	assert.equal(fs.readdirSync(path.join(b.codexHome, 'archived_sessions')).filter((f) => f.includes(OID)).length, 1);
	assert.ok(!(await b.req('GET', '/api/board')).body.cards.some((c) => c.key === `codex:${OID}`), 'off the board');

	// Codex written by another process now: refused, nothing changes.
	const locks = path.join(b.codexHome, 'thread-writer-locks');
	fs.mkdirSync(locks, { recursive: true });
	fs.writeFileSync(path.join(locks, `${BUSY}.lock`), '');
	const holder = spawn('/bin/sh', ['-c', `exec 3<"${path.join(locks, `${BUSY}.lock`)}"; exec sleep 20`], { stdio: 'ignore' });
	t.after(() => holder.kill());
	await wait(300);
	const r2 = await rm(b, `codex:${BUSY}`);
	assert.equal(r2.status, 409);
	assert.equal(r2.body.code, 'writer');

	// Interactive Claude: not removable from the board.
	const inter = cards.find((c) => c.agent === 'claude' && c.kind !== 'board');
	assert.equal((await rm(b, inter.key)).status, 400);

	// Backlog card: removed.
	const bl = (await b.req('POST', '/api/cards', { body: { title: 'Later', cwd: dir } })).body;
	await b.req('GET', '/api/board');
	assert.equal((await rm(b, `card:${bl.id}`)).status, 200);
	assert.ok(!(await b.req('GET', '/api/board')).body.cards.some((c) => c.key === `card:${bl.id}`));

	// Hosted Codex task with a dirty worktree: refused first (nothing stopped), then "keep the worktree".
	const h1 = (await b.req('POST', '/api/cards', { body: { title: 'Dirty one', cwd: dir, agent: 'codex', worktree: true } })).body;
	await b.req('GET', '/api/board');
	await startPane(b, `card:${h1.id}`);
	const c1 = await hostedCard(b, h1.id);
	made.push(c1.cwd);
	fs.writeFileSync(path.join(c1.cwd, 'wip.txt'), 'x');
	const r3 = await rm(b, c1.key);
	assert.equal(r3.status, 409);
	assert.deepEqual(r3.body.offer, { keep: true });
	assert.equal((await hostedCard(b, h1.id)).hosted.alive, true, 'a refusal stops nothing');
	const r4 = await rm(b, c1.key, { force: 'keep' });
	assert.equal(r4.status, 200, JSON.stringify(r4.body));
	assert.match(r4.body.output, /Stopped the hosted terminal[\s\S]*Archived session[\s\S]*Kept worktree/);
	assert.ok(fs.existsSync(c1.cwd), 'worktree kept');
	assert.ok(!(await b.req('GET', '/api/board')).body.cards.some((c) => c.key === c1.key || c.key === `card:${h1.id}`));

	// Hosted Codex task with a clean worktree: stopped, archived, worktree deleted, branch kept.
	const h2 = (await b.req('POST', '/api/cards', { body: { title: 'Clean one', cwd: dir, agent: 'codex', worktree: true } })).body;
	await b.req('GET', '/api/board');
	await startPane(b, `card:${h2.id}`);
	const c2 = await hostedCard(b, h2.id);
	made.push(c2.cwd);
	const branch = git(c2.cwd, 'branch', '--show-current');
	const r5 = await rm(b, c2.key);
	assert.equal(r5.status, 200, JSON.stringify(r5.body));
	assert.match(r5.body.output, /Deleted worktree/);
	assert.ok(!fs.existsSync(c2.cwd), 'worktree deleted');
	assert.match(git(dir, 'branch', '--list', branch), new RegExp(branch.replace('/', '\\/')), 'branch kept');
	await b.req('GET', '/api/board');
	assert.equal((await rm(b, c2.key)).status, 404, 'the card is gone');
});
