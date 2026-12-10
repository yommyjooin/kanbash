// Sign-in without the token in a URL or on the wire to an unknown program (review CR-05, ADR 0005).
// - Probe: "is our board on this port?" asks with a random nonce; only a board that holds the token can answer
//   HMAC-SHA256(token, "probe:" + nonce). The token itself never leaves this process.
// - One-time code: the browser opens /?c=<code>. Any process that can read the token file can make a code; the board
//   takes each code once, before its expiry, and answers with the cookie. The opened code lives CODE_TTL_MS; a printed
//   link (`npm run url`, the start line) lives LINK_TTL_MS, because a person copies it.
// - Sign-in key (ADR 0006): the page trades a code (or an old ?t= token) for a key at /api/signin and keeps it in
//   localStorage, which browsers keep apart per origin, port included; a cookie went to every 127.0.0.1 port (CR-55).
//   The key is stateless, so rotating the token ends every key.
'use strict';
const http = require('http');
const crypto = require('crypto');

const CODE_TTL_MS = 60000;
const LINK_TTL_MS = 10 * 60000;
const KEY_TTL_MS = 30 * 24 * 3600 * 1000;
// A clock that steps back a little (time sync) must not reject a key or code just made by the same clock.
const SKEW_MS = 60000;
const KEY_HEADER = 'x-kanbash-key';
const PROBE_HEADER = 'x-kanbash-probe';
const PROOF_HEADER = 'x-kanbash-proof';
const NONCE = /^[a-f0-9]{32}$/;

// The "probe:", "signin:" and "key:" prefixes keep the three apart: no answer or code can pass as another.
const mac = (token, text) => crypto.createHmac('sha256', String(token)).update(text).digest('hex');
// Byte lengths, not string lengths: non-ASCII input of equal string length would make timingSafeEqual throw.
function same(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string') return false;
	const A = Buffer.from(a);
	const B = Buffer.from(b);
	return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/** The board's answer to a probe nonce, or null for a malformed nonce. */
function proof(token, nonce) {
	return typeof nonce === 'string' && NONCE.test(nonce) ? mac(token, `probe:${nonce}`) : null;
}

/**
 * Asks 127.0.0.1:port whether this user's board runs there: { ok, version }. Sends no cookie and no token.
 * ok is true only when the answer proves that the other side holds the same token.
 */
function probe(port, token, timeout = 3000) {
	const nonce = crypto.randomBytes(16).toString('hex');
	return new Promise((resolve) => {
		const req = http.get({ host: '127.0.0.1', port, path: '/favicon.ico', headers: { Host: `127.0.0.1:${port}`, [PROBE_HEADER]: nonce }, timeout }, (res) => {
			res.resume();
			const ok = res.statusCode === 204 && same(res.headers[PROOF_HEADER], proof(token, nonce));
			resolve({ ok, version: ok ? res.headers['x-kanbash-version'] || null : null });
		});
		req.on('error', () => resolve({ ok: false, version: null }));
		req.on('timeout', () => req.destroy());
	});
}

/** A new one-time sign-in code: "<expiry, base 36>.<nonce>.<mac>". ttl: CODE_TTL_MS, or LINK_TTL_MS for a printed link. */
function mintCode(token, now = Date.now(), ttl = CODE_TTL_MS) {
	const exp = (now + Math.min(ttl, LINK_TTL_MS)).toString(36);
	const nonce = crypto.randomBytes(16).toString('hex');
	return `${exp}.${nonce}.${mac(token, `signin:${exp}.${nonce}`)}`;
}

/**
 * Takes a code once. used: a Map nonce -> expiry, kept by the caller (the board). True when the code is genuine,
 * not expired and not used before; the code is then used up.
 */
function takeCode(token, code, used, now = Date.now()) {
	for (const [n, exp] of used) if (exp < now) used.delete(n);
	const m = /^([0-9a-z]{1,12})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(String(code || ''));
	if (!m) return false;
	const exp = parseInt(m[1], 36);
	if (!(exp >= now && exp <= now + LINK_TTL_MS + SKEW_MS) || used.has(m[2])) return false;
	if (!same(m[3], mac(token, `signin:${m[1]}.${m[2]}`))) return false;
	used.set(m[2], exp);
	return true;
}

/** The printed sign-in link: a one-time code that lives LINK_TTL_MS, never the token. */
const signInLink = (port, token, now = Date.now()) => `http://127.0.0.1:${port}/?c=${mintCode(token, now, LINK_TTL_MS)}`;

/** A new sign-in key: "<id>.<expiry, base 36>.<mac>", good for KEY_TTL_MS. */
function mintKey(token, now = Date.now()) {
	const id = crypto.randomBytes(8).toString('hex');
	const exp = (now + KEY_TTL_MS).toString(36);
	return `${id}.${exp}.${mac(token, `key:${id}.${exp}`)}`;
}

/** True when key was made with this token and has not expired. */
function checkKey(token, key, now = Date.now()) {
	const m = /^([a-f0-9]{16})\.([0-9a-z]{1,12})\.([a-f0-9]{64})$/.exec(typeof key === 'string' ? key : '');
	if (!m) return false;
	const exp = parseInt(m[2], 36);
	return exp >= now && exp <= now + KEY_TTL_MS + SKEW_MS && same(m[3], mac(token, `key:${m[1]}.${m[2]}`));
}

/** A key's expiry (ms), for the sign-in answer. */
const keyExpiry = (key) => parseInt(String(key).split('.')[1], 36);

module.exports = { CODE_TTL_MS, LINK_TTL_MS, KEY_TTL_MS, KEY_HEADER, signInLink, PROBE_HEADER, PROOF_HEADER, proof, probe, mintCode, takeCode, mintKey, checkKey, keyExpiry, same };
