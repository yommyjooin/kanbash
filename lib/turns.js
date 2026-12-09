// Turn watcher (plan changes-view P2, decision S1): every second, reads what live sessions appended to their
// transcripts; a new user prompt snapshots the session's folder, so "last turn" can diff from it. Runs in the
// server, not the browser: the board page polls only while it is open.
'use strict';
const fs = require('fs');
const path = require('path');
const snap = require('./snapshot');
const { reposOf, topOf } = require('./changes');
const { DIR, writeAtomic } = require('./store');

const FILE = path.join(DIR, 'turns.json');
const TICK_MS = 1000;
const FIRST_READ = 4 * 1024 * 1024; // first sight: only the tail is read; long turns can push the prompt far back
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// card key -> { at (prompt time), trees: { repoTop: { tree, late, takenAt } }, edited: [absolute paths] }
// One snapshot per repository the session works in (plan P2b).
let turns = {};
// turns.json could not be read at start: its turns may still use snapshots, so no sweep deletes any until the next
// start (CR-13). The user can put the .corrupt file back while the board is stopped.
let lost = false;
let frozen = false; // the bad file could not be set aside: never save over it
/** Reads turns.json. A file that cannot be read is set aside as turns.json.corrupt-<ms>, never saved over. */
function load() {
	let bad = null;
	try {
		turns = JSON.parse(fs.readFileSync(FILE, 'utf8'));
		if (!turns || typeof turns !== 'object' || Array.isArray(turns)) bad = 'not a JSON object';
	} catch (e) {
		if (e.code !== 'ENOENT') bad = e.message;
	}
	if (bad) {
		turns = {};
		lost = true;
		const aside = `${FILE}.corrupt-${Date.now()}`;
		try {
			fs.renameSync(FILE, aside);
		} catch {
			frozen = true;
		}
		console.error(`turns.json could not be read (${bad}); kept as ${aside}, snapshots are kept until the next start`);
	}
	for (const t of Object.values(turns)) {
		if (!t || typeof t !== 'object') continue;
		// Older format: one tree for the card's folder.
		if (t.tree && !t.trees) Object.assign(t, { trees: { [t.cwd]: { tree: t.tree, late: !!t.late, takenAt: t.takenAt } } });
		delete t.tree;
	}
}
let dirty = false;
function save() {
	if (!dirty || frozen) return;
	dirty = false;
	try {
		// Temp file and rename: a crash mid-write never leaves a cut turns.json (CR-13).
		writeAtomic(FILE, JSON.stringify(turns));
	} catch {}
}

/** A record is a user prompt (not a tool result, not a system/notification block). Returns its time or null. */
function promptAt(agent, r) {
	if (agent === 'codex') return r.type === 'event_msg' && r.payload && r.payload.type === 'user_message' ? r.timestamp : null;
	if (r.type !== 'user' || r.isSidechain) return null;
	const c = r.message && r.message.content;
	const typed = typeof c === 'string' ? !c.startsWith('<') : Array.isArray(c) && !c.some((x) => x.type === 'tool_result') && c.some((x) => x.type === 'text' && !String(x.text).startsWith('<'));
	return typed ? r.timestamp : null;
}
/** Tool calls in a record: [{ name, file }] (Claude only; Codex patches are not read yet). */
function toolsOf(agent, r) {
	if (agent === 'codex' || r.type !== 'assistant' || r.isSidechain) return [];
	const c = r.message && r.message.content;
	return Array.isArray(c) ? c.filter((x) => x.type === 'tool_use').map((x) => ({ name: x.name, file: x.input && x.input.file_path })) : [];
}

const readers = new Map(); // transcript -> { offset, rest }; transcripts no board card shows are dropped (CR-17)
const chains = new Map(); // repo -> promise, so snapshots of one repository run one at a time

/** Snapshots one repository into a turn; resolves when done (a failure leaves that repository without a baseline). */
function snapRepo(turn, top, late) {
	const prev = chains.get(top) || Promise.resolve();
	const next = prev
		.then(() => snap.snapshot(top))
		.then(({ tree, gen }) => {
			turn.trees[top] = { tree, gen, late, takenAt: new Date().toISOString() };
			dirty = true;
		})
		.catch(() => {})
		.then(() => chains.get(top) === next && chains.delete(top));
	chains.set(top, next);
	return next;
}
/** The repositories to snapshot for a card: known ones, else its own folder while its repository is resolving. */
function topsOf(card) {
	const tops = reposOf(card).map((r) => r.top);
	return tops.length ? tops : card.cwd ? [card.cwd] : [];
}

function startTurn(card, at, late) {
	const turn = { at, agent: card.agent || 'claude', trees: {}, edited: [] };
	return Promise.all(topsOf(card).map((top) => snapRepo(turn, top, late))).then(() => {
		turns[card.key] = turn;
		dirty = true;
	});
}

