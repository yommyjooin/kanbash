// Agent inventory (plan multi-agent Phase 1b): per agent, where it runs, installed and last-seen versions, default
// model, sign-in state, usage and an upgrade hint. Read-only and local: CLIs are asked only for `--version`;
// sign-in files are read for key names and the auth mode, never for values.
'use strict';
const fs = require('fs');
const path = require('path');
const { CLAUDE_DIR, CLAUDE_JSON, CLAUDE_BIN, CLAUDE_FOUND, runClaude, runCli } = require('./platform');
const codex = require('./providers/codex');
const opencode = require('./providers/opencode');
const antigravity = require('./providers/antigravity');
const usage = require('./usage');
const { codexConfig } = require('./instructions');

const VERSION_TTL_MS = 10 * 60 * 1000;
const versions = new Map(); // agent -> { at, value }

function readJson(f) {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
}

/** `<cli> --version` → "2.1.339" (first version-looking token), cached; null when the CLI is missing or fails. */
function installedVersion(id) {
	const e = versions.get(id);
	if (e && Date.now() - e.at < VERSION_TTL_MS) return Promise.resolve(e.value);
	return new Promise((resolve) => {
		const done = (err, out) => {
			const m = !err && /(\d+\.\d+\.\d+[\w.-]*)/.exec(String(out));
			const value = m ? m[1] : null;
			versions.set(id, { at: Date.now(), value });
			resolve(value);
		};
		if (id === 'claude') return CLAUDE_FOUND ? runClaude(['--version'], { timeout: 15000 }, done) : done(new Error('missing'));
		const bin = id === 'opencode' ? opencode.BIN : id === 'antigravity' ? antigravity.BIN : codex.CODEX_BIN;
		if (!bin) return done(new Error('missing'));
		runCli(bin, ['--version'], { timeout: 15000 }, done);
	});
}

/** How the user updates the CLI found at `bin`; shown, never run. */
function upgradeHint(id, bin) {
	if (id === 'claude') return 'claude update';
	let r = bin;
	if (id === 'antigravity') return 'brew upgrade --cask antigravity-cli'; // the only install route today (Homebrew cask)
	if (id === 'opencode') {
		try {
			r = fs.realpathSync(bin);
		} catch {}
		if (/[\\/]Cellar[\\/]/.test(r)) return 'brew upgrade opencode';
		if (/node_modules/.test(r)) return 'npm install -g opencode-ai@latest';
		return 'opencode upgrade';
	}
	try {
		r = fs.realpathSync(bin);
	} catch {}
	if (/[\\/]Caskroom[\\/]/.test(r)) return 'brew upgrade --cask codex';
	if (/[\\/]Cellar[\\/]/.test(r)) return 'brew upgrade codex';
	if (/node_modules/.test(r)) return 'npm install -g @openai/codex@latest';
	return null;
}

/** Versions seen in session records, newest first: [{ version, count }]. */
function seen(cards, id) {
	const by = new Map();
	for (const c of cards) if (c.agent === id || (!c.agent && id === 'claude')) if (c.version && c.column !== 'done') by.set(c.version, (by.get(c.version) || 0) + 1);
	return [...by].map(([version, count]) => ({ version, count })).sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
}
/** Where Codex sessions came from: [{ origin, originator, source, count }]; `origin` from codex.originOf, raw values kept. */
function origins(cards) {
	const by = new Map();
	for (const c of cards)
		if (c.agent === 'codex') {
			const k = `${c.origin || 'other'}\0${c.originator || '?'}\0${c.source || ''}`;
			by.set(k, (by.get(k) || 0) + 1);
		}
	return [...by].map(([k, count]) => {
		const [origin, originator, source] = k.split('\0');
		return { origin, originator, source: source || null, count };
	});
}

