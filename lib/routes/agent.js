// Routes for agent processes, never browsers: hook events (Phase 3) and the board's MCP tools (Phase 4).
// Only the agent token opens them (S1, S2), never the board token or a sign-in key.
'use strict';
const crypto = require('crypto');
const events = require('../events');
const mcp = require('../mcp');

module.exports = ({ EVENTS_TOKEN, send, readBody, board, identify, callTool }) => {
	/** True when the request carries the agent token (`events-token`), never the board token (S1, S2). */
	function agentToken(req) {
		const auth = String(req.headers.authorization || '');
		const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
		const want = Buffer.from(EVENTS_TOKEN);
		return given.length === want.length && crypto.timingSafeEqual(given, want);
	}
	return [
		{
			/**
			 * POST /api/events from scripts/notify.js (Phase 3). 401 without the token, 400 for a malformed event,
			 * 204 when recorded.
			 */
			method: 'POST',
			path: '/api/events',
			auth: 'open',
			notAllowed: { error: 'POST only' },
			async handler({ req, res }) {
				if (req.headers.origin) return send(res, 403, { error: 'not from a browser' });
				if (!agentToken(req)) return send(res, 401, { error: 'events token required' });
				const e = events.clean(await readBody(req));
				if (!e) return send(res, 400, { error: 'agent, event and session are required' });
				const changed = events.record(e);
				res.writeHead(204).end();
				// The column may change (waiting for approval, stopped): rebuild now so open boards hear of it at once.
				if (changed) board().catch(() => {});
			},
		},
		{
			/**
			 * POST /mcp: MCP streamable HTTP, JSON answers only (no event stream, no MCP session). A tool call needs the
			 * X-Kanbash-Claim header that scripts/mcp-stdio.js sends; the board checks it against the calling process
			 * (identify, ADR 0003) and refuses it with 403. Tool arguments never name the caller (S3).
			 */
			method: 'POST',
			path: '/mcp',
			auth: 'open',
			notAllowed: mcp.rpcError(null, -32000, 'POST only'),
			async handler({ req, res }) {
				if (req.headers.origin) return send(res, 403, mcp.rpcError(null, -32000, 'not from a browser'));
				if (!agentToken(req)) return send(res, 401, mcp.rpcError(null, -32000, 'agent token required'));
				const msg = await readBody(req);
				if (!msg || Array.isArray(msg)) return send(res, 400, mcp.rpcError(null, -32700, 'one JSON-RPC message per request'));
				const quick = mcp.local(msg);
				if (quick === null) return res.writeHead(202).end();
				if (quick !== undefined) return send(res, 200, quick);
				const who = await identify(req);
				if (who.error) return send(res, 403, { jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: who.error, data: who.code } });
				// A caller that has gone (the shim gave up) must not have messages marked read or sent for it (review R4).
				const gone = () => req.socket.destroyed;
				send(res, 200, await mcp.handle(msg, (name, args) => callTool(who.card, name, args, gone)));
			},
		},
	];
};
