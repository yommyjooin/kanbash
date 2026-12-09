'use strict';
// Phase 4: messages between agents through the board's MCP tools. Security (S1–S3, S6), the message flow, the stdio
// shim end to end, Settings → Agents → Connect messages, and the review fixes (R1–R13). Uses the stand-in CLIs and a
// stand-in Codex process; no real agent runs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { ROOT, repo, iso, tmp, codexRollout, startBoard, request } = require('./helpers');
const messages = require('../lib/messages');

const skip = process.platform === 'win32' && 'lsof, ps and the #! stand-in CLIs';
const A = '11111111-aaaa-4aaa-8aaa-111111111111';
const B = '22222222-bbbb-4bbb-8bbb-222222222222';
const C = '01a254d4-84f0-7c53-9cfc-f16f2fe0dc0c';
const D = '01a254d4-84f0-7c53-9cfc-f16f2fe0dd0d';
const E = '33333333-cccc-4ccc-8ccc-333333333333';
const SHIM = path.join(ROOT, 'scripts', 'mcp-stdio.js');
const HOLDER = path.join(__dirname, 'fixtures', 'agent-holder.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A stand-in agent process (ADR 0003) that runs the shim as its child. send(msg) writes one JSON-RPC line and resolves
 * with the answer. codexClient: a symlink named codex to node, holding the given writer locks. claudeClient: a node
 * process with Claude Code's sessions/<pid>.json for the given session, and CLAUDE_CODE_SESSION_ID for the shim.
 */
const codexClient = (t, data, locks) => agentClient(t, data, 'codex', locks);
function claudeClient(t, b, data, session, fileSession = session, extra = {}) {
	const c = agentClient(t, data, 'claude', [], { CLAUDE_CODE_SESSION_ID: session });
	fs.mkdirSync(path.join(b.claudeDir, 'sessions'), { recursive: true });
	fs.writeFileSync(path.join(b.claudeDir, 'sessions', `${c.pid}.json`), JSON.stringify({ pid: c.pid, sessionId: fileSession, ...extra }));
	return c;
}
/** A process's start time as Claude Code writes procStart: `ps -o lstart=` in UTC. */
const procStart = (pid) => require('child_process').execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, encoding: 'utf8' }).trim();
function agentClient(t, data, agent, locks, env = {}) {
	let bin = process.execPath;
	if (agent === 'codex') {
		bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kanbash-codex-')), 'codex');
		fs.symlinkSync(process.execPath, bin);
	}
	const p = spawn(bin, [HOLDER, locks.length ? locks.join(',') : '-', SHIM, agent, '--dir', data], { stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
	t.after(() => (p.kill(), agent === 'codex' && fs.rmSync(path.dirname(bin), { recursive: true, force: true })));
	const waiting = new Map();
	let buf = '';
	let n = 1000;
	p.stdout.on('data', (d) => {
		buf += d;
		let i;
		while ((i = buf.indexOf('\n')) >= 0) {
			const m = JSON.parse(buf.slice(0, i));
			buf = buf.slice(i + 1);
			if (waiting.has(m.id)) (waiting.get(m.id)(m), waiting.delete(m.id));
		}
	});
	const send = (msg) => new Promise((resolve) => (waiting.set(msg.id, resolve), p.stdin.write(JSON.stringify(msg) + '\n')));
	return { pid: p.pid, send, call: (name, args = {}) => send({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) };
}

async function setup(t, env = {}, opts = {}) {
	const dir = repo({ 'a.txt': 'a\n' });
	const cDir = opts.codexInOtherRepo ? repo({ 'c.txt': 'c\n' }) : dir;
	const log = path.join(tmp(), 'bg.jsonl');
	const b = await startBoard({
		FAKE_CLAUDE_BG_LOG: log,
		CLAUDE_BOARD_TMUX: '',
		...env,
		FAKE_CLAUDE_AGENTS: JSON.stringify([
			{ sessionId: A, cwd: dir, state: 'idle', status: 'idle', name: 'alpha', startedAt: Date.now() - 60000, pid: process.pid },
			{ sessionId: B, cwd: dir, state: 'working', status: 'busy', name: 'beta', startedAt: Date.now() - 60000 },
			{ sessionId: E, cwd: dir, state: 'done', name: 'gamma', startedAt: Date.now() - 60000 },
		]),
	});
	t.after(() => b.stop());
	const data = path.join(b.home, '.claude-board');
	codexRollout(b.codexHome, C, [{ timestamp: iso(5000), type: 'session_meta', payload: { id: C, timestamp: iso(5000), cwd: cDir, cli_version: '8.8.8', originator: 'codex_cli_rs', source: 'cli' } }]);
	const locks = path.join(b.codexHome, 'thread-writer-locks');
	fs.mkdirSync(locks);
	const lock = (id) => (fs.writeFileSync(path.join(locks, `${id}.lock`), ''), path.join(locks, `${id}.lock`));
	await b.req('GET', '/api/board');
	// This test process stands in for A's Claude Code process: Claude Code's own sessions/<pid>.json names A.
	const ownFile = path.join(b.claudeDir, 'sessions', `${process.pid}.json`);
	fs.mkdirSync(path.dirname(ownFile), { recursive: true });
	fs.writeFileSync(ownFile, JSON.stringify({ pid: process.pid, sessionId: A }));
	const agentToken = fs.readFileSync(path.join(data, 'events-token'), 'utf8').trim();
	const rpc = (body, claim, headers = {}) =>
		request(b.port, 'POST', '/mcp', { headers: { Authorization: `Bearer ${agentToken}`, ...(claim ? { 'X-Kanbash-Claim': JSON.stringify(claim) } : {}), ...headers }, body });
	let n = 0;
	const cx = codexClient(t, data, [lock(C)]);
	/**
	 * A tool call: the parsed result object, with isError when the tool refused. A claim object calls /mcp from this
	 * process (a refused identity gives { status, error }); a codexClient calls through its shim.
	 */
	const call = async (who, name, args = {}) => {
		if (who && who.call) {
			const m = await who.call(name, args);
			return m.result ? { ...m.result.structuredContent, isError: m.result.isError } : { error: m.error };
		}
		const r = await rpc({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }, who);
		if (r.status !== 200) return { status: r.status, error: r.body.error };
		return { ...r.body.result.structuredContent, isError: r.body.result.isError };
	};
	const as = {
		a: { agent: 'claude', session: A },
		b: claudeClient(t, b, data, B),
		c: cx,
	};
	return { b, dir, data, log, rpc, call, as, lock, ownFile, agentToken };
}

test('/mcp security: agent token only, no browser, identity from the calling process (S1–S3, R7)', { skip }, async (t) => {
	const { b, data, rpc, call, as, lock, ownFile, agentToken } = await setup(t);
	const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
	assert.equal((await request(b.port, 'POST', '/mcp', { body: init })).status, 401, 'no token');
	assert.equal((await b.req('POST', '/mcp', { body: init })).status, 401, 'the board key does not open /mcp');
	assert.equal((await rpc(init, null, { Origin: `http://127.0.0.1:${b.port}` })).status, 403, 'browsers are refused');
	assert.equal((await request(b.port, 'GET', '/mcp', { headers: { Authorization: `Bearer ${agentToken}` } })).status, 405);
	assert.equal((await request(b.port, 'GET', '/api/board', { headers: { Authorization: `Bearer ${agentToken}` } })).status, 401, 'S2: the agent token opens no user route');

	const r = await rpc(init);
	assert.equal(r.status, 200);
	assert.equal(r.body.result.serverInfo.name, 'kanbash');
	assert.equal(r.body.result.protocolVersion, '2025-06-18');
	assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
	assert.equal((await rpc({ jsonrpc: '2.0', id: 7, result: {} })).status, 202, 'R13: a JSON-RPC response gets no answer');
	const tools = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools;
	assert.deepEqual(tools.map((x) => x.name).sort(), ['ask_user', 'list_sessions', 'propose_task', 'read_messages', 'report_status', 'send_message']);
	for (const x of tools) for (const k of Object.keys(x.inputSchema.properties)) assert.ok(!/session|from|sender|agent/.test(k), `S3: ${x.name} takes no identity (${k})`);

	assert.equal((await call(null, 'list_sessions')).status, 403, 'a tool call needs a claim');
	// Review R7: the claim is checked against the calling process and its parents, found from the connection.
	const refused = async (claim) => {
		const r = await call(claim, 'list_sessions');
		if (r.status === 403) return r.error.data;
		if (r.isError) return r.code;
		return 'as ' + r.sessions.find((x) => x.you).session;
	};
	// Claude (C16, 2026-12-09): the nearest process above the caller with Claude Code's sessions/<pid>.json names it.
	// The claim is a hint only (CR-33): a missing or stale session id (after /clear or /resume) does not decide.
	assert.equal(await refused({ agent: 'claude' }), 'as ' + A, 'no session id in the claim: the process names A');
	assert.equal(await refused({ agent: 'claude', session: B }), 'as ' + A, 'a claim for B under the process of A is A');
	assert.equal(await refused(claudeClient(t, b, data, A)), 'bad-claim', 'the card knows another pid for A');
	assert.equal(await refused(claudeClient(t, b, data, B, null)), 'as ' + A, 'a file without a session id counts as none; the walk goes on to A');
	assert.equal(await refused(claudeClient(t, b, data, '99999999-9999-4999-8999-999999999999')), 'not-on-board');
	assert.equal(await refused(as.b), 'as ' + B, 'the nearest file wins: B under the process of A is B');
	// CR-36: a file whose procStart is not its pid's start time was left by a dead process; the walk goes on.
	assert.equal(await refused(claudeClient(t, b, data, B, B, { procStart: 'Mon Jan  1 00:00:00 2001' })), 'as ' + A, 'a reused pid');
	const own = claudeClient(t, b, data, B);
	fs.writeFileSync(path.join(b.claudeDir, 'sessions', `${own.pid}.json`), JSON.stringify({ pid: own.pid, sessionId: B, procStart: procStart(own.pid) }));
	assert.equal(await refused(own), 'as ' + B, 'a matching procStart');
	fs.renameSync(ownFile, ownFile + '.off');
	assert.equal(await refused({ agent: 'claude', session: A }), 'not-claude', 'no Claude Code process above the caller');
	fs.renameSync(ownFile + '.off', ownFile);
	assert.equal(await refused({ agent: 'codex' }), 'not-codex', 'a Codex claim needs a codex process above the caller');
	assert.equal(await refused(codexClient(t, data, [])), 'codex-none', 'a codex process that writes no thread');
	assert.equal(await refused(codexClient(t, data, [lock(C), lock(D)])), 'codex-many', 'a codex process that writes two threads');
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
	assert.deepEqual({ ...got[0], id: undefined, at: undefined }, { id: undefined, at: undefined, kind: 'message', from: 'alpha', from_session: A, agent: 'claude', text: 'hello beta', note: messages.PEER_NOTE });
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
	// CR-12: targets that can never read are refused, so nothing waits for ever.
	assert.equal((await call(as.a, 'send_message', { to: A, text: 'me' })).code, 'same-session');
	const ended = await call(as.a, 'send_message', { to: E, text: 'are you there?' });
	assert.equal(ended.code, 'cannot-read');
	assert.match(ended.error, /ended/);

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
	const { b, data, as, ownFile } = await setup(t);
	const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
	const lines = [init, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }];

	// Claude: CLAUDE_CODE_SESSION_ID, checked against the parent's sessions file (this test process stands in for A).
	let out = await shim(['claude', '--dir', data], { CLAUDE_CODE_SESSION_ID: A }, lines, 3);
	assert.deepEqual(out.map((m) => m.id), [1, 2, 3], 'no answer to a notification');
	assert.equal(out[0].result.protocolVersion, '2025-03-26');
	assert.equal(out[1].result.tools.length, 6);
	assert.ok(out[2].result.structuredContent.sessions.find((s) => s.session === A && s.you));

	// R13: a JSON-RPC response from the client gets no answer; a JSON-RPC error from the board passes through as is.
	const unknownTool = { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } };
	out = await shim(['claude', '--dir', data], { CLAUDE_CODE_SESSION_ID: A }, [{ jsonrpc: '2.0', id: 4, result: {} }, unknownTool], 1);
	assert.equal(out[0].id, 5);
	assert.equal(out[0].error.code, -32602);

	// Codex: the nearest codex process above the shim holds the thread's writer lock.
	const res = await as.c.call('list_sessions');
	assert.ok(res.result.structuredContent.sessions.find((s) => s.session === `codex:${C}` && s.you), JSON.stringify(res));

	// CR-33: after /clear the shim's session id is stale; the process above it still names the session (A here).
	out = await shim(['claude', '--dir', data], { CLAUDE_CODE_SESSION_ID: '99999999-9999-4999-8999-999999999999' }, [lines[3]], 1);
	assert.ok(out[0].result.structuredContent.sessions.find((s) => s.session === A && s.you), JSON.stringify(out[0]));
	// The model reads a refused identity as a tool error, not a broken server.
	fs.renameSync(ownFile, ownFile + '.off');
	out = await shim(['claude', '--dir', data], { CLAUDE_CODE_SESSION_ID: A }, [lines[3]], 1);
	fs.renameSync(ownFile + '.off', ownFile);
	assert.equal(out[0].result.isError, true);
	assert.equal(out[0].result.structuredContent.code, 'not-claude');

	// No board: initialize and tools/list still answer, so the agent keeps the server; a call says the board is down.
	const empty = path.join(b.home, 'no-board');
	fs.mkdirSync(empty);
	fs.writeFileSync(path.join(empty, 'events-token'), 'x'.repeat(48));
	fs.writeFileSync(path.join(empty, 'port'), '1\n');
	out = await shim(['codex', '--dir', empty], {}, lines, 3);
	assert.equal(out[0].result.serverInfo.name, 'kanbash');
	assert.equal(out[2].result.structuredContent.code, 'board-down');

	// CR-38: a board that takes the call but does not answer in time is slow, not down.
	const stalled = require('net').createServer(() => {});
	await new Promise((r) => stalled.listen(0, '127.0.0.1', r));
	t.after(() => stalled.close());
	fs.writeFileSync(path.join(empty, 'port'), `${stalled.address().port}\n`);
	out = await shim(['codex', '--dir', empty], { CLAUDE_BOARD_MCP_TIMEOUT_MS: '300' }, [lines[3]], 1);
	assert.equal(out[0].result.structuredContent.code, 'board-slow');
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
	// R9: Claude refuses an existing name, so install removes first; a failed add puts the old entry back.
	const other = { type: 'stdio', command: '/usr/bin/true', args: ['old'], env: { K: 'v' } };
	fs.writeFileSync(path.join(b.claudeDir, '.claude.json'), JSON.stringify({ mcpServers: { kanbash: other } }));
	assert.equal((await get()).claude.state, 'other');
	fs.writeFileSync(path.join(b.claudeDir, '.fail-mcp-add'), '');
	const failed = await b.req('POST', '/api/mcpconfig', { body: { agent: 'claude', action: 'install' } });
	assert.equal(failed.status, 502);
	assert.match(failed.body.error, /The previous kanbash entry was put back/);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(b.claudeDir, '.claude.json'), 'utf8')).mcpServers.kanbash, other);
	fs.rmSync(path.join(b.claudeDir, '.fail-mcp-add'));
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'claude', action: 'install' } })).body.state, 'on', 'install replaces another entry');
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'claude', action: 'remove' } })).body.state, 'off');
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'codex', action: 'remove' } })).body.state, 'off');
	assert.equal((await b.req('POST', '/api/mcpconfig', { body: { agent: 'gemini', action: 'install' } })).status, 400);
});

