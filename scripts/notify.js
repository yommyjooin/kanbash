#!/usr/bin/env node
// The one hook command for every agent (plan multi-agent Phase 3): `node notify.js <agent>`, with the hook's JSON
// on stdin. Sends only the event name, session id and tool name to the board, with the events token (never the
// board token, S1). Always exits 0 and prints nothing, so a stopped board never blocks or changes the agent.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const agent = process.argv[2] || '';
const dir = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const read = (n) => {
	try {
		return fs.readFileSync(path.join(dir, n), 'utf8').trim();
	} catch {
		return '';
	}
};

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d.length + input.length < 1e6 ? d : ''));
process.stdin.on('end', () => {
	let j = {};
	try {
		j = JSON.parse(input);
	} catch {}
	const token = read('events-token');
	const port = Number(process.env.CLAUDE_BOARD_PORT) || Number(read('port')) || 4777;
	if (!token || !j.hook_event_name) return;
	const body = JSON.stringify({ agent, event: j.hook_event_name, session: j.session_id || j.thread_id || '', tool: j.tool_name || null });
	const req = http.request(
		{ host: '127.0.0.1', port, method: 'POST', path: '/api/events', timeout: 1500, headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
		(res) => res.resume(),
	);
	req.on('timeout', () => req.destroy());
	req.on('error', () => {});
	req.end(body);
});
setTimeout(() => process.exit(0), 3000).unref();
