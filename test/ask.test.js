'use strict';
// Phase 2b "Ask the other agent": a read-only review card for the other agent, with the card's diff in its prompt.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { repo, git, iso, tmp, codexRollout, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const CID = 'cccccccc-dddd-4eee-8fff-000000000000';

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

test('Ask the other agent: Codex card → read-only Claude review; Claude card → read-only Codex review', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'one\n' });
	git(dir, 'checkout', '-q', '-b', 'feature');
	fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
	fs.writeFileSync(path.join(dir, 'new.txt'), 'n\n');
	const log = path.join(tmp(), 'bg.jsonl');
	const b = await startBoard({
		FAKE_CLAUDE_BG_LOG: log,
		CLAUDE_BOARD_TMUX: '',
		FAKE_CLAUDE_AGENTS: JSON.stringify([{ sessionId: '33333333-4444-4555-8666-777777777777', cwd: dir, state: 'idle', status: 'idle', name: 'claude work', startedAt: Date.now() - 60000 }]),
	});
	t.after(() => b.stop());
	codexRollout(b.codexHome, CID, [{ timestamp: iso(5000), type: 'session_meta', payload: { id: CID, timestamp: iso(5000), cwd: dir, cli_version: '8.8.8', originator: 'codex_cli_rs', source: 'cli' } }]);
	const cards = (await b.req('GET', '/api/board')).body.cards;
	const claudeCard = cards.find((c) => c.agent === 'claude' && c.kind !== 'board');
	assert.ok(claudeCard, 'the Claude fixture session is on the board');

	assert.equal((await b.req('POST', `/api/cards/codex%3A${CID}/ask`, { body: {} })).status, 400, 'a question is required');
	assert.equal((await b.req('POST', '/api/cards/codex%3Anope/ask', { body: { question: 'x' } })).status, 404);

	// Codex → Claude: plan mode, the diff and the new file in the prompt, a review label.
	const r = await b.req('POST', `/api/cards/codex%3A${CID}/ask`, { body: { question: 'Is the change safe?' } });
	assert.equal(r.status, 201);
	assert.equal(r.body.options.agent, 'claude');
	assert.equal(r.body.options.permissionMode, 'plan');
	assert.deepEqual(r.body.labels, ['review']);
	assert.equal(fs.statSync(r.body.promptFile).mode & 0o777, 0o600);
	const text = fs.readFileSync(r.body.promptFile, 'utf8');
	assert.match(text, /read-only/);
	assert.match(text, /Is the change safe\?/);
	assert.match(text, /Changes against main/);
	assert.match(text, /\+two/);
	assert.match(text, /New files not in git yet: new\.txt/);
	assert.match(text, /result:/);
	await b.req('GET', '/api/board');
	await pane(b, { mode: 'start', key: `card:${r.body.id}` }, /backgrounded/);
	const call = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
	const codexCard = cards.find((c) => c.key === `codex:${CID}`);
	assert.deepEqual(call.args.slice(0, 5), ['--bg', '-n', `Review: ${codexCard.title || codexCard.name}`, '--permission-mode', 'plan']);
	assert.match(call.args[call.args.length - 1], /Is the change safe\?/);
	assert.equal(fs.realpathSync(call.cwd), dir);

	// Claude → Codex: hosted, with Codex's read-only sandbox.
	const r2 = await b.req('POST', `/api/cards/${encodeURIComponent(claudeCard.key)}/ask`, { body: { question: 'Second opinion?' } });
	assert.equal(r2.status, 201);
	assert.equal(r2.body.options.agent, 'codex');
	await b.req('GET', '/api/board');
	const out = await pane(b, { mode: 'start', key: `card:${r2.body.id}` }, /fake-codex start/);
	assert.match(out, /fake-codex start --sandbox read-only in /);
});
