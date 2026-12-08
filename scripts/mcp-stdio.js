#!/usr/bin/env node
// The board's MCP server for agents (plan multi-agent Phase 4): `node mcp-stdio.js <claude|codex> [--dir <data>]`,
// started by the agent over stdio. It answers initialize and tools/list itself and forwards tool calls to the board's
// /mcp with the agent token (never the board token, S1). The session is found here, from this process, never from
// tool arguments (S3): Claude Code gives its MCP servers CLAUDE_CODE_SESSION_ID and CLAUDE_PID; for Codex the
// parent is the Codex process, and the board looks up which thread it writes.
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
		? { agent, session: process.env.CLAUDE_CODE_SESSION_ID || '', pid: Number(process.env.CLAUDE_PID) || null }
		: { agent: agent || 'unknown', pid: process.ppid };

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
				timeout: 15000,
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
					// A refused identity or token comes back as a JSON-RPC error: the model reads it as a tool error.
					if (j && j.result) return resolve(j);
					resolve(failure(msg, (j && j.error && j.error.message) || `Kanbash answered ${res.statusCode}`, (j && j.error && j.error.data) || 'refused'));
				});
			},
		);
		req.on('timeout', () => req.destroy(new Error('timeout')));
		req.on('error', () => resolve(failure(msg, 'Kanbash is not running. Start the board and try again.', 'board-down')));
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
