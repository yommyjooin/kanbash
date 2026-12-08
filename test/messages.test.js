'use strict';
// Phase 4: messages between agents through the board's MCP tools. Security (S1–S3, S6), the message flow, the stdio
// shim end to end, and Settings → Agents → Connect messages. Uses the stand-in CLIs; no real agent runs.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const { ROOT, repo, iso, codexRollout, startBoard, request } = require('./helpers');
const { PEER_NOTE } = require('../lib/messages');

const skip = process.platform === 'win32' && 'lsof and /bin/sh';
const A = '11111111-aaaa-4aaa-8aaa-111111111111';
const B = '22222222-bbbb-4bbb-8bbb-222222222222';
const C = '01a254d4-84f0-7c53-9cfc-f16f2fe0dc0c';
const SHIM = path.join(ROOT, 'scripts', 'mcp-stdio.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t) {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({
		FAKE_CLAUDE_AGENTS: JSON.stringify([
			{ sessionId: A, cwd: dir, state: 'idle', status: 'idle', name: 'alpha', startedAt: Date.now() - 60000, pid: process.pid },
			{ sessionId: B, cwd: dir, state: 'idle', status: 'idle', name: 'beta', startedAt: Date.now() - 60000 },
		]),
	});
	t.after(() => b.stop());
	const data = path.join(b.home, '.claude-board');
	codexRollout(b.codexHome, C, [{ timestamp: iso(5000), type: 'session_meta', payload: { id: C, timestamp: iso(5000), cwd: dir, cli_version: '8.8.8', originator: 'codex_cli_rs', source: 'cli' } }]);
	// A process that holds the thread's writer lock stands in for the Codex process (spike D-3).
	const locks = path.join(b.codexHome, 'thread-writer-locks');
	fs.mkdirSync(locks);
	const lock = path.join(locks, `${C}.lock`);
	fs.writeFileSync(lock, '');
	const holder = spawn('/bin/sh', ['-c', `exec 3<"${lock}"; exec sleep 30`], { stdio: 'ignore' });
	t.after(() => holder.kill());
	await wait(300);
	await b.req('GET', '/api/board');
	const agentToken = fs.readFileSync(path.join(data, 'events-token'), 'utf8').trim();
	const rpc = (body, claim, headers = {}) =>
		request(b.port, 'POST', '/mcp', { headers: { Authorization: `Bearer ${agentToken}`, ...(claim ? { 'X-Kanbash-Claim': JSON.stringify(claim) } : {}), ...headers }, body });
	let n = 0;
	/** A tool call: the parsed result object, with isError when the tool refused. */
	const call = async (claim, name, args = {}) => {
		const r = await rpc({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }, claim);
		if (r.status !== 200) return { status: r.status, error: r.body.error };
		return { ...r.body.result.structuredContent, isError: r.body.result.isError };
	};
	const as = {
		a: { agent: 'claude', session: A, pid: process.pid },
		b: { agent: 'claude', session: B },
		c: { agent: 'codex', pid: holder.pid },
	};
	return { b, dir, data, rpc, call, as, holder, agentToken };
}