function pane(b, q, until) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${b.port}/pty?${new URLSearchParams({ cols: 100, rows: 30, ...q, k: b.key })}`, {
			headers: { Origin: `http://127.0.0.1:${b.port}` },
		});
		let out = '';
		const timer = setTimeout(() => ws.close(), 6000);
		ws.on('message', (raw) => {
			const m = JSON.parse(raw);
			if (m.type === 'out') out += m.data;
			if (until.test(out)) ws.close();
		});
		ws.on('close', () => (clearTimeout(timer), resolve(out)));
		ws.on('error', reject);
	});
}

test('review fixes: closing a question tells the asker, Mark reviewed leaves questions open, previews, proposed starts (R1, R2, R6, R11, UX1)', { skip }, async (t) => {
	const { b, log, call, as } = await setup(t);
	const board = async () => (await b.req('GET', '/api/board')).body;
	const texts = async (who) => (await call(who, 'read_messages')).messages.map((m) => m.text).join('\n');

	// R6: Mark as done on a question closes it unanswered, and the asker hears that.
	const q1 = await call(as.a, 'ask_user', { question: 'Deploy now?' });
	assert.equal((await b.req('POST', `/api/inbox/${encodeURIComponent('msg:' + q1.id)}/dismiss`)).status, 200);
	assert.match(await texts(as.a), /closed your question without an answer: "Deploy now\?"/);

	// UX1: Mark reviewed on the card marks results only. A question and a held first message stay open (no silent close).
	const q2 = await call(as.a, 'ask_user', { question: 'Which branch?' });
	const held = await call(as.a, 'send_message', { to: B, text: 'first' });
	assert.equal(held.status, 'held');
	assert.equal((await board()).cards.find((c) => c.key === A).needs.length, 2, 'the user sees both items first');
	assert.deepEqual((await b.req('POST', `/api/cards/${A}/done`)).body, { ok: true, done: 0 });
	const left = (await board()).inbox;
	assert.ok(left.some((i) => i.msg === q2.id) && left.some((i) => i.msg === held.id), 'both items stay in In Review');
	// Closing them is the In Review panel's explicit action; the agent hears both.
	for (const id of [q2.id, held.id]) assert.equal((await b.req('POST', `/api/inbox/${encodeURIComponent('msg:' + id)}/dismiss`)).status, 200);
	const heard = await texts(as.a);
	assert.match(heard, /Which branch\?/);
	assert.match(heard, /blocked messages between you and beta/);

	// R11: the Messages panel gets a preview, not the whole text.
	const long = await call(as.b, 'send_message', { to: `codex:${C}`, text: 'x'.repeat(4000) });
	const row = (await board()).agentMessages.find((m) => m.id === long.id);
	assert.equal(row.text.length, 301);
	assert.ok(row.text.endsWith('…'));

	// R2: a proposed card starts only with the board's confirm (proposed=1), and its prompt says who wrote it.
	const pr = await call(as.b, 'propose_task', { title: 'Add a port check', spec: 'Check the port file.' });
	assert.match(await pane(b, { mode: 'start', key: pr.id }, /proposed this task/), /An agent session \(beta\) proposed this task/);
	assert.ok(!fs.existsSync(log), 'nothing started');
	await pane(b, { mode: 'start', key: pr.id, proposed: '1' }, /backgrounded/);
	const started = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
	const prompt = started.args[started.args.length - 1];
	assert.match(prompt, /^> Proposed by another agent session \(beta\), not written by the user\./);
	assert.match(prompt, /Check the port file\./);
});

