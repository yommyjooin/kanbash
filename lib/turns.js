// Turn watcher (plan changes-view P2, decision S1): every second, reads what live sessions appended to their
// transcripts; a new user prompt snapshots the session's folder, so "last turn" can diff from it. Runs in the
// server, not the browser: the board page polls only while it is open.
'use strict';
const fs = require('fs');
const path = require('path');
const { snapshot } = require('./snapshot');
const { DIR } = require('./store');

const FILE = path.join(DIR, 'turns.json');
const TICK_MS = 1000;
const FIRST_READ = 4 * 1024 * 1024; // first sight: only the tail is read; long turns can push the prompt far back
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// card key -> { at (prompt time), tree, takenAt, late, cwd, edited: [absolute paths] }
let turns = {};
try {
	turns = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch {}
let dirty = false;
function save() {
	if (!dirty) return;
	dirty = false;
	try {
		fs.writeFileSync(FILE, JSON.stringify(turns), { mode: 0o600 });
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

const readers = new Map(); // transcript -> { offset, rest }
const chains = new Map(); // cwd -> promise, so snapshots of one folder run one at a time

function startTurn(card, at, late) {
	const key = card.key;
	const prev = chains.get(card.cwd) || Promise.resolve();
	const next = prev
		.then(() => snapshot(card.cwd))
		.then((tree) => {
			turns[key] = { at, tree, takenAt: new Date().toISOString(), late, cwd: card.cwd, edited: [] };
			dirty = true;
		})
		.catch(() => {}); // not a git folder, or git failed: no baseline for this turn
	chains.set(card.cwd, next);
	return next;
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

/** Starts the watcher. cards() returns the board's current cards. */
function start(cards) {
	setInterval(() => {
		for (const c of cards()) {
			if (!c.transcript || !c.cwd || !c.key) continue;
			const active = c.agent === 'codex' ? c.column !== 'done' : c.live === true;
			if (active) readNew(c);
		}
		save();
	}, TICK_MS).unref();
}

/** The latest turn of a card, or null when the board never saw it start. */
function latest(key) {
	return turns[key] || null;
}

module.exports = { start, latest };
