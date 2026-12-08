// Live smoke run (plan multi-agent Phase T): one short prompt per installed, signed-in agent in a temporary git
// repository, then the board's own readers must find the session with its version, model and `result:` line.
// It catches format changes in the agents' session files, which are internal and change between releases.
// Uses a few tokens of the user's quota; never part of `npm test`. Skips an agent that is missing or signed out.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PROMPT = 'Reply with exactly one line: result: ok';
const results = [];
const report = (agent, status, detail) => {
	results.push(status);
	console.log(`${status.padEnd(4)} ${agent}: ${detail}`);
};

function tempRepo() {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kanbash-smoke-')));
	execFileSync('git', ['init', '-q'], { cwd: dir });
	return dir;
}
/** The most telling line of a failed CLI run: its last ERROR line, else its last line. */
const why = (e) => {
	const lines = String(e.stderr || e.stdout || e.message || e).split('\n').map((l) => l.trim()).filter(Boolean);
	return [...lines].reverse().find((l) => /^ERROR\b|error:/i.test(l)) || lines[lines.length - 1] || 'failed';
};
const lastResult = (text) => {
	const m = String(text || '').match(/^\s*result:\s*(.+)$/im);
	return m ? m[1].trim() : null;
};

function claude() {
	const { CLAUDE_FOUND, CLAUDE_BIN, CLAUDE_DIR, CLAUDE_JSON } = require('../lib/platform');
	if (!CLAUDE_FOUND) return report('claude', 'SKIP', 'CLI not found');
	let signedIn = !!process.env.ANTHROPIC_API_KEY;
	try {
		signedIn = signedIn || !!JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')).oauthAccount;
	} catch {}
	if (!signedIn) return report('claude', 'SKIP', 'not signed in');
	const dir = tempRepo();
	try {
		execFileSync(CLAUDE_BIN, ['-p', '--model', 'haiku', PROMPT], { cwd: dir, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
		// The transcript folder is the cwd with every non-alphanumeric character replaced by "-".
		const pdir = path.join(CLAUDE_DIR, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'));
		const files = fs.existsSync(pdir) ? fs.readdirSync(pdir).filter((f) => f.endsWith('.jsonl')) : [];
		if (!files.length) return report('claude', 'FAIL', `no transcript in ${pdir}`);
		const lines = fs.readFileSync(path.join(pdir, files[0]), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		const a = lines.filter((l) => l.type === 'assistant' && l.message);
		const version = (lines.find((l) => l.version) || {}).version;
		const model = (a.find((l) => l.message.model) || { message: {} }).message.model;
		const usage = a.some((l) => l.message.usage && l.message.id);
		const text = a.flatMap((l) => (Array.isArray(l.message.content) ? l.message.content : [])).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
		const missing = [!version && 'version', !model && 'message.model', !usage && 'message.id + usage', lastResult(text) !== 'ok' && 'result: ok'].filter(Boolean);
		report('claude', missing.length ? 'FAIL' : 'PASS', missing.length ? `missing ${missing.join(', ')}` : `version ${version}, model ${model}`);
		fs.rmSync(pdir, { recursive: true, force: true }); // the smoke prompt's transcript only: this folder exists for this run
	} catch (e) {
		report('claude', 'FAIL', why(e));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function codex() {
	const provider = require('../lib/providers/codex');
	if (!provider.CODEX_BIN) return report('codex', 'SKIP', 'CLI not found');
	if (!fs.existsSync(path.join(provider.CODEX_HOME, 'auth.json')) && !process.env.OPENAI_API_KEY) return report('codex', 'SKIP', 'not signed in');
	const dir = tempRepo();
	try {
		execFileSync(provider.CODEX_BIN, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', PROMPT], { cwd: dir, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
		const card = provider.listCards().find((c) => c.cwd && fs.existsSync(c.cwd) && fs.realpathSync(c.cwd) === dir);
		if (!card) return report('codex', 'FAIL', 'no card for the temporary repository');
		const missing = [!card.version && 'version (session_meta.cli_version)', !card.model && 'model (turn_context)', card.result !== 'ok' && 'result: ok'].filter(Boolean);
		report('codex', missing.length ? 'FAIL' : 'PASS', missing.length ? `missing ${missing.join(', ')}` : `version ${card.version}, model ${card.model}, ${card.originator}/${card.source}`);
		// The smoke prompt's own rollout: left in place it would show as a card for a folder that no longer exists.
		if (card.transcript) fs.rmSync(card.transcript, { force: true });
	} catch (e) {
		report('codex', 'FAIL', why(e));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Antigravity (`agy`, Phase 5): its index format was built from the binary without a signed-in run. This run settles
 * it: it prints the raw status, time, workspace_uris and preview of the new row, and checks the card the board makes.
 * agy has no command that deletes one conversation (`conversations clean` may delete more), so it stays: the id is
 * printed.
 */
async function antigravity() {
	const provider = require('../lib/providers/antigravity');
	const { query } = require('../lib/providers/observed');
	if (!provider.BIN) return report('antigravity', 'SKIP', 'CLI not found');
	const dir = tempRepo();
	const started = Date.now();
	try {
		let out = '';
		// Signed out, agy -p fails with "authentication failed or timed out" (agy 1.5.25).
		try {
			out = execFileSync(provider.BIN, ['-p', PROMPT, '--print-timeout', '150s'], { cwd: dir, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (e) {
			if (/sign in|authentication failed/i.test(String(e.stdout || '') + String(e.stderr || ''))) return report('antigravity', 'SKIP', 'not signed in (run `agy` once to sign in)');
			throw e;
		}
		if (/sign in|authentication failed/i.test(out) && !lastResult(out)) return report('antigravity', 'SKIP', 'not signed in (run `agy` once to sign in)');
		const cards = await provider.listCards();
		const card = cards.find((c) => c.cwd && fs.existsSync(c.cwd) && fs.realpathSync(c.cwd) === dir) || cards.find((c) => c.updatedAt && Date.parse(c.updatedAt) >= started - 5000);
		if (!card) return report('antigravity', 'FAIL', `no card for the run (rows: ${(await query(provider.DB, 'select count(*) as n from conversation_summaries'))[0]?.n ?? '?'})`);
		const [raw] = await query(provider.DB, `select status, last_modified_time, workspace_uris, not_fully_idle, killed, substr(preview, 1, 200) as preview from conversation_summaries where conversation_id = '${String(card.sessionId).replace(/'/g, "''")}'`);
		console.log(`     raw row: ${JSON.stringify(raw)}`);
		const missing = [!card.cwd && 'cwd (workspace_uris)', !card.updatedAt && 'time (last_modified_time)', card.column === 'working' && 'a finished column (status)', card.result !== 'ok' && 'result: ok (preview)'].filter(Boolean);
		report('antigravity', missing.length ? 'FAIL' : 'PASS', `${missing.length ? `missing ${missing.join(', ')}` : `status ${card.status}, model ${card.model}`}; conversation ${card.sessionId} left in agy`);
	} catch (e) {
		report('antigravity', 'FAIL', why(e));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

(async () => {
	claude();
	codex();
	await antigravity();
	process.exitCode = results.includes('FAIL') ? 1 : 0;
})();