function readNew(card) {
	let size;
	try {
		size = fs.statSync(card.transcript).size;
	} catch {
		return;
	}
	let rd = readers.get(card.transcript);
	const midLine = !rd && size > FIRST_READ; // a tail read starts inside a line
	if (!rd) readers.set(card.transcript, (rd = { offset: Math.max(0, size - FIRST_READ), rest: '' }));
	if (size < rd.offset) Object.assign(rd, { offset: 0, rest: '' });
	if (size === rd.offset) return;
	let chunk;
	try {
		const fd = fs.openSync(card.transcript, 'r');
		const buf = Buffer.alloc(size - rd.offset);
		fs.readSync(fd, buf, 0, buf.length, rd.offset);
		fs.closeSync(fd);
		chunk = buf.toString('utf8');
	} catch {
		return;
	}
	rd.offset = size;
	const lines = (rd.rest + chunk).split('\n');
	rd.rest = lines.pop();
	if (midLine) lines.shift();
	// Find the last prompt in this chunk and whether the agent already acted after it.
	let lastPrompt = null;
	let actedAfter = false;
	const edited = [];
	for (const l of lines) {
		let r;
		try {
			r = JSON.parse(l);
		} catch {
			continue;
		}
		const at = promptAt(card.agent, r);
		if (at) {
			lastPrompt = at;
			actedAfter = false;
			edited.length = 0;
			continue;
		}
		for (const t of toolsOf(card.agent, r)) {
			actedAfter = true;
			if (EDIT_TOOLS.has(t.name) && t.file) edited.push(t.file);
		}
	}
	const known = turns[card.key];
	if (lastPrompt && (!known || lastPrompt > known.at)) {
		// A first read of an old transcript is late by definition when the agent already acted after the prompt.
		startTurn(card, lastPrompt, actedAfter).then(() => {
			const t = turns[card.key];
			if (t && t.at === lastPrompt) t.edited.push(...edited);
		});
	} else if (known && edited.length) {
		for (const f of edited) if (!known.edited.includes(f)) known.edited.push(f);
		dirty = true;
	}
}

/** Starts the watcher. cards() returns the board's current cards; failed() the agents whose source failed in that build. */
function start(cards, failed = () => []) {
	load(); // here, not at require: only the board that holds the lock may set a file aside (CR-02)
	setInterval(() => {
		const shown = new Set();
		for (const c of cards()) {
			if (c.transcript) shown.add(c.transcript);
			if (!c.transcript || !c.cwd || !c.key) continue;
			const active = c.agent === 'codex' ? c.column !== 'done' : c.live === true;
			if (!active) continue;
			readNew(c);
			// A repository the session reached after the prompt gets its baseline now, marked late.
			const t = turns[c.key];
			if (t) for (const r of reposOf(c)) if (!t.trees[r.top] && !pending.has(c.key + r.top)) {
				pending.add(c.key + r.top);
				snapRepo(t, r.top, true).then(() => pending.delete(c.key + r.top));
			}
		}
		for (const f of readers.keys()) if (!shown.has(f)) readers.delete(f);
		save();
	}, TICK_MS).unref();
	// First sweep once the board has had time to build; then every hour.
	setTimeout(() => sweep(cards(), failed()), 60 * 1000).unref();
	setInterval(() => sweep(cards(), failed()), SWEEP_MS).unref();
}

const pending = new Set();

// Storage upkeep (plan P6): turns expire, then generations no turn uses are deleted.
const TURN_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const SWEEP_MS = 3600 * 1000;
// The agent of a turn; turns saved before it was recorded: from the card key's prefix (`codex:…`), else Claude.
const agentOfTurn = (k, t) => t.agent || (/^(codex|opencode|antigravity):/.exec(k) || [])[1] || 'claude';
/**
 * Drops turns of sessions gone from the board, and turns older than 7 days. Needs a built board. A session of an agent
 * whose source failed in that build (`failed`) is not gone: only its age counts (CR-28).
 */
function expire(cards, failed = []) {
	if (!cards.length) return; // the board is not built yet: an empty list is not "every session is gone"
	const keys = new Set(cards.map((c) => c.key));
	const down = new Set(failed);
	for (const [k, t] of Object.entries(turns)) {
		const gone = !keys.has(k) && !down.has(agentOfTurn(k, t));
		if (gone || Date.now() - new Date(t.at).getTime() > TURN_MAX_AGE_MS) {
			delete turns[k];
			dirty = true;
		}
	}
	save();
}
function sweep(cards, failed = []) {
	if (lost) return { removed: [] };
	expire(cards, failed);
	const live = new Set();
	let legacy = false;
	for (const t of Object.values(turns))
		for (const e of Object.values(t.trees || {})) {
			if (e.gen) live.add(e.gen);
			else legacy = true;
		}
	return snap.sweep(live, legacy);
}
/** Forgets every turn and deletes every snapshot (Settings → "Clear last-turn baselines"). */
function clear() {
	turns = {};
	lost = false; // nothing is left to keep
	dirty = true;
	save();
	snap.clear();
}

/** The latest turn of a card in one repository: { at, tree, late, edited }, or null without a baseline there. */
function forRepo(key, top) {
	const t = turns[key];
	if (!t) return null;
	// Older entries are keyed by the card's folder, which may be inside the repository.
	const e = t.trees[top] || Object.entries(t.trees).find(([k]) => topOf(k) === top)?.[1];
	return e ? { at: t.at, tree: e.tree, late: e.late, edited: t.edited } : null;
}

module.exports = { start, forRepo, sweep, clear, expire };