test('/mcp security: agent token only, no browser, identity from the claim (S1–S3)', { skip }, async (t) => {
	const { b, rpc, call, as, agentToken } = await setup(t);
	const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
	assert.equal((await request(b.port, 'POST', '/mcp', { body: init })).status, 401, 'no token');
	assert.equal((await b.req('POST', '/mcp', { body: init })).status, 401, 'the board cookie does not open /mcp');
	assert.equal((await rpc(init, null, { Origin: `http://127.0.0.1:${b.port}` })).status, 403, 'browsers are refused');
	assert.equal((await request(b.port, 'GET', '/mcp', { headers: { Authorization: `Bearer ${agentToken}` } })).status, 405);
	assert.equal((await request(b.port, 'GET', '/api/board', { headers: { Authorization: `Bearer ${agentToken}` } })).status, 401, 'S2: the agent token opens no user route');

	const r = await rpc(init);
	assert.equal(r.status, 200);
	assert.equal(r.body.result.serverInfo.name, 'kanbash');
	assert.equal(r.body.result.protocolVersion, '2025-06-18');
	assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
	const tools = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools;
	assert.deepEqual(tools.map((x) => x.name).sort(), ['ask_user', 'list_sessions', 'propose_task', 'read_messages', 'report_status', 'send_message']);
	for (const x of tools) for (const k of Object.keys(x.inputSchema.properties)) assert.ok(!/session|from|sender|agent/.test(k), `S3: ${x.name} takes no identity (${k})`);

	assert.equal((await call(null, 'list_sessions')).status, 403, 'a tool call needs a claim');
	assert.equal((await call({ agent: 'claude', session: '99999999-9999-4999-8999-999999999999' }, 'list_sessions')).status, 403, 'not on the board');
	assert.equal((await call({ agent: 'claude', session: A, pid: as.c.pid }, 'list_sessions')).status, 403, 'the session id belongs to another process');
	assert.equal((await call({ agent: 'codex', pid: process.pid }, 'list_sessions')).status, 403, 'a process that writes no thread');
	const list = await call(as.c, 'list_sessions');
	assert.ok(!list.isError, JSON.stringify(list));
	assert.ok(list.sessions.find((s) => s.session === `codex:${C}` && s.you), 'Codex identity from the writer lock');
	assert.ok(list.sessions.find((s) => s.session === A && s.name === 'alpha'));
});

