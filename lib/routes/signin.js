// Sign-in (ADR 0006): trading a one-time code, an old bookmark token or an old cookie for a key; the favicon probe.
'use strict';
const signin = require('../signin');
const APP_VERSION = require('../../package.json').version;

// The cookie from before ADR 0006: only /api/signin reads it, once, to trade it for a key.
function cookieToken(req) {
	const m = /(?:^|;\s*)cb_token=([a-f0-9]+)/.exec(req.headers.cookie || '');
	return m && m[1];
}

module.exports = ({ TOKEN, keyOk, send, sameOrigin, readBody }) => {
	const usedCodes = new Map(); // one-time sign-in codes already taken: nonce -> expiry (lib/signin.js)
	return [
		{
			/**
			 * POST /api/signin: { code } (a one-time code), { token } (an old ?t= bookmark), or a cb_token cookie from
			 * before ADR 0006, once. Answers 200 { key, expires } or 401. A request with the cookie always gets it deleted.
			 */
			method: 'POST',
			path: '/api/signin',
			auth: 'open',
			notAllowed: { error: 'POST only' },
			async handler({ req, res }) {
				if (!sameOrigin(req)) return send(res, 403, { error: 'cross-origin' });
				const b = (await readBody(req)) || {};
				const cookie = cookieToken(req);
				const ok =
					(typeof b.code === 'string' && signin.takeCode(TOKEN, b.code, usedCodes)) ||
					(typeof b.token === 'string' && signin.same(b.token, TOKEN)) ||
					(!!cookie && signin.same(cookie, TOKEN));
				const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
				if (/(?:^|;\s*)cb_token=/.test(req.headers.cookie || '')) headers['Set-Cookie'] = 'cb_token=; Max-Age=0; Path=/';
				const key = ok ? signin.mintKey(TOKEN) : null;
				res.writeHead(ok ? 200 : 401, headers);
				res.end(JSON.stringify(ok ? { key, expires: new Date(signin.keyExpiry(key)).toISOString() } : { error: 'This sign-in link has expired or was used. Run `npm run url` for a new one.', code: 'signin' }));
			},
		},
		{
			// "Is our board on this port?" without a key (CR-05): only a holder of the token can answer the nonce.
			method: 'GET',
			path: '/favicon.ico',
			auth: 'open',
			when: (req, url) => !!req.headers[signin.PROBE_HEADER] && !keyOk(req, url),
			handler({ req, res }) {
				const proof = signin.proof(TOKEN, req.headers[signin.PROBE_HEADER]);
				if (!proof) return send(res, 400, { error: 'bad probe' });
				res.writeHead(204, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store', 'X-Kanbash-Version': APP_VERSION, [signin.PROOF_HEADER]: proof });
				res.end();
			},
		},
		{
			// The desktop app (ADR 0002 rule 5) compares this with its own version and restarts a service it installed.
			method: '*',
			path: '/favicon.ico',
			handler({ res }) {
				res.writeHead(204, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store', 'X-Kanbash-Version': APP_VERSION });
				res.end();
			},
		},
	];
};
