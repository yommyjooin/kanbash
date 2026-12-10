'use strict';
// Review batch 1b against a board of its own: a bad Host or URL never ends the board (CR-04), bodies over 1 MB and
// bad % escapes answer 4xx (CR-39), a pane whose terminal ended ignores input and resize (CR-03), a closed pane starts
// nothing (CR-16), one start per task (CR-08), the probe and the one-time sign-in code (CR-05), titles (CR-07).
const fs = require('fs');
const net = require('net');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const signin = require('../lib/signin');
const { BODY_MAX } = require('../lib/http');
const { repo, tmp, startBoard, request } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ENV = { KANBASH_TMUX: '', SHELL: '/bin/sh' };

/** Sends raw bytes and returns what came back before the socket closed (or 2 s passed). */
function raw(port, text, { end = true } = {}) {
	return new Promise((resolve) => {
		const s = net.connect(port, '127.0.0.1', () => (end ? s.end(text) : s.write(text)));
		let out = '';
		s.on('data', (d) => (out += d));
		s.on('error', () => {});
		const timer = setTimeout(() => (s.destroy(), resolve(out)), 2000);
		s.on('close', () => (clearTimeout(timer), resolve(out)));
	});
}
const alive = async (b) => {
	assert.equal(b.exitCode(), null, `the board ended:\n${b.log()}`);
	assert.equal((await b.req('GET', '/api/board')).status, 200);
};
/** Opens a pane socket; resolves { ws, out(), closed } once it is open. */
function openPane(b, q) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q, k: b.key })}`, {
			headers: { Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const msgs = [];
		const closed = new Promise((r) => ws.on('close', r));
		ws.on('message', (m) => {
			const j = JSON.parse(m);
			msgs.push(j);
			if (j.type === 'out') out += j.data;
		});
		ws.on('open', () => resolve({ ws, out: () => out, msgs, closed }));
		ws.on('error', reject);
	});
}

test('http: a bad Host or URL, big bodies, aborted bodies and bad % escapes never end the board (CR-04, CR-39)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());

	// A Host that new URL() cannot parse: 421 before anything reads the URL. Reproduced the crash before the fix.
	assert.match(await raw(b.port, 'GET / HTTP/1.1\r\nHost: a b\r\n\r\n'), /^HTTP\/1\.1 421/);
	assert.match(await raw(b.port, 'GET /api/events HTTP/1.1\r\nHost: a b\r\n\r\n'), /^HTTP\/1\.1 421/);
	assert.match(await raw(b.port, 'GET /mcp HTTP/1.1\r\nHost: [::\r\n\r\n'), /^HTTP\/1\.1 421/);
	await alive(b);
	// The same on a WebSocket upgrade: refused, and the board stays up.
	const up = (host) => `GET /pty HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: http://${host}\r\nX-Kanbash-Key: ${b.key}\r\n\r\n`;
	assert.match(await raw(b.port, up('a b')), /^HTTP\/1\.1 403/);
	assert.match(await raw(b.port, up('evil.example:80')), /^HTTP\/1\.1 403/);
	await alive(b);
	// A path the URL parser refuses, with a good Host: 400.
	assert.match(await raw(b.port, `GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\n\r\n`), /^HTTP\/1\.1 400/);

	// A body over 1 MB: 413, and the connection closes. One byte over: an unread byte makes the close a reset that can drop the 413.
	const big = JSON.stringify({ title: 'x'.repeat(BODY_MAX + 1 - JSON.stringify({ title: '', cwd: '/' }).length), cwd: '/' });
	assert.equal(Buffer.byteLength(big), BODY_MAX + 1);
	const r413 = await raw(b.port, `POST /api/cards HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nX-Kanbash-Key: ${b.key}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(big)}\r\n\r\n${big}`);
	assert.match(r413, /^HTTP\/1\.1 413/);
	assert.match(r413, /too-large/);
	// The same on /api/events and /mcp, which used to run outside the error boundary.
	const agentToken = fs.readFileSync(path.join(b.home, '.kanbash', 'events-token'), 'utf8').trim();
	const ev = await raw(b.port, `POST /api/events HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nAuthorization: Bearer ${agentToken}\r\nContent-Length: ${Buffer.byteLength(big)}\r\n\r\n${big}`);
	assert.match(ev, /^HTTP\/1\.1 413/);
	// A body that stops half way: the board answers nothing and stays up.
	await raw(b.port, `POST /api/cards HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nX-Kanbash-Key: ${b.key}\r\nContent-Length: 1000\r\n\r\n{"title":`, { end: false });
	await alive(b);

	// A malformed % escape in a path parameter: 400, not 500.
	const bad = await b.req('GET', '/api/cards/%E0%A4%A/detail');
	assert.equal(bad.status, 400);
	assert.equal(bad.body.code, 'bad-path');
	assert.equal((await b.req('GET', `/api/cards/${encodeURIComponent('card:none')}/detail`)).status, 404);
	await alive(b);
});