test('messages store: trimming keeps open items; rekey moves a card\'s messages and note; a corrupt file is kept (R5, R8, R12)', () => {
	const dir = tmp();
	const at = iso(5000);
	const finished = Array.from({ length: messages.KEEP + 100 }, (_, i) => ({ id: `f${i}`, kind: 'message', from: 'x', to: 'y', text: 't', at, state: 'read' }));
	const open = [
		{ id: 'h0', kind: 'message', from: 'p', fromName: 'p', to: 'q', toName: 'q', text: 'held', at, state: 'held' },
		{ id: 'a0', kind: 'ask', from: 'p', fromName: 'p', to: 'user', toName: 'user', text: 'open?', at, state: 'open' },
		{ id: 'd0', kind: 'message', from: 'q', fromName: 'q', to: 'p', toName: 'p', text: 'unread', at, state: 'delivered' },
	];
	fs.writeFileSync(path.join(dir, 'messages.json'), JSON.stringify({ messages: [...open, ...finished] }));
	messages.init(dir);
	messages.setNote('p', 'working', 'n'); // any change saves, and a save trims
	const saved = JSON.parse(fs.readFileSync(path.join(dir, 'messages.json'), 'utf8')).messages;
	assert.equal(saved.filter((m) => m.state === 'read').length, messages.KEEP);
	assert.ok(!saved.some((m) => m.id === 'f99') && saved.some((m) => m.id === 'f100'), 'the oldest finished ones go');
	assert.deepEqual(saved.filter((m) => !m.id.startsWith('f')).map((m) => m.id), ['h0', 'a0', 'd0'], 'open items stay, however old');

	// R8: a Claude job id becomes its session id.
	messages.send({ key: 'job1', name: 'j', agent: 'claude' }, { key: 'q', name: 'q', agent: 'claude' }, 'hi');
	messages.setNote('job1', 'blocked', 'x');
	assert.equal(messages.rekey('nobody', 'z'), false);
	assert.equal(messages.rekey('job1', 'sess1'), true);
	assert.equal(messages.itemsFor('sess1').length, 1);
	assert.equal(messages.itemsFor('job1').length, 0);
	assert.equal(messages.noteOf('sess1').note, 'x');
	assert.equal(messages.noteOf('job1'), null);

	// CR-12: take() with nothing to read does not write the file.
	fs.rmSync(path.join(dir, 'messages.json'));
	assert.deepEqual(messages.take('nobody'), []);
	assert.ok(!fs.existsSync(path.join(dir, 'messages.json')), 'an empty read saves nothing');

		// R12: a file that cannot be read is kept aside, never overwritten.
	fs.writeFileSync(path.join(dir, 'messages.json'), '{not json');
	messages.init(dir);
	messages.setNote('p', 'working', 'n');
	const aside = fs.readdirSync(dir).filter((f) => f.startsWith('messages.json.corrupt-'));
	assert.equal(aside.length, 1);
	assert.equal(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), '{not json');
	fs.rmSync(dir, { recursive: true, force: true });
});

