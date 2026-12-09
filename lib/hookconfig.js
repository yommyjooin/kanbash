// "Connect status" (plan multi-agent Phase 3, decision D1): the board's hook entries in each agent's config file.
// plan() shows the exact change; apply() writes it only when the user clicks, keeps every other hook, and saves a
// backup first. The entries call scripts/notify.js and never contain a token (S4).
'use strict';
const fs = require('fs');
const path = require('path');
const { CLAUDE_DIR, findOnPath } = require('./platform');
const { CODEX_HOME } = require('./providers/codex');

const NOTIFY = path.join(__dirname, '..', 'scripts', 'notify.js');
const EVENTS = ['PermissionRequest', 'PostToolUse', 'UserPromptSubmit', 'Stop'];
const q = (s) => (/^[\w./:@+-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);

const TARGETS = {
	claude: () => path.join(CLAUDE_DIR, 'settings.json'),
	codex: () => path.join(CODEX_HOME, 'hooks.json'),
};

/**
 * The hook command: an absolute Node and this checkout's notify.js, so it works without Node on the hook's PATH.
 * Node on PATH (e.g. /opt/homebrew/bin/node) is a stable link; process.execPath can be a versioned Cellar path that
 * disappears on the next upgrade.
 */
const NODE = findOnPath(['node']);
// No Node on this machine: the desktop app's own binary runs notify.js as plain Node (ADR 0002 rule 4).
const RUNNER = NODE ? q(NODE) : process.versions.electron ? `ELECTRON_RUN_AS_NODE=1 ${q(process.execPath)}` : q(process.execPath);
const commandFor = (agent) => `${RUNNER} ${q(NOTIFY)} ${agent}`;
const ours = (h) => h && typeof h.command === 'string' && /notify\.js["']? (claude|codex)$/.test(h.command);

/** The config without the board's entries; empty groups and an empty hooks table are dropped. */
function strip(cfg) {
	const out = JSON.parse(JSON.stringify(cfg));
	if (!out.hooks || typeof out.hooks !== 'object') return out;
	for (const [ev, groups] of Object.entries(out.hooks)) {
		if (!Array.isArray(groups)) continue;
		const kept = groups.map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !ours(h)) })).filter((g) => g.hooks.length);
		if (kept.length) out.hooks[ev] = kept;
		else delete out.hooks[ev];
	}
	if (!Object.keys(out.hooks).length) delete out.hooks;
	return out;
}
function withOurs(cfg, agent) {
	const out = strip(cfg);
	out.hooks = out.hooks || {};
	for (const ev of EVENTS) out.hooks[ev] = [...(out.hooks[ev] || []), { hooks: [{ type: 'command', command: commandFor(agent), timeout: 5 }] }];
	return out;
}

/** A line diff (LCS) of two short texts: [{ op: ' ' | '+' | '-', line }]. Config files are small. */
function diff(a, b) {
	const x = a ? a.split('\n') : [];
	const y = b ? b.split('\n') : [];
	const n = x.length;
	const m = y.length;
	const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
	const out = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (x[i] === y[j]) (out.push({ op: ' ', line: x[i] }), i++, j++);
		else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: '-', line: x[i++] });
		else out.push({ op: '+', line: y[j++] });
	}
	while (i < n) out.push({ op: '-', line: x[i++] });
	while (j < m) out.push({ op: '+', line: y[j++] });
	return out;
}
/** Changed lines with two lines of context; long unchanged runs become one "…" line. */
function hunks(d) {
	const keep = d.map((e, i) => e.op !== ' ' || d.slice(Math.max(0, i - 2), i + 3).some((x) => x.op !== ' '));
	const out = [];
	d.forEach((e, i) => (keep[i] ? out.push(e) : out[out.length - 1] && out[out.length - 1].op === '…' ? null : out.push({ op: '…', line: '' })));
	return out;
}

function read(file) {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
}

/**
 * What install or remove would do for one agent: { agent, file, exists, installed, error?, install: { changed,
 * diff }, remove: { changed, diff } }. error 'parse' means the file is not plain JSON: the board will not touch it.
 */
function plan(agent) {
	const file = TARGETS[agent]();
	const text = read(file);
	let cfg = {};
	if (text !== null && text.trim()) {
		try {
			cfg = JSON.parse(text);
		} catch {
			return { agent, file, exists: true, installed: false, error: 'parse', command: commandFor(agent) };
		}
	}
	const now = text === null ? '' : text;
	// An emptied file keeps `{}`: an empty settings.json is not valid JSON for the agent.
	const fmt = (c) => (Object.keys(c).length || text !== null ? JSON.stringify(c, null, 2) + '\n' : '');
	const inst = fmt(withOurs(cfg, agent));
	const rem = fmt(strip(cfg));
	const installed = !!(cfg.hooks && EVENTS.every((ev) => (cfg.hooks[ev] || []).some((g) => (g.hooks || []).some((h) => ours(h) && h.command === commandFor(agent)))));
	return {
		agent,
		file,
		exists: text !== null,
		installed,
		command: commandFor(agent),
		events: EVENTS,
		install: { changed: !installed, diff: installed ? [] : hunks(diff(now, inst)), text: inst },
		remove: { changed: rem !== now && JSON.stringify(strip(cfg)) !== JSON.stringify(cfg), diff: hunks(diff(now, rem)), text: rem },
	};
}

/** Writes install or remove for one agent, after a backup of the current file (`<file>.kanbash-bak`). */
function apply(agent, action) {
	const p = plan(agent);
	if (p.error) throw Object.assign(new Error(`${p.file} is not plain JSON; edit it by hand`), { code: p.error });
	const step = p[action];
	if (!step || !step.changed) return plan(agent);
	fs.mkdirSync(path.dirname(p.file), { recursive: true });
	let mode = 0o600;
	if (p.exists) {
		mode = fs.statSync(p.file).mode & 0o777;
		fs.copyFileSync(p.file, p.file + '.kanbash-bak');
	}
	// A symlinked config (a dotfiles repo) stays a link: write and rename next to the file it points to (CR-11).
	const target = p.exists ? fs.realpathSync(p.file) : p.file;
	const tmp = `${target}.kanbash-tmp`;
	fs.writeFileSync(tmp, step.text, { mode });
	fs.renameSync(tmp, target);
	return plan(agent);
}

module.exports = { plan, apply, commandFor, strip, withOurs, diff, EVENTS, TARGETS };