test('sign-in: the probe proves the token without it; the one-time code signs in once (CR-05)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	assert.deepEqual(await signin.probe(b.port, b.token), { ok: true, version: require('../package.json').version });
	assert.equal((await signin.probe(b.port, 'f'.repeat(48))).ok, false, 'another token cannot verify the answer');
	assert.equal((await request(b.port, 'GET', '/favicon.ico', { headers: { 'X-Kanbash-Probe': 'nope' } })).status, 400);

	// ADR 0006: the page posts the code to /api/signin and gets a key; no cookie.
	const code = signin.mintCode(b.token);
	const first = await request(b.port, 'POST', '/api/signin', { body: { code } });
	assert.equal(first.status, 200);
	assert.ok(signin.checkKey(b.token, first.body.key));
	assert.equal(first.headers['set-cookie'], undefined);
	const again = await request(b.port, 'POST', '/api/signin', { body: { code } });
	assert.equal(again.status, 401, 'a code works once');
	assert.equal(again.headers['set-cookie'], undefined);
	assert.equal((await request(b.port, 'POST', '/api/signin', { body: { code: signin.mintCode('f'.repeat(48)) } })).status, 401, 'a code made with another token');

	// The board's own --open output never carries the token: the opened URL holds a code (stdout is not checked).
	const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
	assert.match(src, /const boardUrl = \(\) => `http:\/\/\$\{HOST\}:\$\{PORT\}\/\?c=\$\{signin\.mintCode\(TOKEN\)\}`;/);
	// The start line on a terminal prints a code link too (SEC ②).
	assert.match(src, /process\.stdout\.isTTY \? signin\.signInLink\(PORT, TOKEN\)/);
	assert.ok(!b.log().includes(b.token), 'the start line never shows the token');
});