test('messages: first contact waits for the user, envelope, block, rate limit, ask_user, status, proposals (S6, rule 5)', { skip }, async (t) => {
	const { b, dir, call, as } = await setup(t);
	const board = async () => (await b.req('GET', '/api/board')).body;

	// First contact: held until the user allows the pair.
	const s1 = await call(as.a, 'send_message', { to: B, text: 'hello beta' });
	assert.equal(s1.status, 'held');
	assert.deepEqual((await call(as.b, 'read_messages')).messages, [], 'a held message is not delivered');
	let item = (await board()).inbox.find((i) => i.kind === 'contact');
	assert.equal(item.key, A);
	assert.match(item.text, /→ beta: hello beta/);
	assert.equal(item.msg, s1.id);
	assert.equal((await b.req('POST', `/api/messages/${s1.id}/allow`)).status, 200);
	const got = (await call(as.b, 'read_messages')).messages;
	assert.equal(got.length, 1);
	assert.deepEqual({ ...got[0], id: undefined, at: undefined }, { id: undefined, at: undefined, kind: 'message', from: 'alpha', from_session: A, agent: 'claude', text: 'hello beta', note: PEER_NOTE });
	assert.deepEqual((await call(as.b, 'read_messages')).messages, [], 'each message is read once');
	assert.match((await call(as.a, 'read_messages')).messages[0].text, /allowed messages between you and beta/);
	const s2 = await call(as.b, 'send_message', { to: A, text: 'hi alpha' });
	assert.equal(s2.status, 'delivered', 'an allowed pair needs no second click, either way');
	assert.equal((await board()).cards.find((c) => c.key === A).unread, 1, 'the card shows unread messages');
	assert.equal(s2.unread, 0);

	// Block: Mark as done on a first message blocks the pair.
	const s3 = await call(as.b, 'send_message', { to: `codex:${C}`, text: 'hello codex' });
	assert.equal(s3.status, 'held');
	assert.equal((await b.req('POST', `/api/inbox/${encodeURIComponent('msg:' + s3.id)}/dismiss`)).status, 200);
	const blocked = await call(as.b, 'send_message', { to: `codex:${C}`, text: 'again' });
	assert.equal(blocked.isError, true);
	assert.equal(blocked.code, 'blocked');
	assert.deepEqual((await call(as.c, 'read_messages')).messages, [], 'nothing reaches a blocked receiver');
	assert.ok((await board()).agentMessages.some((m) => m.id === s3.id && m.state === 'blocked'), 'the Messages panel shows it blocked');

	// S6 rate limit: 10 a minute per sender (s1 counts).
	for (let i = 0; i < 9; i++) assert.equal((await call(as.a, 'send_message', { to: B, text: `n${i}` })).status, 'delivered');
	const over = await call(as.a, 'send_message', { to: B, text: 'too many' });
	assert.equal(over.code, 'rate');
	assert.equal((await call(as.a, 'send_message', { to: 'nobody', text: 'x' })).code, 'not-found');
	assert.equal((await call(as.a, 'send_message', { to: A, text: 'me' })).code, 'bad-input');

	// ask_user: an In Review item; the answer goes to the asker only.
	const q = await call(as.c, 'ask_user', { question: 'Which port?' });
	item = (await board()).inbox.find((i) => i.kind === 'ask');
	assert.equal(item.key, `codex:${C}`);
	assert.equal(item.text, 'Which port?');
	assert.equal((await b.req('POST', `/api/messages/${q.id}/answer`, { body: { text: '4777' } })).status, 200);
	assert.equal((await b.req('POST', `/api/messages/${q.id}/answer`, { body: { text: 'again' } })).status, 409);
	assert.ok(!(await board()).inbox.some((i) => i.kind === 'ask'));
	assert.ok(!(await call(as.b, 'read_messages')).messages.some((m) => m.kind === 'answer'), 'not to another session');
	const ans = (await call(as.c, 'read_messages')).messages.find((m) => m.kind === 'answer');
	assert.deepEqual([ans.from, ans.question, ans.text], ['user', 'Which port?', '4777']);

	// report_status: a note on the card; the column does not move.
	const before = (await board()).cards.find((c) => c.key === A).column;
	assert.equal((await call(as.a, 'report_status', { state: 'blocked', note: 'waiting for CI' })).ok, true);
	const ca = (await board()).cards.find((c) => c.key === A);
	assert.deepEqual([ca.agentNote.state, ca.agentNote.note, ca.column], ['blocked', 'waiting for CI', before]);
	assert.equal((await call(as.a, 'report_status', { state: 'sleeping' })).code, 'bad-input');

	// propose_task: a backlog card marked with its proposer; it does not start.
	const pr = await call(as.b, 'propose_task', { title: 'Add a port check', spec: 'Check the port file.' });
	assert.equal(pr.status, 'proposed');
	const card = (await board()).cards.find((c) => c.key === pr.id);
	assert.deepEqual([card.column, card.proposedBy.name, card.labels, card.cwd], ['backlog', 'beta', ['proposed'], dir]);
	assert.equal((await call(as.b, 'propose_task', { title: 'x', repo: '/no/such/folder' })).code, 'bad-input');
});

/** Runs the shim with lines on stdin; resolves with the JSON lines it printed once `want` answers came back. */
function shim(args, env, lines, want) {
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, [SHIM, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
		const out = [];
		let buf = '';
		const timer = setTimeout(() => (p.kill(), reject(new Error('shim timeout: ' + JSON.stringify(out)))), 8000);
		p.stdout.on('data', (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf('\n')) >= 0) {
				out.push(JSON.parse(buf.slice(0, i)));
				buf = buf.slice(i + 1);
			}
			if (out.length >= want) (clearTimeout(timer), p.kill(), resolve(out));
		});
		for (const l of lines) p.stdin.write(JSON.stringify(l) + '\n');
	});
}

