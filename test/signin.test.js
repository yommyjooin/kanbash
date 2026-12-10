'use strict';
// ADR 0006: the sign-in key in localStorage, sent in a header. The cookie opens nothing but a one-time trade at
// /api/signin, which deletes it. Keys are stateless: a bad, expired or old-token key gets 401.
const fs = require('fs');
const path = require('path');
const http = require('http');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const signin = require('../lib/signin');
const { startBoard, request } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const ENV = { KANBASH_TMUX: '', SHELL: '/bin/sh' };
const DELETE = 'cb_token=; Max-Age=0; Path=/';

/** Opens /pty: resolves 'open' or the refused status code. */
function pty(b, { k, headers = {} } = {}) {
	const q = new URLSearchParams({ mode: 'update', cols: 80, rows: 24, ...(k ? { k } : {}) });
	return new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${q}`, { headers: { Origin: `http://127.0.0.1:${b.port}`, ...headers } });
		ws.on('open', () => (ws.close(), resolve('open')));
		ws.on('unexpected-response', (req, res) => (req.destroy(), resolve(res.statusCode)));
		ws.on('error', () => resolve('error'));
	});
}
/** GET /api/stream: the status, and whether the event stream began. */
function stream(port, p, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
			const type = res.headers['content-type'];
			res.once('data', () => (req.destroy(), resolve({ status: res.statusCode, type })));
		});
		req.on('error', reject);
	});
}

test('sign-in key: the API needs a good key in the header; the cookie opens nothing (ADR 0006)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	const board = (opts) => request(b.port, 'GET', '/api/board', opts);

	assert.equal((await board({ key: b.key })).status, 200);
	const no = await board();
	assert.equal(no.status, 401);
	assert.equal(no.body.code, 'signin');
	assert.equal((await board({ key: 'garbage' })).status, 401, 'a bad key');
	assert.equal((await board({ key: b.key.slice(0, -1) + (b.key.endsWith('0') ? '1' : '0') })).status, 401, 'a forged mac');
	assert.equal((await board({ key: signin.mintKey(b.token, Date.now() - signin.KEY_TTL_MS - 1000) })).status, 401, 'an expired key');
	assert.equal((await board({ key: signin.mintKey('f'.repeat(48)) })).status, 401, 'a key made with another (an old) token');
	assert.equal((await request(b.port, 'GET', `/api/board?k=${b.key}`)).status, 401, 'the query key is only for EventSource and WebSocket');
	assert.equal((await board({ cookie: b.token })).status, 401, 'the old cookie alone');
	assert.equal((await request(b.port, 'GET', '/favicon.ico', { cookie: b.token })).status, 401);
	assert.equal((await request(b.port, 'PUT', '/api/settings', { cookie: b.token, body: { editor: 'x' } })).status, 401);
	assert.equal((await request(b.port, 'PUT', '/api/settings', { key: b.key, headers: { Origin: 'http://127.0.0.1:1' }, body: {} })).status, 403, 'the Origin check stays');

	// EventSource: the key as ?k=.
	assert.deepEqual(await stream(b.port, `/api/stream?k=${b.key}`), { status: 200, type: 'text/event-stream' });
	assert.equal((await stream(b.port, '/api/stream')).status, 401);
	assert.equal((await stream(b.port, '/api/stream', { Cookie: `cb_token=${b.token}` })).status, 401);
	assert.equal((await stream(b.port, `/api/stream?k=${signin.mintKey('f'.repeat(48))}`)).status, 401);

	// WebSocket: the key as ?k=; without it, with a bad one or with the cookie only, refused.
	assert.equal(await pty(b, { k: b.key }), 'open');
	assert.equal(await pty(b), 403);
	assert.equal(await pty(b, { k: 'garbage' }), 403);
	assert.equal(await pty(b, { headers: { Cookie: `cb_token=${b.token}` } }), 403);
	assert.equal(await pty(b, { k: b.key, headers: { Origin: 'http://127.0.0.1:1' } }), 403, 'the Origin check stays');

	assert.ok(!b.log().includes(b.key), 'the board never logs a key');
});

test('/api/signin: a code once, an old ?t= token, or the old cookie once, which it deletes (ADR 0006)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	const post = (body, opts = {}) => request(b.port, 'POST', '/api/signin', { body, ...opts });
	const good = (r) => assert.ok(r.status === 200 && signin.checkKey(b.token, r.body.key) && Date.parse(r.body.expires) > Date.now() + 29 * 86400000, JSON.stringify(r.body));

	assert.equal((await request(b.port, 'GET', '/api/signin')).status, 405);
	assert.equal((await post({ code: signin.mintCode(b.token) }, { headers: { Origin: 'http://127.0.0.1:1' } })).status, 403);
	assert.equal((await post({})).status, 401);

	const code = signin.mintCode(b.token);
	const r = await post({ code });
	good(r);
	assert.equal(r.headers['set-cookie'], undefined);
	assert.equal((await request(b.port, 'GET', '/api/board', { key: r.body.key })).status, 200, 'the minted key works');
	assert.equal((await post({ code })).status, 401, 'a code works once');

	good(await post({ token: b.token }));
	assert.equal((await post({ token: 'f'.repeat(48) })).status, 401);
	assert.equal((await post({ token: 'short' })).status, 401);

	// Migration: the old cookie is traded once for a key and deleted in the same answer.
	const m = await post({}, { cookie: b.token });
	good(m);
	assert.deepEqual(m.headers['set-cookie'], [DELETE]);
	const bad = await post({}, { cookie: 'deadbeef' });
	assert.equal(bad.status, 401);
	assert.deepEqual(bad.headers['set-cookie'], [DELETE], 'a stale cookie is deleted too');
});

