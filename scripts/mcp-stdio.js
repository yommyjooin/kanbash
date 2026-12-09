#!/usr/bin/env node
// The board's MCP server for agents (plan multi-agent Phase 4): `node mcp-stdio.js <claude|codex> [--dir <data>]`,
// started by the agent over stdio. It answers initialize and tools/list itself and forwards tool calls to the board's
// /mcp with the agent token (never the board token, S1). Identity never comes from tool arguments (S3). The board
// finds this process from the connection and checks its parent chain (ADR 0003): for Claude, the nearest Claude Code
// process above this one (its ~/.claude/sessions/<pid>.json names the session; the CLAUDE_CODE_SESSION_ID sent here is
// a hint, stale after /clear or /resume); for Codex, the nearest Codex process above this one and the thread-writer
// lock it holds.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const readline = require('readline');
const mcp = require('../lib/mcp');

const args = process.argv.slice(2);
const agent = args[0] === 'claude' || args[0] === 'codex' ? args[0] : null;
const dirAt = args.indexOf('--dir');
const dir = dirAt >= 0 ? args[dirAt + 1] : process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const read = (n) => {
	try {
		return fs.readFileSync(path.join(dir, n), 'utf8').trim();
	} catch {
		return '';
	}
};
const claim =
	agent === 'claude'
		? { agent, session: process.env.CLAUDE_CODE_SESSION_ID || '' } // a hint only: read once, so stale after /clear (CR-33)
		: { agent: agent || 'unknown' }; // Codex: the board finds the session from the calling process itself

const failure = (msg, error, code) => mcp.rpcResult(msg.id, mcp.toolResult({ error, code }, true));

function forward(msg) {
	const token = read('events-token');
	const port = Number(process.env.CLAUDE_BOARD_PORT) || Number(read('port')) || 4777;
	if (!agent) return Promise.resolve(failure(msg, 'The Kanbash MCP command needs the agent name: mcp-stdio.js claude|codex', 'setup'));
	if (!token) return Promise.resolve(failure(msg, `Kanbash has not run on this machine yet (no agent token in ${dir}).`, 'board-down'));
	const body = JSON.stringify(msg);
	return new Promise((resolve) => {
		const req = http.request(
			{
				host: '127.0.0.1',
				port,
				method: 'POST',
				path: '/mcp',
				// Longer than the board's slowest path (a rebuild waits up to 20 s for `claude agents`); tests shorten it.
				timeout: Number(process.env.CLAUDE_BOARD_MCP_TIMEOUT_MS) || 30000,
				headers: {
					Host: `127.0.0.1:${port}`,
					Authorization: `Bearer ${token}`,
					'X-Kanbash-Claim': JSON.stringify(claim),
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
					'Content-Length': Buffer.byteLength(body),
				},
			},
			(res) => {
				let b = '';
				res.setEncoding('utf8');
				res.on('data', (d) => (b += d));
				res.on('end', () => {
					let j = null;
					try {
						j = JSON.parse(b);
					} catch {}
					// A refused token or identity (401, 403) becomes a tool error, so the model reads why. Any other
					// JSON-RPC answer, an error included, goes through as the board sent it (review R13).
					if (j && j.jsonrpc === '2.0' && res.statusCode !== 401 && res.statusCode !== 403) return resolve(j);
					resolve(failure(msg, (j && j.error && j.error.message) || `Kanbash answered ${res.statusCode}`, (j && j.error && j.error.data) || 'refused'));
				});
			},
		);
		let slow = false;
		req.on('timeout', () => ((slow = true), req.destroy(new Error('timeout'))));
		// A board that took the request but did not answer in time runs: it is busy, not down (CR-38).
		req.on('error', () =>
			resolve(slow ? failure(msg, 'Kanbash did not answer in time. It may be busy; try again in a moment.', 'board-slow') : failure(msg, 'Kanbash is not running. Start the board and try again.', 'board-down')),
		);
		req.end(body);
	});
}

const out = (m) => m && process.stdout.write(JSON.stringify(m) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
	if (!line.trim()) return;
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return out(mcp.rpcError(null, -32700, 'Parse error'));
	}
	const quick = mcp.local(msg);
	if (quick !== undefined) return out(quick);
	forward(msg).then(out);
});
