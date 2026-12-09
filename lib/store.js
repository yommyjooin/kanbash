// The board's own state: card specs, backlog cards, dismissed inbox items, archived cards.
// Lives outside ~/.claude so the board never writes into Claude Code's files.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DIR = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const FILE = path.join(DIR, 'board.json');
const RUNS_MAX = 200; // ADR 0004 A5
const PRUNE_DAYS = 30; // per-card entries of a card off the board this long go (CR-14)
const PRUNE_EVERY_MS = 24 * 3600 * 1000;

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

/**
 * Sets a board.json that is not valid JSON aside as board.json.corrupt-<ms> and logs one line (CR-01). The board
 * then starts empty and its next save writes a new board.json; the old bytes stay in the .corrupt file. A file that
 * cannot be set aside throws, so no save ever replaces it.
 */
function setAside(why) {
	const aside = `${FILE}.corrupt-${Date.now()}`;
	try {
		fs.renameSync(FILE, aside);
	} catch (e) {
		throw Object.assign(new Error(`${FILE} is not valid (${why}) and could not be set aside (${e.message}); the board does not write it`), { code: 'store-corrupt' });
	}
	console.error(`board.json could not be read (${why}); kept as ${aside}, the board starts empty`);
}

function load() {
	let s = {};
	let text = null;
	try {
		text = fs.readFileSync(FILE, 'utf8');
	} catch (e) {
		// Only a missing file is an empty board. Another read error (EACCES, EMFILE) may pass: never save over the file.
		if (e.code !== 'ENOENT') throw Object.assign(new Error(`${FILE} could not be read (${e.code || e.message}); the board does not write it`), { code: 'store-unreadable' });
	}
	if (text !== null) {
		let bad = null;
		try {
			s = JSON.parse(text);
		} catch (e) {
			bad = e.message;
		}
		if (!bad && (!s || typeof s !== 'object' || Array.isArray(s))) bad = 'not a JSON object';
		if (bad) {
			setAside(bad);
			s = {};
		}
	}
	return {
		specs: s.specs || {},
		cards: s.cards || [],
		dismissed: s.dismissed || {},
		archived: s.archived || {},
		settings: s.settings || {},
		checks: s.checks || {}, // card key -> { "Done when" line: true }
		labels: s.labels || {}, // card key or job id -> [label]; backlog cards keep theirs on the card
		templates: s.templates || null, // null until the first read seeds the built-ins (lib/templates.js)
		// ADR 0004: the switch, repository scripts by root, allowed command hashes; the last runs; per task the last result handled.
		automations: { enabled: false, repos: {}, allowed: [], ...(s.automations || {}) },
		runs: s.runs || [],
		autoSeen: s.autoSeen || {},
		goneSince: s.goneSince || {}, // card key -> when a prune first saw it off the board (CR-14)
		prunedAt: s.prunedAt || null,
	};
}

/** The colon-ended prefixes of an item id (`<card key>:result:<hash>` → `<card key>`, …); card keys may hold ':'. */
function* prefixes(id) {
	for (let i = id.indexOf(':'); i > 0; i = id.indexOf(':', i + 1)) yield id.slice(0, i);
}

/**
 * Daily upkeep (CR-14). alive: every key the board shows now (card keys, job ids, session ids, backlog `card:<id>`).
 * - specs, labels, checks, archived: a key off the board for PRUNE_DAYS goes (goneSince starts the clock).
 * - dismissed: an item older than PRUNE_DAYS goes when no key on the board owns it.
 * - autoSeen: an entry whose backlog card no longer exists goes.
 * Runs at most once a day unless force. Returns the number of entries removed, or null when it did not run.
 */
