// Shared test helpers: temporary folders, git repositories, session fixtures and a board server per test file.
// Nothing here reads the real ~/.claude or ~/.codex, and nothing runs a real agent.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const signin = require('../lib/signin');

/** A new empty folder under the OS temp folder, by its real path (macOS /var → /private/var). */
function tmp(prefix = 'kanbash-test-') {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();

/** A git repository with one commit; files: { name: text }. */
function repo(files = {}, dir = tmp('kanbash-repo-')) {
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'test@example.com');
	git(dir, 'config', 'user.name', 'Test');
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	}
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
	return dir;
}

const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

/** A Claude Code transcript at <configDir>/projects/<slug>/<sessionId>.jsonl. */
function claudeTranscript(configDir, sessionId, cwd, records) {
	const dir = path.join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${sessionId}.jsonl`);
	fs.writeFileSync(file, jsonl(records));
	return file;
}

/** A Codex rollout at <codexHome>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl, dated today. */
function codexRollout(codexHome, id, records) {
	const d = new Date();
	const dir = path.join(codexHome, 'sessions', String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0'));
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `rollout-${d.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
	fs.writeFileSync(file, jsonl(records));
	return file;
}

/** A free TCP port on 127.0.0.1. */
function freePort() {
	return new Promise((resolve, reject) => {
		const s = net.createServer();
		s.on('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
}

/**
 * One HTTP request: { status, headers, body (parsed JSON when it is JSON) }. key: the sign-in key header (ADR 0006);
 * cookie: a cb_token cookie from before ADR 0006, for tests that check it opens nothing.
 */
function request(port, method, p, { key, cookie, headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
		const h = { Host: `127.0.0.1:${port}`, ...headers };
		if (key) h['X-Kanbash-Key'] = key;
		if (cookie) h.Cookie = `cb_token=${cookie}`;
		if (data) h['Content-Type'] = 'application/json';
		const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
			let b = '';
			res.setEncoding('utf8');
			res.on('data', (d) => (b += d));
			res.on('end', () => {
				let parsed = b;
				try {
					parsed = JSON.parse(b);
				} catch {}
				resolve({ status: res.statusCode, headers: res.headers, body: parsed });
			});
		});
		req.on('error', reject);
		if (data) req.write(data);
		req.end();
	});
}

/**
 * Starts server.js with its own data folder, HOME, agent config folders and stand-in CLIs.
 * env: extra variables (e.g. FAKE_CLAUDE_AGENTS). opts.home: reuse a home (and data folder); opts.savedPort: start
 * without CLAUDE_BOARD_PORT, from this saved port; opts.wait = false: return as soon as the process ends.
 * Returns { port, token, key, home, claudeDir, codexHome, exitCode, log, req, stop }. key: a sign-in key made from the
 * token, as /api/signin makes it (keys are stateless, ADR 0006).
 */
async function startBoard(env = {}, opts = {}) {
	const home = opts.home || tmp('kanbash-home-');
	const claudeDir = path.join(home, '.claude');
	const codexHome = path.join(home, '.codex');
	const dataDir = path.join(home, '.claude-board');
	fs.mkdirSync(claudeDir, { recursive: true });
	fs.mkdirSync(codexHome, { recursive: true });
	let port = opts.port || (await freePort());
	if (opts.savedPort) {
		fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(dataDir, 'port'), `${opts.savedPort}\n`);
	}
	const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
		cwd: ROOT,
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			CLAUDE_BOARD_DIR: dataDir,
			CLAUDE_BOARD_PORT: opts.savedPort ? '' : String(port),
			CLAUDE_CONFIG_DIR: claudeDir,
			CODEX_HOME: codexHome,
			CLAUDE_BOARD_CLAUDE: path.join(__dirname, 'fixtures', 'fake-claude.js'),
			CLAUDE_BOARD_CODEX: path.join(__dirname, 'fixtures', 'fake-codex.js'),
			CLAUDE_BOARD_OPENCODE: path.join(__dirname, 'fixtures', 'fake-opencode.js'),
			CLAUDE_BOARD_AGY: path.join(__dirname, 'fixtures', 'fake-agy.js'),
			ANTIGRAVITY_GEMINI_DIR: '', // Antigravity's index under the temp HOME: never the real one
			XDG_DATA_HOME: path.join(home, '.local', 'share'), // opencode's database: never the real one
			XDG_STATE_HOME: path.join(home, '.local', 'state'),
			...env,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let log = '';
	child.stdout.on('data', (d) => (log += d));
	child.stderr.on('data', (d) => (log += d));
	const tokenFile = path.join(dataDir, 'token');
	for (let i = 0; i < 100; i++) {
		if (child.exitCode !== null) {
			if (opts.wait === false) break;
			throw new Error(`server exited:\n${log}`);
		}
		if (fs.existsSync(tokenFile) && log.includes('Kanbash →')) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	if (opts.wait === false && child.exitCode === null) await new Promise((r) => child.on('exit', r));
	const token = fs.readFileSync(tokenFile, 'utf8').trim();
	if (opts.savedPort && child.exitCode === null) port = Number(fs.readFileSync(path.join(dataDir, 'port'), 'utf8'));
	const key = signin.mintKey(token);
	return {
		port,
		exitCode: () => child.exitCode,
		token,
		key,
		home,
		claudeDir,
		codexHome,
		log: () => log,
		req: (method, p, opts = {}) => request(port, method, p, { key, ...opts }),
		stop: () =>
			new Promise((resolve) => {
				if (child.exitCode !== null) return resolve();
				child.on('exit', resolve);
				child.kill();
			}),
	};
}

module.exports = { ROOT, tmp, git, repo, jsonl, iso, claudeTranscript, codexRollout, freePort, request, startBoard };