function claudeAuth() {
	// Key names only: `oauthAccount` means a subscription sign-in; an API key may come from the environment.
	const j = readJson(CLAUDE_JSON) || {};
	if (j.oauthAccount) return { signedIn: true, mode: 'subscription' };
	if (process.env.ANTHROPIC_API_KEY) return { signedIn: true, mode: 'api-key' };
	return { signedIn: false, mode: null };
}
function codexAuth() {
	const j = readJson(path.join(codex.CODEX_HOME, 'auth.json'));
	if (!j) return { signedIn: false, mode: null };
	// `auth_mode` is a plain word ("chatgpt", "apikey"); tokens are checked for presence only.
	const mode = typeof j.auth_mode === 'string' ? j.auth_mode : j.tokens ? 'chatgpt' : j.OPENAI_API_KEY ? 'apikey' : null;
	return { signedIn: !!(j.tokens || j.OPENAI_API_KEY), mode };
}

/** The inventory. `cards`: the board's cards (for last-seen versions and origins). Usage scans run in the background. */
async function inventory(cards, fresh) {
	if (fresh) versions.clear();
	usage.claude.refresh(path.join(CLAUDE_DIR, 'projects'));
	const out = [];
	const settings = readJson(path.join(CLAUDE_DIR, 'settings.json')) || {};
	out.push({
		id: 'claude',
		label: 'Claude Code',
		cli: CLAUDE_FOUND ? { path: CLAUDE_BIN, version: await installedVersion('claude') } : null,
		configDir: CLAUDE_DIR,
		seen: seen(cards, 'claude'),
		apps: [],
		model: { default: settings.model || null, effort: settings.effortLevel || null },
		auth: claudeAuth(),
		usage: usage.claude.summary(),
		limits: null,
		upgrade: CLAUDE_FOUND ? upgradeHint('claude', CLAUDE_BIN) : null,
	});
	if (codex.detect() || codex.CODEX_BIN) {
		usage.codex.refresh(path.join(codex.CODEX_HOME, 'sessions'));
		const cfg = codexConfig().top;
		out.push({
			id: 'codex',
			label: 'Codex',
			cli: codex.CODEX_BIN ? { path: codex.CODEX_BIN, version: await installedVersion('codex') } : null,
			configDir: codex.CODEX_HOME,
			seen: seen(cards, 'codex'),
			apps: origins(cards),
			model: { default: typeof cfg.model === 'string' ? cfg.model : null, effort: typeof cfg.model_reasoning_effort === 'string' ? cfg.model_reasoning_effort : null },
			auth: codexAuth(),
			usage: usage.codex.summary(),
			limits: usage.codexLimits(),
			upgrade: codex.CODEX_BIN ? upgradeHint('codex', codex.CODEX_BIN) : null,
		});
	}
	// Phase 5: opencode, observed. Usage from its database; no limits; sign-in counts stored provider credentials only.
	if (opencode.detect() || opencode.OPENCODE_BIN) {
		out.push({
			id: 'opencode',
			label: 'opencode',
			cli: opencode.OPENCODE_BIN ? { path: opencode.OPENCODE_BIN, version: await installedVersion('opencode') } : null,
			configDir: opencode.DATA,
			seen: seen(cards, 'opencode'),
			apps: [],
			model: { default: null, effort: null },
			auth: await opencode.auth(),
			usage: await opencode.usage(),
			limits: null,
			upgrade: opencode.OPENCODE_BIN ? upgradeHint('opencode', opencode.OPENCODE_BIN) : null,
		});
	}
	// Phase 5: Antigravity CLI, observed. Sign-in lives in the system keychain, which the board does not read.
	if (antigravity.detect() || antigravity.BIN) {
		out.push({
			id: 'antigravity',
			label: 'Antigravity',
			cli: antigravity.BIN ? { path: antigravity.BIN, version: await installedVersion('antigravity') } : null,
			configDir: antigravity.DATA,
			seen: seen(cards, 'antigravity'),
			apps: [],
			model: { default: null, effort: null },
			auth: await antigravity.auth(),
			usage: null,
			limits: null,
			upgrade: antigravity.BIN ? upgradeHint('antigravity', antigravity.BIN) : null,
		});
	}
	return out;
}

module.exports = { inventory };