test('stdio shim: answers MCP itself, forwards tool calls with the derived identity', { skip }, async (t) => {
	const { b, data, holder } = await setup(t);
	const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
	const lines = [init, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }];

	// Claude: the session from CLAUDE_CODE_SESSION_ID / CLAUDE_PID.
	let out = await shim(['claude', '--dir', data], { CLAUDE_CODE_SESSION_ID: A, CLAUDE_PID: String(process.pid) }, lines, 3);
	assert.deepEqual(out.map((m) => m.id), [1, 2, 3], 'no answer to a notification');
	assert.equal(out[0].result.protocolVersion, '2025-03-26');
	assert.equal(out[1].result.tools.length, 6);
	assert.ok(out[2].result.structuredContent.sessions.find((s) => s.session === A && s.you));

	// Codex: the parent process holds the thread's writer lock (here a shell that holds it and runs the shim).
	const lock = path.join(b.codexHome, 'thread-writer-locks', `${C}.lock`);
	const p = spawn('/bin/sh', ['-c', `exec 3<"${lock}"; "${process.execPath}" "${SHIM}" codex --dir "${data}"`], { stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: process.env.PATH, HOME: process.env.HOME } });
	t.after(() => p.kill());
	const res = await new Promise((resolve) => {
		let buf = '';
		p.stdout.on('data', (d) => ((buf += d), buf.includes('\n') && resolve(JSON.parse(buf.split('\n')[0]))));
		p.stdin.write(JSON.stringify(lines[3]) + '\n');
	});
	assert.ok(res.result.structuredContent.sessions.find((s) => s.session === `codex:${C}` && s.you), JSON.stringify(res));
	holder.kill();

	// The model reads a refused identity as a tool error, not a broken server.
	out = await shim(['claude', '--dir', data], { CLAUDE_CODE_SESSION_ID: '99999999-9999-4999-8999-999999999999' }, [lines[3]], 1);
	assert.equal(out[0].result.isError, true);
	assert.equal(out[0].result.structuredContent.code, 'not-on-board');

	// No board: initialize and tools/list still answer, so the agent keeps the server; a call says the board is down.
	const empty = path.join(b.home, 'no-board');
	fs.mkdirSync(empty);
	fs.writeFileSync(path.join(empty, 'events-token'), 'x'.repeat(48));
	fs.writeFileSync(path.join(empty, 'port'), '1\n');
	out = await shim(['codex', '--dir', empty], {}, lines, 3);
	assert.equal(out[0].result.serverInfo.name, 'kanbash');
	assert.equal(out[2].result.structuredContent.code, 'board-down');
});

test('Connect messages: the agent CLI writes its own config on the click; no token in the command (D1, S4)', { skip }, async (t) => {
	const { b, data } = await setup(t);
	const token = fs.readFileSync(path.join(data, 'token'), 'utf8').trim();
	const agentToken = fs.readFileSync(path.join(data, 'events-token'), 'utf8').trim();
	const get = async () => Object.fromEntries((await b.req('GET', '/api/mcpconfig')).body.agents.map((a) => [a.agent, a]));
	let s = await get();
	assert.deepEqual([s.claude.state, s.codex.state], ['off', 'off']);
	for (const a of ['claude', 'codex']) {
		assert.ok(!s[a].shell.includes(token) && !s[a].shell.includes(agentToken), 'S4');
		// The test board's data folder is the default one under its HOME, so no --dir (the shim test covers --dir).
		assert.match(s[a].shell, new RegExp(`mcp add .*kanbash -- .*mcp-stdio\\.js ${a}$`));
	}
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'claude', action: 'install' } })).body.state, 'on');
	const cj = JSON.parse(fs.readFileSync(path.join(b.claudeDir, '.claude.json'), 'utf8'));
	assert.deepEqual(cj.mcpServers.kanbash.args, [SHIM, 'claude']);
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'codex', action: 'install' } })).body.state, 'on');
	assert.match(fs.readFileSync(path.join(b.codexHome, 'config.toml'), 'utf8'), /\[mcp_servers\.kanbash\]/);
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'codex', action: 'install' } })).body.state, 'on', 'install again replaces it');
	s = await get();
	assert.deepEqual([s.claude.state, s.codex.state], ['on', 'on']);
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'claude', action: 'remove' } })).body.state, 'off');
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'codex', action: 'remove' } })).body.state, 'off');
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'gemini', action: 'install' } })).status, 400);
});