test('messages expire: held and unread after 7 days, open questions of gone sessions; dead pairs go (CR-12)', () => {
	const dir = tmp();
	const old = iso((messages.EXPIRE_DAYS + 1) * 86400000);
	const fresh = iso(5000);
	const m = (id, state, extra = {}) => ({ id, kind: 'message', from: 'p', fromName: 'p', to: 'q', toName: 'q', text: id, at: old, state, ...extra });
	fs.writeFileSync(
		path.join(dir, 'messages.json'),
		JSON.stringify({
			messages: [
				m('held', 'held'),
				m('unread', 'delivered'),
				m('new', 'delivered', { at: fresh }),
				m('askGone', 'open', { kind: 'ask', from: 'gone', to: 'user' }),
				m('askHere', 'open', { kind: 'ask', from: 'p', to: 'user' }),
			],
			pairs: { 'p|q': 'allowed', 'p|z': 'allowed', 'x|y': 'blocked' },
		}),
	);
	messages.init(dir);
	assert.equal(messages.unread('q'), 2);
	assert.equal(messages.expire(new Set(['p', 'q']), true), 2, 'a failed source: only age counts');
	assert.equal(messages.expire(new Set(['p', 'q'])), 3);
	const saved = JSON.parse(fs.readFileSync(path.join(dir, 'messages.json'), 'utf8'));
	assert.deepEqual(Object.fromEntries(saved.messages.map((x) => [x.id, x.state])), { held: 'expired', unread: 'expired', new: 'delivered', askGone: 'expired', askHere: 'open' });
	assert.deepEqual(Object.keys(saved.pairs), ['p|q'], 'pairs of sessions gone from the board and from every message go');
	assert.equal(messages.unread('q'), 1, 'the index follows the change');
	assert.equal(messages.itemsFor('p').length, 1);
	const at = fs.statSync(path.join(dir, 'messages.json')).mtimeMs;
	assert.equal(messages.expire(new Set(['p', 'q'])), 0);
	assert.equal(fs.statSync(path.join(dir, 'messages.json')).mtimeMs, at, 'nothing changed: nothing saved');
	fs.rmSync(dir, { recursive: true, force: true });
});