test('npm run url: prints a one-time code link, never the token; the link signs in once (SEC ②)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	const out = require('child_process').execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'url.js')], {
		env: { ...process.env, KANBASH_DIR: path.join(b.home, '.kanbash'), KANBASH_PORT: '' },
		encoding: 'utf8',
	});
	assert.ok(!out.includes(b.token));
	const link = out.split('\n')[0];
	assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${b.port}/\\?c=[0-9a-z]+\\.[a-f0-9]{32}\\.[a-f0-9]{64}$`));
	const code = new URL(link).searchParams.get('c');
	assert.equal((await request(b.port, 'POST', '/api/signin', { body: { code } })).status, 200);
	assert.equal((await request(b.port, 'POST', '/api/signin', { body: { code } })).status, 401, 'single use');
});

test('panes: input and resize after the terminal ended never end the board (CR-03)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	// `claude update` in the stand-in CLI fails at once: the pty ends while the page still sends resizes.
	for (let i = 0; i < 5; i++) {
		const p = await openPane(b, { mode: 'update' });
		const spam = setInterval(() => {
			if (p.ws.readyState !== 1) return;
			p.ws.send(JSON.stringify({ type: 'resize', cols: 80 + (i % 3), rows: 24, claim: true }));
			p.ws.send(JSON.stringify({ type: 'in', data: 'x' }));
		}, 1);
		await p.closed;
		clearInterval(spam);
		assert.ok(p.msgs.some((m) => m.type === 'exit'), 'the pane hears the exit');
	}
	await wait(300);
	await alive(b);
});

test('start: a closed pane starts nothing; one start per task; titles without control characters (CR-16, CR-08, CR-07)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const bgLog = path.join(tmp(), 'bg.jsonl');
	const b = await startBoard({ ...ENV, FAKE_CLAUDE_BG_LOG: bgLog });
	t.after(() => b.stop());
	t.after(() => {
		const parent = path.dirname(dir);
		for (const f of fs.readdirSync(parent)) if (f.startsWith(path.basename(dir) + '--')) fs.rmSync(path.join(parent, f), { recursive: true, force: true });
	});
	const bgLines = () => (fs.existsSync(bgLog) ? fs.readFileSync(bgLog, 'utf8').trim().split('\n').filter(Boolean) : []);
	const task = async (title, body = {}) => {
		const r = await b.req('POST', '/api/cards', { body: { title, cwd: dir, worktree: true, ...body } });
		assert.equal(r.status, 201, JSON.stringify(r.body));
		await b.req('GET', '/api/board');
		return r.body.id;
	};
	const cardOf = (id) => JSON.parse(fs.readFileSync(path.join(b.home, '.kanbash', 'board.json'), 'utf8')).cards.find((c) => c.id === id);

	// CR-07: control characters in a title are refused at the edge.
	for (const title of ['a\x1bb', 'a\nb', 'tab\there', 'c1\x9b'])
		assert.equal((await b.req('POST', '/api/cards', { body: { title, cwd: dir } })).body.code, 'bad-title', JSON.stringify(title));

	// CR-16: the start command (slow, allowed) runs while the pane closes; then nothing starts, the worktree is kept.
	const slow = `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 1200)"`;
	assert.equal((await b.req('PUT', '/api/automations', { body: { enabled: true } })).status, 200);
	assert.equal((await b.req('PUT', '/api/automations', { body: { repo: dir, start: slow } })).status, 200);
	const f = path.join(b.home, '.kanbash', 'board.json');
	const j = JSON.parse(fs.readFileSync(f, 'utf8'));
	j.automations.allowed.push(require('crypto').createHash('sha256').update(slow).digest('hex'));
	fs.writeFileSync(f, JSON.stringify(j));
	const closedId = await task('Closed early');
	const p = await openPane(b, { mode: 'start', key: `card:${closedId}` });
	for (let i = 0; i < 50 && !/start command in/.test(p.out()); i++) await wait(50);
	p.ws.close();
	await wait(2000);
	assert.deepEqual(bgLines(), [], 'no claude --bg for a pane that closed');
	assert.ok(!cardOf(closedId).jobId);
	assert.ok(cardOf(closedId).worktree, 'the worktree is kept for the next start');

	// CR-08: two panes start one Claude task at once; only one starts it, the other hears why.
	const twice = await task('Started twice');
	const [a, c] = await Promise.all([openPane(b, { mode: 'start', key: `card:${twice}` }), openPane(b, { mode: 'start', key: `card:${twice}` })]);
	await Promise.race([Promise.all([a.closed, c.closed]), wait(6000)]);
	a.ws.close();
	c.ws.close();
	assert.equal(bgLines().length, 1, bgLines().join('\n'));
	assert.match(a.out() + c.out(), /starting in another pane/);
	assert.ok(cardOf(twice).jobId);
	// A start after it started: refused, not a second agent.
	const late = await openPane(b, { mode: 'start', key: `card:${twice}` });
	await Promise.race([late.closed, wait(3000)]);
	assert.match(late.out(), /started already/);
	assert.equal(bgLines().length, 1);

	// The same for a hosted (Codex) task: one hosted session, one refusal.
	const hostedId = await task('Hosted twice', { agent: 'codex' });
	const [h1, h2] = await Promise.all([openPane(b, { mode: 'start', key: `card:${hostedId}` }), openPane(b, { mode: 'start', key: `card:${hostedId}` })]);
	for (let i = 0; i < 80 && !/fake-codex start/.test(h1.out() + h2.out()); i++) await wait(50);
	await wait(300);
	h1.ws.close();
	h2.ws.close();
	assert.match(h1.out() + h2.out(), /starting in another pane/);
	assert.equal(((h1.out() + h2.out()).match(/fake-codex start/g) || []).length, 1);
	await alive(b);
});
