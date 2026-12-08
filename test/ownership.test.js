'use strict';
// Phase 2b ownership: the board asks who writes a Codex thread (Codex's thread-writer lock) before it resumes one,
// and the pty route refuses a second writer unless the user confirmed (force=1). "Cannot tell" asks the same way.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { repo, iso, codexRollout, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'lsof and the #! stand-in CLIs';
const ID = '01a254d4-84f0-7c53-9cfc-f16f2fe0d304';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function pane(b, q) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q })}`, {
			headers: { Cookie: `cb_token=${b.token}`, Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const timer = setTimeout(() => ws.close(), 4000);
		ws.on('message', (raw) => {
			const m = JSON.parse(raw);
			if (m.type === 'out') out += m.data;
			if (/fake-codex resume/.test(out)) ws.close();
		});
		ws.on('close', () => (clearTimeout(timer), resolve(out)));
		ws.on('error', reject);
	});
}

test('Codex writer lock: holder named, stale lock ignored, resume needs a confirm', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard();
	t.after(() => b.stop());
	codexRollout(b.codexHome, ID, [{ timestamp: iso(5000), type: 'session_meta', payload: { id: ID, timestamp: iso(5000), cwd: dir, cli_version: '8.8.8', originator: 'codex_cli_rs', source: 'cli' } }]);
	const key = encodeURIComponent(`codex:${ID}`);
	await b.req('GET', '/api/board');
	// No lock folder (a Codex that keeps no writer locks): the board cannot tell, and asks like for a holder (review R15).
	assert.deepEqual((await b.req('GET', `/api/cards/${key}/writer`)).body, { writer: { pid: null, unknown: true } }, 'no lock folder');
	assert.match(await pane(b, { mode: 'resume', key: `codex:${ID}` }), /cannot tell whether another Codex process writes this session/);

	const locks = path.join(b.codexHome, 'thread-writer-locks');
	fs.mkdirSync(locks);
	assert.deepEqual((await b.req('GET', `/api/cards/${key}/writer`)).body, { writer: null }, 'no lock file');
	const file = path.join(locks, `${ID}.lock`);
	fs.writeFileSync(file, '');
	assert.deepEqual((await b.req('GET', `/api/cards/${key}/writer`)).body, { writer: null }, 'a lock nobody holds is stale');

	const holder = spawn('/bin/sh', ['-c', `exec 3<"${file}"; exec sleep 20`], { stdio: 'ignore' });
	t.after(() => holder.kill());
	await wait(300);
	const w = (await b.req('GET', `/api/cards/${key}/writer`)).body.writer;
	assert.equal(w.pid, holder.pid);
	assert.equal(w.command, 'sleep');

	assert.match(await pane(b, { mode: 'resume', key: `codex:${ID}` }), /Another Codex process \(sleep, pid \d+\) writes this session now/);
	assert.match(await pane(b, { mode: 'resume', key: `codex:${ID}`, force: '1' }), new RegExp(`fake-codex resume ${ID}`));
	assert.equal((await b.req('GET', '/api/cards/codex%3Anope/writer')).status, 404);
});