test('a service PATH without /usr/sbin: the board still finds lsof for identity and writer locks (C16)', { skip: skip || (process.platform !== 'darwin' && 'macOS keeps lsof in /usr/sbin') }, async (t) => {
	// launchd starts the board with a PATH like this one (checked on two Macs, 2026-12-09).
	const { call, as } = await setup(t, { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` });
	const me = await call(as.a, 'list_sessions');
	assert.ok(!me.status && !me.isError, JSON.stringify(me));
	assert.ok(me.sessions.find((s) => s.session === A && s.you));
	const cx = await call(as.c, 'list_sessions');
	assert.ok(cx.sessions.find((s) => s.session === `codex:${C}` && s.you), JSON.stringify(cx));
});

test('U10: "Same repository only" hides other repositories from list_sessions and blocks messages to them', { skip }, async (t) => {
	const { b, call, as } = await setup(t, {}, { codexInOtherRepo: true });
	const names = async () => (await call(as.a, 'list_sessions')).sessions.map((x) => x.name);
	assert.equal((await b.req('GET', '/api/settings')).body.sessionsScope, 'all', 'all is the default');
	assert.ok((await names()).includes('Codex session'));
	assert.equal((await b.req('PUT', '/api/settings', { body: { sessionsScope: 'some' } })).status, 400);
	assert.equal((await b.req('PUT', '/api/settings', { body: { sessionsScope: 'repo' } })).body.sessionsScope, 'repo');
	assert.deepEqual(await names(), ['alpha', 'beta'], 'the Codex session works in another repository');
	assert.equal((await call(as.a, 'send_message', { to: `codex:${C}`, text: 'hi' })).code, 'other-repo');
	assert.equal((await call(as.a, 'send_message', { to: B, text: 'hi' })).status, 'held', 'the same repository still works');
});
