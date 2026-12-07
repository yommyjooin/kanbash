// Claude Board: a local kanban over every Claude Code session on this machine, with attachable terminals.
// Binds 127.0.0.1 only. Every request needs the per-start token (cookie); WebSockets also need a same-origin Origin,
// because any web page can open a WebSocket to localhost and this server spawns shells.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const { collectBoard, sessionDetail, transcriptDigest } = require('./lib/collect');
const store = require('./lib/store');
const { specPrompt, specUpdateMessage } = require('./lib/spec');
const { listRepos, ROOTS } = require('./lib/repos');

const PORT = Number(process.env.CLAUDE_BOARD_PORT || 4777);
const HOST = '127.0.0.1';
const TOKEN = loadToken();
const PUBLIC = path.join(__dirname, 'public');
const MODULES = path.join(__dirname, 'node_modules');
const HOME = os.homedir();

const ENV = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
ENV.PATH = ['/opt/homebrew/bin', '/usr/local/bin', path.join(HOME, '.local/bin'), ENV.PATH].join(':');
let CLAUDE_BIN = 'claude';
try {
	CLAUDE_BIN = execFileSync('/bin/zsh', ['-lc', 'command -v claude'], { env: ENV }).toString().trim() || 'claude';
} catch {}

// The token survives restarts (file mode 0600), so a bookmarked board keeps working under launchd.
function loadToken() {
	const file = path.join(store.DIR, 'token');
	try {
		const t = fs.readFileSync(file, 'utf8').trim();
		if (/^[a-f0-9]{48}$/.test(t)) return t;
	} catch {}
	const t = crypto.randomBytes(24).toString('hex');
	fs.mkdirSync(store.DIR, { recursive: true });
	fs.writeFileSync(file, t, { mode: 0o600 });
	return t;
}

