// HTTP helpers for the dispatcher in server.js and the route modules in lib/routes/ (CR-40).
'use strict';

const BODY_MAX = 1e6;
const httpError = (status, code, msg) => Object.assign(new Error(msg), { status, code });

function send(res, code, body, type = 'application/json') {
	res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
	res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
/** No Origin header, or this board's own: a page on another site cannot send it. */
function sameOrigin(req) {
	const origin = req.headers.origin;
	return !origin || origin === `http://${req.headers.host}`;
}
/** The answer for a path no route takes, and for a method a route does not take. */
const notFound = (res) => send(res, 404, { error: 'not found' });

/**
 * The request body as JSON: {} when empty, null when it is not JSON. Rejects with 413 over BODY_MAX bytes, and when
 * the client aborts (CR-39): the error boundary answers, so no caller waits for a body that never ends.
 */
function readBody(req) {
	return new Promise((resolve, reject) => {
		const parts = [];
		let size = 0;
		let over = false;
		req.on('data', (d) => {
			if (over) return;
			size += d.length;
			if (size <= BODY_MAX) return parts.push(d);
			over = true;
			req.pause();
			reject(httpError(413, 'too-large', `request body over ${BODY_MAX} bytes`));
		});
		req.on('end', () => {
			if (over) return;
			const b = Buffer.concat(parts).toString('utf8');
			try {
				resolve(b ? JSON.parse(b) : {});
			} catch {
				resolve(null);
			}
		});
		req.on('error', reject);
		req.on('close', () => !req.complete && reject(httpError(400, 'aborted', 'the request was aborted')));
	});
}
/** A path parameter, decoded; a malformed % escape is the client's error (400), not the board's (CR-39). */
function decode(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		throw httpError(400, 'bad-path', 'malformed % escape in the path');
	}
}

module.exports = { BODY_MAX, httpError, send, notFound, sameOrigin, readBody, decode };