let nextPrune = 0; // no board.json read on builds between daily prunes
function prune(alive, force = false) {
	const now = Date.now();
	if (!force && now < nextPrune) return null;
	const s = load();
	if (!force && s.prunedAt && now - Date.parse(s.prunedAt) < PRUNE_EVERY_MS) return (nextPrune = Date.parse(s.prunedAt) + PRUNE_EVERY_MS), null;
	nextPrune = now + PRUNE_EVERY_MS;
	const cutoff = now - PRUNE_DAYS * 86400000;
	let removed = 0;
	const keys = new Set([...Object.keys(s.specs), ...Object.keys(s.labels), ...Object.keys(s.checks), ...Object.keys(s.archived), ...Object.keys(s.goneSince)]);
	for (const k of keys) {
		if (alive.has(k)) {
			delete s.goneSince[k];
			continue;
		}
		if (!s.goneSince[k]) s.goneSince[k] = new Date(now).toISOString();
		if (Date.parse(s.goneSince[k]) > cutoff) continue;
		for (const m of [s.specs, s.labels, s.checks, s.archived]) if (k in m) (delete m[k], removed++);
		delete s.goneSince[k];
	}
	for (const [id, at] of Object.entries(s.dismissed)) {
		if (!(Date.parse(at) < cutoff) || [...prefixes(id)].some((k) => alive.has(k))) continue;
		delete s.dismissed[id];
		removed++;
	}
	const ids = new Set(s.cards.map((c) => c.id));
	for (const id of Object.keys(s.autoSeen)) if (!ids.has(id)) (delete s.autoSeen[id], removed++);
	s.prunedAt = new Date(now).toISOString();
	save(s);
	return removed;
}
/**
 * Writes a file whole or not at all: a temp file per process (two processes never share one), flushed to disk,
 * then renamed over the target (CR-01, CR-02).
 */
function writeAtomic(file, text, mode = 0o600) {
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		const fd = fs.openSync(tmp, 'w', mode);
		try {
			fs.writeFileSync(fd, text);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, file);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}
function save(s) {
	fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
	writeAtomic(FILE, JSON.stringify(s, null, 2));
}
const listeners = new Set();
function mutate(fn) {
	const s = load();
	const out = fn(s);
	save(s);
	for (const f of listeners) f();
	return out;
}
/** Calls fn after every saved change (the board's cache must not serve the state from before it, CR-19). */
const onChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));

module.exports = {
	DIR,
	secureDir,
	load,
	writeAtomic,
	onChange,
	prune,
	prefixes,
	addCard: (c) =>
		mutate((s) => {
			const card = { id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), jobId: null, ...c };
			s.cards.push(card);
			return card;
		}),
	// The card's own entries go with it; those under its job id stay while that session may be on the board (CR-14).
	removeCard: (id) =>
		mutate((s) => {
			s.cards = s.cards.filter((c) => c.id !== id);
			for (const m of [s.specs, s.labels, s.checks]) delete m['card:' + id];
			delete s.autoSeen[id];
		}),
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
	setAutomations: (fn) =>
		mutate((s) => {
			s.automations = fn(s.automations);
			return s.automations;
		}),
	/** Adds or replaces one run; keeps the last RUNS_MAX. Returns the ids of the runs that dropped out. */
	saveRun: (run) =>
		mutate((s) => {
			const list = s.runs.filter((x) => x.id !== run.id);
			list.push(run);
			const dropped = list.slice(0, Math.max(0, list.length - RUNS_MAX)).map((x) => x.id);
			s.runs = list.slice(-RUNS_MAX);
			return dropped;
		}),
	patchRun: (id, patch) =>
		mutate((s) => {
			const r = s.runs.find((x) => x.id === id);
			if (r) Object.assign(r, patch);
			return r || null;
		}),
	setAutoSeen: (id, value) => mutate((s) => (s.autoSeen[id] = value)),
	setSettings: (patch) => mutate((s) => (s.settings = { ...s.settings, ...patch })),
	setArchived: (key, on) =>
		mutate((s) => {
			if (on) s.archived[key] = new Date().toISOString();
			else delete s.archived[key];
		}),
};