const STATIC = {
	'/': [path.join(PUBLIC, 'index.html'), 'text/html'],
	'/app.js': [path.join(PUBLIC, 'app.js'), 'text/javascript'],
	'/style.css': [path.join(PUBLIC, 'style.css'), 'text/css'],
	'/vendor/xterm.js': [path.join(MODULES, '@xterm/xterm/lib/xterm.js'), 'text/javascript'],
	'/vendor/xterm.css': [path.join(MODULES, '@xterm/xterm/css/xterm.css'), 'text/css'],
	'/vendor/addon-fit.js': [path.join(MODULES, '@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript'],
};

// ---------- board assembly ----------
let lastBoard = { cards: [], edges: [], at: null };
async function board() {
	const live = await collectBoard();
	const s = store.load();
	const known = new Set();
	for (const c of live.cards) {
		c.spec = s.specs[c.key] || (c.jobId && s.specs[c.jobId]) || null;
		c.archived = !!s.archived[c.key];
		known.add(c.jobId);
		known.add(c.sessionId);
	}
	// Board-made cards: backlog until started; "starting" until the session shows in `claude agents`.
	for (const bc of s.cards) {
		if (bc.jobId && known.has(bc.jobId)) continue;
		// Started but no longer listed (removed with `claude rm`): nothing left to show.
		if (bc.jobId && Date.now() - Date.parse(bc.startedAt || bc.createdAt) > 90000) continue;
		live.cards.push({
			key: 'card:' + bc.id,
			boardCard: bc.id,
			jobId: bc.jobId || null,
			name: bc.title,
			cwd: bc.cwd,
			kind: 'board',
			column: bc.jobId ? 'working' : 'backlog',
			state: bc.jobId ? 'starting' : 'backlog',
			intent: bc.spec.goal,
			spec: bc.spec,
			needs: [],
			tasks: [],
			subagents: { total: 0, running: 0 },
			messages: { subagent: 0, session: 0 },
			links: [],
			startedAt: bc.createdAt,
			updatedAt: bc.createdAt,
			archived: !!s.archived['card:' + bc.id],
		});
	}
	live.inbox = inbox(live.cards, s);
	lastBoard = live;
	return live;
}

function inbox(cards, s) {
	const items = [];
	for (const c of cards) {
		if (c.archived) continue;
		for (const n of c.needs || []) {
			const id = c.key + ':' + crypto.createHash('sha1').update(n.kind + n.text).digest('hex').slice(0, 10);
			if (s.dismissed[id]) continue;
			items.push({ id, key: c.key, name: c.name, cwd: c.cwd, kind: n.kind, text: n.text, at: c.updatedAt });
		}
	}
	return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

function findCard(key) {
	return lastBoard.cards.find((c) => c.key === key || c.jobId === key || c.sessionId === key);
}

// ---------- spec drafting with a small model ----------
const SPEC_SCHEMA_HINT = `Return ONLY a JSON object, no prose, with these string-array fields:
{"goal": "one sentence", "doing": "one sentence: what the session is doing now", "dos": ["..."], "donts": ["..."], "done": ["checkable completion conditions"], "verify": ["concrete ways the user can check the work: commands, URLs, files, PRs"]}
Use the language the user wrote in. Derive only from the text; never invent tickets or files.`;
function draftSpec(card) {
	return new Promise((resolve, reject) => {
		const prompt = `You summarise a Claude Code session into a task card.\n${SPEC_SCHEMA_HINT}\n\n---\n${transcriptDigest(card)}`;
		// The prompt goes on stdin: `--tools` is variadic and would swallow a positional prompt.
		const child = execFile(
			CLAUDE_BIN,
			['-p', '--model', 'haiku', '--no-session-persistence', '--tools', ''],
			{ cwd: HOME, env: ENV, timeout: 120000, maxBuffer: 4 << 20 },
			(err, out, errOut) => {
				if (err) return reject(new Error(String(errOut || err.message).trim().slice(0, 300)));
				const m = out.match(/\{[\s\S]*\}/);
				if (!m) return reject(new Error('Model returned no JSON'));
				try {
					resolve(JSON.parse(m[0]));
				} catch {
					reject(new Error('Model returned invalid JSON'));
				}
			},
		);
		child.stdin.end(prompt);
	});
}

// ---------- HTTP ----------
function cookieToken(req) {
	const m = /(?:^|;\s*)cb_token=([a-f0-9]+)/.exec(req.headers.cookie || '');
	return m && m[1];
}
function sameOrigin(req) {
	const origin = req.headers.origin;
	return !origin || origin === `http://${req.headers.host}`;
}
function send(res, code, body, type = 'application/json') {
	res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
	res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
	return new Promise((resolve) => {
		let b = '';
		req.on('data', (d) => (b += d.length + b.length < 1e6 ? d : ''));
		req.on('end', () => {
			try {
				resolve(b ? JSON.parse(b) : {});
			} catch {
				resolve(null);
			}
		});
	});
}
function cleanList(v) {
	return (Array.isArray(v) ? v : String(v || '').split('\n'))
		.map((x) => String(x).replace(/^\s*[-*]\s*/, '').trim())
		.filter(Boolean)
		.slice(0, 30);
}
function cleanSpec(b) {
	return {
		goal: String(b.goal || '').slice(0, 4000),
		doing: String(b.doing || '').slice(0, 1000),
		dos: cleanList(b.dos),
		donts: cleanList(b.donts),
		done: cleanList(b.done),
		verify: cleanList(b.verify),
	};
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host}`);
	if (req.headers.host !== `${HOST}:${PORT}` && req.headers.host !== `localhost:${PORT}`) return send(res, 421, { error: 'bad host' });
	if (url.searchParams.get('t') === TOKEN) {
		res.writeHead(302, { 'Set-Cookie': `cb_token=${TOKEN}; HttpOnly; SameSite=Strict; Path=/`, Location: '/' });
		return res.end();
	}
	if (cookieToken(req) !== TOKEN) return send(res, 401, 'Open the URL printed by `npm start` (it carries the token).', 'text/plain');
	if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'cross-origin' });

	if (url.pathname === '/favicon.ico') return send(res, 204, '', 'image/x-icon');
	const st = STATIC[url.pathname];
	if (req.method === 'GET' && st) {
		return fs.readFile(st[0], (err, data) => (err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, data, st[1])));
	}
	try {
		await api(req, res, url);
	} catch (e) {
		send(res, 500, { error: String(e.message || e) });
	}
});

async function api(req, res, url) {
	const p = url.pathname;
	const M = req.method;
	if (M === 'GET' && p === '/api/board') return send(res, 200, await board());
	let m;
	if (M === 'GET' && (m = p.match(/^\/api\/cards\/([^/]+)\/detail$/))) {
		const c = findCard(decodeURIComponent(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		return send(res, 200, c.kind === 'board' ? {} : sessionDetail(c));
	}
	if (M === 'POST' && p === '/api/cards') {
		const b = await readBody(req);
		const findRepo = !!(b && b.findRepo);
		if (!b || !String(b.title || '').trim() || (!findRepo && !String(b.cwd || '').trim()))
			return send(res, 400, { error: 'title and folder are required' });
		// "Repository unknown": the session starts in the first root and finds the repo itself (lib/spec.js).
		const cwd = findRepo ? ROOTS[0] : path.resolve(String(b.cwd).replace(/^~(?=$|\/)/, HOME));
		if (!fs.existsSync(cwd)) return send(res, 400, { error: `folder does not exist: ${cwd}` });
		const card = store.addCard({
			title: String(b.title).trim().slice(0, 80),
			cwd,
			spec: cleanSpec(b),
			options: {
				permissionMode: ['default', 'acceptEdits', 'plan', 'auto'].includes(b.permissionMode) ? b.permissionMode : null,
				model: /^[\w.-]{1,40}$/.test(b.model || '') ? b.model : null,
				findRepo,
			},
		});
		return send(res, 201, card);
	}
	if (M === 'POST' && p === '/api/converse') {
		// Asks one session to message another. The board cannot open a session-to-session channel itself:
		// it types an instruction into the sender, which uses ListAgents + SendMessage.
		const b = await readBody(req);
		const from = b && findCard(String(b.from || ''));
		const to = b && findCard(String(b.to || ''));
		const text = b ? String(b.message || '').trim().slice(0, 8000) : '';
		if (!from || !to || !text) return send(res, 400, { error: 'from, to and message are required' });
		if (from.key === to.key) return send(res, 400, { error: 'Pick two different sessions.' });
		if (!to.live) return send(res, 409, { error: '받는 세션이 실행 중이 아닙니다. 먼저 그 세션을 이어가기로 연 뒤 보내세요.' });
		const msg = converseMessage(to, text, !!b.reportBack);
		if (b.dryRun) return send(res, 200, { lead: msg.lead, body: msg.body });
		if (!from.jobId) return send(res, 409, { error: 'Only background sessions accept messages from the board.', lead: msg.lead, body: msg.body });
		await typeIntoSession(from.jobId, msg);
		return send(res, 200, { ok: true });
	}
	if (M === 'GET' && p === '/api/repos') return send(res, 200, { roots: ROOTS, repos: listRepos() });
	if (M === 'GET' && p === '/api/version') return send(res, 200, await claudeVersion());
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/send$/))) {
		// Types the updated spec into a background session's input, like a user would.
		const c = findCard(decodeURIComponent(m[1]));
		if (!c || !c.jobId) return send(res, 409, { error: 'Only background sessions accept messages from the board.' });
		const spec = c.spec || store.load().specs[c.jobId];
		if (!spec) return send(res, 400, { error: 'This card has no saved spec.' });
		await typeIntoSession(c.jobId, specUpdateMessage(spec));
		return send(res, 200, { ok: true });
	}
	if (M === 'PUT' && (m = p.match(/^\/api\/cards\/([^/]+)\/spec$/))) {
		const b = await readBody(req);
		if (!b) return send(res, 400, { error: 'invalid JSON' });
		store.setSpec(decodeURIComponent(m[1]), cleanSpec(b));
		return send(res, 200, { ok: true });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/draft-spec$/))) {
		const c = findCard(decodeURIComponent(m[1]));
		if (!c || c.kind === 'board') return send(res, 404, { error: 'unknown session' });
		return send(res, 200, cleanSpec(await draftSpec(c)));
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/(archive|unarchive)$/))) {
		store.setArchived(decodeURIComponent(m[1]), m[2] === 'archive');
		return send(res, 200, { ok: true });
	}
	if (M === 'DELETE' && (m = p.match(/^\/api\/cards\/card:([^/]+)$/))) {
		store.removeCard(decodeURIComponent(m[1]));
		return send(res, 200, { ok: true });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/stop$/))) {
		const c = findCard(decodeURIComponent(m[1]));
		if (!c || !c.jobId) return send(res, 400, { error: 'only background sessions can be stopped here' });
		return execFile(CLAUDE_BIN, ['stop', c.jobId], { env: ENV, timeout: 30000 }, (err, out, errOut) =>
			send(res, err ? 502 : 200, { output: String(out || errOut || (err && err.message)).trim() }),
		);
	}
	if (M === 'POST' && (m = p.match(/^\/api\/inbox\/([^/]+)\/dismiss$/))) {
		store.dismiss(decodeURIComponent(m[1]));
		return send(res, 200, { ok: true });
	}
	send(res, 404, { error: 'not found' });
}

// The lead is typed as the user's words; the message itself goes in as a paste (the content to forward).
function converseMessage(to, text, reportBack) {
	const where = String(to.cwd || '').replace(HOME, '~');
	const lead =
		`Send a message to another local Claude session: the one named "${to.name}" (folder ${where}). ` +
		'Find it with ListAgents, then use SendMessage with the pasted text below as the message. ' +
		(reportBack ? 'When it replies, summarize the reply for me in a few lines.' : 'Do not wait for a reply.');
	return { lead, body: text };
}

let versionCache = { at: 0, value: null };
function claudeVersion() {
	if (Date.now() - versionCache.at < 300000 && versionCache.value) return versionCache.value;
	return new Promise((resolve) => {
		execFile(CLAUDE_BIN, ['--version'], { env: ENV, timeout: 15000 }, (err, out) => {
			const value = { version: err ? null : String(out).trim().split(' ')[0], bin: CLAUDE_BIN };
			versionCache = { at: Date.now(), value };
			resolve(value);
		});
	});
}

// Attach briefly, paste the text (bracketed paste keeps newlines inside one message), press Enter, detach.
// A busy session queues it as the next user message.
function typeIntoSession(jobId, msg) {
	return new Promise((resolve, reject) => {
		const t = pty.spawn(CLAUDE_BIN, ['attach', jobId], { name: 'xterm-256color', cols: 160, rows: 40, cwd: HOME, env: ENV });
		let quietTimer = null;
		let done = false;
		const finish = (err) => {
			if (done) return;
			done = true;
			clearTimeout(hard);
			setTimeout(() => {
				try {
					t.kill();
				} catch {}
				err ? reject(err) : resolve();
			}, 1500);
		};
		let sent = false;
		const sendNow = () => {
			if (sent || done) return;
			sent = true;
			// Lead typed, then ESC-CR (newline in Claude's input), then the card as one paste.
			t.write(`${msg.lead}\x1b\r\x1b[200~${msg.body}\x1b[201~`);
			setTimeout(() => {
				t.write('\r');
				finish();
			}, 500);
		};
		// Wait for the attach view to finish drawing (output quiet for 1.2 s) before typing.
		t.onData(() => {
			if (sent) return;
			clearTimeout(quietTimer);
			quietTimer = setTimeout(sendNow, 1200);
		});
		t.onExit(({ exitCode }) => finish(exitCode ? new Error(`claude attach exited with ${exitCode}`) : null));
		const hard = setTimeout(() => finish(new Error('Timed out while attaching')), 20000);
	});
}

// ---------- terminals ----------
// Modes: attach (background session) · resume (finished or other-terminal session, via `--bg --resume`)
//        start (a backlog card) · shell (login shell in a folder) · update (`claude update`)
//        respawn (`claude respawn --all`).
function bgLaunch(args, cwd) {
	return new Promise((resolve) => {
		execFile(CLAUDE_BIN, args, { cwd, env: ENV, timeout: 60000 }, (err, out, errOut) => {
			const text = `${out || ''}${errOut || ''}`.trim();
			const m = text.match(/backgrounded\s*·\s*([0-9a-f]{6,})/);
			resolve({ id: m && m[1], text: text || (err && err.message) || '' });
		});
	});
}

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
	const url = new URL(req.url, `http://${req.headers.host}`);
	if (url.pathname !== '/pty' || cookieToken(req) !== TOKEN || !req.headers.origin || !sameOrigin(req)) {
		socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
		return socket.destroy();
	}
	wss.handleUpgrade(req, socket, head, (ws) => openTerminal(ws, url.searchParams));
});

async function openTerminal(ws, q) {
	const say = (t) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'out', data: t.replace(/\n/g, '\r\n') }));
	const cols = Math.min(Number(q.get('cols')) || 120, 400);
	const rows = Math.min(Number(q.get('rows')) || 32, 200);
	const mode = q.get('mode');
	const card = q.get('key') ? findCard(q.get('key')) : null;
	let file = CLAUDE_BIN;
	let args;
	let cwd = (card && card.cwd) || HOME;
	if (!fs.existsSync(cwd)) cwd = HOME;

	if (mode === 'attach' && card && card.jobId) {
		args = ['attach', card.jobId];
	} else if (mode === 'resume' && card && card.sessionId) {
		say(`\x1b[2m$ claude --bg --resume ${card.sessionId}\x1b[0m\n`);
		const r = await bgLaunch(['--bg', '--resume', card.sessionId], cwd);
		say(r.text + '\n');
		if (!r.id) return ws.close();
		args = ['attach', r.id];
	} else if (mode === 'start' && card && card.boardCard) {
		const bc = store.load().cards.find((x) => x.id === card.boardCard);
		if (!bc) return ws.close();
		const a = ['--bg', '-n', bc.title];
		if (bc.options.permissionMode) a.push('--permission-mode', bc.options.permissionMode);
		if (bc.options.model) a.push('--model', bc.options.model);
		a.push(specPrompt(bc.title, bc.spec, bc.options.findRepo ? bc.cwd : null));
		say(`\x1b[2m$ claude --bg -n "${bc.title}" … (spec as first prompt) in ${bc.cwd}\x1b[0m\n`);
		const r = await bgLaunch(a, bc.cwd);
		say(r.text + '\n');
		if (!r.id) return ws.close();
		store.markStarted(bc.id, r.id);
		if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'job', id: r.id }));
		args = ['attach', r.id];
	} else if (mode === 'shell') {
		file = process.env.SHELL || '/bin/zsh';
		args = ['-l'];
		const dir = String(q.get('cwd') || '').replace(/^~(?=$|\/)/, HOME);
		if (dir && fs.existsSync(dir)) cwd = dir;
	} else if (mode === 'update') {
		versionCache.at = 0;
		args = ['update'];
	} else if (mode === 'respawn') {
		args = ['respawn', '--all'];
	} else {
		say('Nothing to open for this card.\n');
		return ws.close();
	}

	const term = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: ENV });
	term.onData((d) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'out', data: d })));
	term.onExit(({ exitCode }) => {
		if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'exit', code: exitCode }));
		ws.close();
	});
	ws.on('message', (raw) => {
		let msg;
		try {
			msg = JSON.parse(raw);
		} catch {
			return;
		}
		if (msg.type === 'in' && typeof msg.data === 'string') term.write(msg.data);
		else if (msg.type === 'resize') term.resize(Math.min(Math.max(msg.cols | 0, 20), 400), Math.min(Math.max(msg.rows | 0, 5), 200));
	});
	// Closing the panel only detaches: a background session keeps running in the daemon.
	ws.on('close', () => {
		try {
			term.kill();
		} catch {}
	});
}

const boardUrl = `http://${HOST}:${PORT}/?t=${TOKEN}`;
// Port taken = usually the launchd service is already serving the board: open it instead of crashing.
server.on('error', (err) => {
	if (err.code !== 'EADDRINUSE') throw err;
	console.log(`Port ${PORT} is in use; the board is probably already running (npm run service:status).`);
	console.log(`Claude Board → ${boardUrl}`);
	if (process.argv.includes('--open')) execFile('open', [boardUrl]);
	process.exitCode = 1;
});
server.listen(PORT, HOST, () => {
	console.log(`Claude Board → ${boardUrl}`);
	if (process.argv.includes('--open')) execFile('open', [boardUrl]);
});
