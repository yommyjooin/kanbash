// The board's own state: card specs, backlog cards, dismissed inbox items, archived cards.
// Lives outside ~/.claude so the board never writes into Claude Code's files.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DIR = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const FILE = path.join(DIR, 'board.json');

/**
 * Makes the data folder private: 0700 for the folder, 0600 for every file in it (token, board.json, server.log,
 * which launchd creates with the default umask). Other local users then cannot read the token. No effect on Windows.
 */
function secureDir() {
	fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
	if (process.platform === 'win32') return;
	try {
		fs.chmodSync(DIR, 0o700);
		for (const f of fs.readdirSync(DIR)) {
			const p = path.join(DIR, f);
			if (fs.statSync(p).isFile()) fs.chmodSync(p, 0o600);
		}
	} catch {}
}

function load() {
	let s = {};
	try {
		s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
	} catch {}
	return {
		specs: s.specs || {},
		cards: s.cards || [],
		dismissed: s.dismissed || {},
		archived: s.archived || {},
		settings: s.settings || {},
		checks: s.checks || {}, // card key -> { "Done when" line: true }
		labels: s.labels || {}, // card key or job id -> [label]; backlog cards keep theirs on the card
		templates: s.templates || null, // null until the first read seeds the built-ins (lib/templates.js)
	};
}
function save(s) {
	fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
	const tmp = FILE + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
	fs.renameSync(tmp, FILE);
}
function mutate(fn) {
	const s = load();
	const out = fn(s);
	save(s);
	return out;
}

module.exports = {
	DIR,
	secureDir,
	load,
	addCard: (c) =>
		mutate((s) => {
			const card = { id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), jobId: null, ...c };
			s.cards.push(card);
			return card;
		}),
	removeCard: (id) => mutate((s) => (s.cards = s.cards.filter((c) => c.id !== id))),
	// A started card hands its spec to the session (keyed by job id) and leaves the backlog list
	// once `claude agents` lists that job.
	markStarted: (id, jobId) =>
		mutate((s) => {
			const c = s.cards.find((x) => x.id === id);
			if (!c) return;
			c.jobId = jobId;
			c.startedAt = new Date().toISOString();
			s.specs[jobId] = c.spec;
			if (c.labels && c.labels.length) s.labels[jobId] = c.labels;
			if (s.checks['card:' + id]) s.checks[jobId] = s.checks['card:' + id];
		}),
	setSpec: (key, spec) =>
		mutate((s) => {
			if (key.startsWith('card:')) {
				const c = s.cards.find((x) => 'card:' + x.id === key);
				if (c) c.spec = spec;
			} else s.specs[key] = spec;
		}),
	// jobId: a session started from a backlog card got its labels under the job id; the card key replaces them.
	setLabels: (key, labels, jobId) =>
		mutate((s) => {
			if (key.startsWith('card:')) {
				const c = s.cards.find((x) => 'card:' + x.id === key);
				if (c) c.labels = labels;
				return;
			}
			if (jobId && jobId !== key) delete s.labels[jobId];
			if (labels.length) s.labels[key] = labels;
			else delete s.labels[key];
		}),
	/** Phase 2b: hosted-session facts on a board card (hosted, runCwd, worktree, startedAt). */
	patchCard: (id, patch) =>
		mutate((s) => {
			const c = s.cards.find((x) => x.id === id);
			if (c) Object.assign(c, patch);
			return c || null;
		}),
	setCheck: (key, item, on) =>
		mutate((s) => {
			const m = (s.checks[key] = s.checks[key] || {});
			if (on) m[item] = true;
			else delete m[item];
			if (!Object.keys(m).length) delete s.checks[key];
		}),
	dismiss: (id) => mutate((s) => (s.dismissed[id] = new Date().toISOString())),
	setTemplates: (fn) =>
		mutate((s) => {
			s.templates = fn(s.templates || []);
			return s.templates;
		}),
	setSettings: (patch) => mutate((s) => (s.settings = { ...s.settings, ...patch })),
	setArchived: (key, on) =>
		mutate((s) => {
			if (on) s.archived[key] = new Date().toISOString();
			else delete s.archived[key];
		}),
};