test('no answer sets a cb_token cookie, but the deleting one from /api/signin (ADR 0006)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	const paths = ['/', `/?t=${b.token}`, `/?c=${signin.mintCode(b.token)}`, '/?view=terminals', '/app.js', '/i18n.js', '/office.js', '/style.css', '/manifest.webmanifest', '/icons/icon-192.png', '/favicon.ico', '/api/board', '/api/settings', '/nope'];
	for (const p of paths) {
		for (const opts of [{}, { key: b.key }, { cookie: b.token }]) {
			const r = await request(b.port, 'GET', p, opts);
			assert.equal(r.headers['set-cookie'], undefined, `${p} ${JSON.stringify(Object.keys(opts))}`);
		}
	}
	// The page is the same for everyone: no token, key or data in it.
	const page = await request(b.port, 'GET', `/?t=${b.token}`);
	assert.equal(page.status, 200);
	assert.equal(page.body, fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'));
	for (const p of ['/', '/app.js']) assert.ok(!String((await request(b.port, 'GET', p)).body).includes(b.token), p);
	const signedIn = await request(b.port, 'POST', '/api/signin', { body: { code: signin.mintCode(b.token) } });
	assert.equal(signedIn.headers['set-cookie'], undefined);
});

test('rotating the token ends every key (ADR 0006)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	const oldKey = b.key;
	assert.equal((await b.req('GET', '/api/board')).status, 200);
	await b.stop();
	fs.rmSync(path.join(b.home, '.kanbash', 'token'));
	const c = await startBoard(ENV, { home: b.home });
	t.after(() => c.stop());
	assert.notEqual(c.token, b.token);
	assert.equal((await request(c.port, 'GET', '/api/board', { key: oldKey })).status, 401);
	assert.equal((await c.req('GET', '/api/board')).status, 200);
});

test('signin: keys are made with the token, expire after 30 days and never hold the token (ADR 0006)', () => {
	const token = 'a'.repeat(48);
	const now = Date.now();
	const key = signin.mintKey(token, now);
	assert.match(key, /^[a-f0-9]{16}\.[0-9a-z]+\.[a-f0-9]{64}$/);
	assert.ok(!key.includes(token));
	assert.equal(signin.keyExpiry(key), now + signin.KEY_TTL_MS);
	assert.equal(signin.checkKey(token, key, now + signin.KEY_TTL_MS - 1), true);
	assert.equal(signin.checkKey(token, key, now + signin.KEY_TTL_MS + 1), false);
	assert.equal(signin.checkKey('b'.repeat(48), key, now), false);
	assert.equal(signin.checkKey(token, null, now), false);
	assert.notEqual(signin.mintKey(token, now), key, 'each key has its own id');
	// A sign-in code or a probe answer is never a key: the HMAC prefixes differ.
	const [id, exp] = key.split('.');
	assert.equal(signin.checkKey(token, `${id}.${exp}.${signin.proof(token, id + id)}`, now), false);
	// A key that claims to live longer than 30 days is refused, even with a good mac.
	const far = (now + 2 * signin.KEY_TTL_MS).toString(36);
	const crypto = require('crypto');
	const mac = crypto.createHmac('sha256', token).update(`key:${id}.${far}`).digest('hex');
	assert.equal(signin.checkKey(token, `${id}.${far}.${mac}`, now), false);
});

test('signin.same: non-ASCII input of equal string length is a mismatch, not a throw (review F2)', () => {
	const ascii = 'a'.repeat(48);
	assert.equal(signin.same('é'.repeat(48), ascii), false);
	assert.equal(signin.same(ascii, 'é'.repeat(48)), false);
	assert.equal(signin.same(undefined, ascii), false);
	assert.equal(signin.same(ascii, ascii), true);
});

test('/api/signin: a non-ASCII token of the right length is 401, not 500 (review F2)', { skip }, async (t) => {
	const b = await startBoard(ENV);
	t.after(() => b.stop());
	const r = await request(b.port, 'POST', '/api/signin', { body: { token: 'é'.repeat(b.token.length) } });
	assert.equal(r.status, 401, JSON.stringify(r.body));
});

test('signin.probe: a hostile proof header never crashes the prober (review F2)', async (t) => {
	const hostile = http.createServer((req, res) => res.writeHead(204, { 'x-kanbash-proof': Buffer.from('é'.repeat(64), 'latin1').toString('latin1') }).end());
	await new Promise((r) => hostile.listen(0, '127.0.0.1', r));
	t.after(() => hostile.close());
	const r = await signin.probe(hostile.address().port, 'a'.repeat(48));
	assert.equal(r.ok, false);
});

test('service install text holds a one-time link, never the token (review F1)', () => {
	const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'kanbash-svc-'));
	const token = 'f'.repeat(48);
	fs.writeFileSync(path.join(dir, 'token'), token);
	const code = `process.env.KANBASH_DIR = ${JSON.stringify(dir)}; process.stdout.write(require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'service'))}).boardUrl())`;
	const out = require('child_process').execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' });
	assert.doesNotMatch(out, new RegExp(token));
	assert.match(out, /\/\?c=/);
});

test('signin: a clock that steps back a little still takes a key or code just made (time sync)', () => {
	const token = 'b'.repeat(48);
	const t0 = Date.now();
	assert.ok(signin.checkKey(token, signin.mintKey(token, t0), t0 - 5));
	assert.ok(signin.checkKey(token, signin.mintKey(token, t0), t0 - 50000));
	assert.equal(signin.checkKey(token, signin.mintKey(token, t0 + 5 * 60000), t0), false, 'a key from the far future is still refused');
	assert.ok(signin.takeCode(token, signin.mintCode(token, t0, signin.LINK_TTL_MS), new Map(), t0 - 5));
});
