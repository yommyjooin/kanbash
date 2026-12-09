// Codex sessions, observed (plan docs/plans/multi-agent.md, Phase 1). Read-only.
// Source: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl (CODEX_HOME defaults to ~/.codex). The format is not
// officially documented (seen with Codex Desktop 0.142): a `session_meta` line (id, cwd, git, originator), then
// `event_msg` records `task_started` / `task_complete` / `turn_aborted` / `user_message` / `agent_message` and
// `turn_context`.
// Every field is read defensively: a format change shows as missing data, not a crash.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { HOME, ENV, IS_WIN, splitWorktree, resolveCli, cliCommand } = require('../platform');
const touched = require('../touched');

const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
const SESSIONS = path.join(CODEX_HOME, 'sessions');
const MAX_AGE_DAYS = Number(process.env.CLAUDE_BOARD_CODEX_DAYS) || 30; // older sessions are history, not board work
const MAX_SESSIONS = 60;
const STALE_MS = 20 * 60 * 1000; // an open turn with no write for this long is not "working"
const IDLE_MS = 2 * 60 * 60 * 1000; // a finished turn this recent shows as idle, older as ended
const { prLinks } = require('../prlinks');
const { readLines } = require('../lines');
const { lastLine } = require('../markers');

const CODEX_BIN = resolveCli('codex', 'CLAUDE_BOARD_CODEX');

/**
 * Where a Codex session runs, from `session_meta.originator` + `source`: desktop | exec | ide | cli | other.
 * Seen: "Codex Desktop"/"vscode" (Desktop app, 0.142), "codex_exec"/"exec" (`codex exec`, 0.174). The interactive
 * CLI ("codex_cli_rs"/"cli") and IDE-extension values are from Codex's source names, not yet seen here (spike D-1).
 */
function originOf(originator, source) {
	const o = String(originator || '');
	const s = typeof source === 'string' ? source : '';
	if (/desktop/i.test(o)) return 'desktop';
	if (s === 'exec' || /exec/i.test(o)) return 'exec';
	if (/vscode|jetbrains|ide|extension/i.test(o) || s === 'vscode') return 'ide';
	if (/cli/i.test(o) || s === 'cli') return 'cli';
	return 'other';
}

function detect() {
	return fs.existsSync(SESSIONS);
}

function safeReaddir(d) {
	try {
		return fs.readdirSync(d);
	} catch {
		return [];
	}
}

/** Rollout files of the last MAX_AGE_DAYS, newest first. Walks YYYY/MM/DD folders newest first and stops early. */
function recentFiles() {
	const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
	const out = [];
	const desc = (d) => safeReaddir(d).filter((x) => /^\d+$/.test(x)).sort().reverse();
	for (const y of desc(SESSIONS)) {
		for (const m of desc(path.join(SESSIONS, y))) {
			for (const d of desc(path.join(SESSIONS, y, m))) {
				if (Date.UTC(+y, +m - 1, +d) + 86400000 < cutoff) return out;
				const dir = path.join(SESSIONS, y, m, d);
				for (const f of safeReaddir(dir)) {
					if (!/^rollout-.*\.jsonl$/.test(f)) continue;
					const file = path.join(dir, f);
					try {
						const st = fs.statSync(file);
						if (st.mtimeMs >= cutoff) out.push({ file, mtime: st.mtimeMs, size: st.size });
					} catch {}
				}
				if (out.length >= MAX_SESSIONS * 2) return out;
			}
		}
	}
	return out;
}

// file -> parse state; reads only the bytes appended since the last poll. listCards drops rollouts it no longer
// lists (CR-17).
const parsed = new Map();
const MAX_LINKS = 50; // the card shows the last 5
function emptyState() {
	return { offset: 0, meta: null, firstUser: null, lastUser: null, lastAgent: null, lastAt: null, turns: [], model: null, links: new Set(), touched: new Map() };
}
function textOf(v) {
	if (typeof v === 'string') return v;
	if (Array.isArray(v)) return v.map((x) => (x && (x.text || x.content)) || '').join('');
	return '';
}
// Codex Desktop puts attached files first: "# Files mentioned by the user: … ## My request for Codex:\n<request>".
function requestOf(text) {
	const i = text.indexOf('## My request for Codex:');
	return i >= 0 ? text.slice(i + '## My request for Codex:'.length).trim() : text;
}
function ingest(st, rec) {
	const p = rec.payload || {};
	if (rec.timestamp) st.lastAt = rec.timestamp;
	if (rec.type === 'session_meta' && !st.meta) st.meta = p;
	else if (rec.type === 'turn_context' && p.model) st.model = p.model;
	// Where the session worked (plan changes-view P2b): a command's workdir is a visit, a patch's files are edits.
	else if (rec.type === 'response_item' && p.type === 'function_call') {
		try {
			const a = JSON.parse(p.arguments || '{}');
			if (a.workdir) touched.note(st.touched, a.workdir, false, rec.timestamp);
		} catch {}
	} else if (rec.type === 'event_msg' && p.type === 'patch_apply_end' && p.changes) {
		for (const f of Object.keys(p.changes)) touched.note(st.touched, f, true, rec.timestamp);
	}
	else if (rec.type === 'event_msg') {
		if (p.type === 'task_started') st.turns.push({ id: p.turn_id, startedAt: rec.timestamp, completedAt: null, prompt: null, ms: null });
		else if (p.type === 'task_complete') {
			const turn = st.turns.find((t) => t.id === p.turn_id) || st.turns[st.turns.length - 1];
			if (turn) Object.assign(turn, { completedAt: rec.timestamp, ms: p.duration_ms || null });
			if (p.last_agent_message) st.lastAgent = { text: textOf(p.last_agent_message), at: rec.timestamp };
		} else if (p.type === 'turn_aborted') {
			// An interrupted turn (Esc, a new prompt) ends here; Codex writes no task_complete for it (CR-29).
			const turn = (p.turn_id && st.turns.find((t) => t.id === p.turn_id)) || st.turns[st.turns.length - 1];
			if (turn && !turn.completedAt) Object.assign(turn, { completedAt: rec.timestamp, aborted: p.reason || 'aborted' });
		} else if (p.type === 'user_message') {
			const text = requestOf(textOf(p.message));
			if (!st.firstUser) st.firstUser = text;
			st.lastUser = { text, at: rec.timestamp };
			const turn = st.turns[st.turns.length - 1];
			if (turn && !turn.prompt) turn.prompt = text;
		} else if (p.type === 'agent_message') {
			const text = textOf(p.message);
			st.lastAgent = { text, at: rec.timestamp };
			for (const u of prLinks(text)) {
				st.links.add(u);
				if (st.links.size > MAX_LINKS) st.links.delete(st.links.values().next().value);
			}
		}
	}
	if (st.turns.length > 200) st.turns.splice(0, st.turns.length - 200);
}
function parse(file, size) {
	let st = parsed.get(file);
	if (!st || size < st.offset) st = emptyState();
	parsed.set(file, st);
	if (size > st.offset) {
		// Chunked (CR-15); a line still being written stays after the offset until its newline arrives.
		st.offset = readLines(file, st.offset, size, (l) => {
			if (!l) return;
			try {
				ingest(st, JSON.parse(l));
			} catch {}
		});
	}
	return st;
}

const clip = (s, n) => {
	const t = String(s || '').replace(/\s+/g, ' ').trim();
	return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

function toCard(f, st) {
	const meta = st.meta;
	const id = meta.id || meta.session_id;
	const open = st.turns.length && !st.turns[st.turns.length - 1].completedAt;
	const sinceWrite = Date.now() - f.mtime;
	const working = open && sinceWrite < STALE_MS;
	const lastText = st.lastAgent ? st.lastAgent.text : null;
	const answered = st.lastUser && st.lastAgent && Date.parse(st.lastUser.at) > Date.parse(st.lastAgent.at); // CR-30
	const needsText = !working && !answered && lastLine(lastText, 'needs input:');
	const resultLine = lastLine(lastText, 'result:');
	const restColumn = working ? 'working' : sinceWrite < IDLE_MS ? 'idle' : 'done'; // without In Review items (CR-34)
	const column = needsText ? 'needs' : restColumn;
	const wt = splitWorktree(meta.cwd);
	const repo = wt ? wt.repo : meta.cwd;
	const git = meta.git || {};
	const title = clip(st.firstUser, 80) || 'Codex session';
	return {
		key: 'codex:' + id,
		agent: 'codex',
		kind: 'observed',
		origin: originOf(meta.originator, meta.source),
		originator: meta.originator || null, // raw: 'Codex Desktop', 'codex_cli_rs', … (Phase 1b shows it as is)
		source: typeof meta.source === 'string' ? meta.source : null,
		version: meta.cli_version || null,
		jobId: null,
		sessionId: id,
		pid: null,
		live: null, // Codex does not say whether a window still holds the session
		resumable: !!CODEX_BIN,
		name: title,
		title,
		cwd: meta.cwd || null,
		branch: git.branch || null,
		model: st.model,
		state: column === 'done' ? 'ended' : column,
		status: null,
		column,
		restColumn,
		startedAt: meta.timestamp || null,
		updatedAt: st.lastAt || new Date(f.mtime).toISOString(),
		intent: st.firstUser ? st.firstUser.slice(0, 2000) : null,
		lastPrompt: st.lastUser ? st.lastUser.text.slice(0, 1500) : null,
		detail: null,
		lastText: lastText ? lastText.slice(-1200) : null,
		result: resultLine,
		failed: null,
		needs: needsText ? [{ kind: 'input', text: needsText }] : [],
		tasks: [],
		progress: null,
		subagents: { total: 0, running: 0, failed: 0, stopped: 0, done: 0, active: [] },
		worktree: wt ? { name: wt.name, path: meta.cwd, originalCwd: null } : null,
		repo,
		repoName: repo ? path.basename(repo) : null,
		messages: { subagent: 0, session: 0 },
		links: [...st.links].slice(-5),
		touchedPaths: touched.list(st.touched),
		transcript: f.file,
	};
}

const badFiles = new Set(); // rollouts already named in the log
/** Cards for Codex sessions of the last 30 days (at most 60), newest first. */
function listCards() {
	if (!detect()) return [];
	const files = recentFiles()
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, MAX_SESSIONS);
	const cards = [];
	for (const f of files) {
		try {
			const st = parse(f.file, f.size);
			if (st.meta && (st.meta.id || st.meta.session_id)) cards.push(toCard(f, st));
		} catch (e) {
			// One unreadable rollout is left out, not every Codex card (CR-15).
			if (!badFiles.has(f.file)) (badFiles.add(f.file), console.error(`codex card ${f.file}:`, e.message));
		}
	}
	const listed = new Set(files.map((f) => f.file));
	for (const k of parsed.keys()) if (!listed.has(k)) parsed.delete(k);
	return cards;
}

/** Drawer data: turns as the timeline; Codex has no task list, subagents or session messages here. */
function detail(card) {
	const st = parsed.get(card.transcript);
	const turns = st ? st.turns.slice(-25).reverse() : [];
	return {
		timeline: turns.map((t) => ({
			at: t.completedAt || t.startedAt,
			state: t.aborted ? 'turn aborted' : t.completedAt ? 'turn done' : 'turn running',
			detail: [t.ms ? `${Math.round(t.ms / 1000)} s` : '', clip(t.prompt, 140)].filter(Boolean).join(' · '),
		})),
		tasks: [],
		subagentList: [],
		messageList: [],
	};
}

function digest(card) {
	return [
		`Codex session: ${card.name}`,
		`Folder: ${card.cwd}`,
		card.branch ? `Branch: ${card.branch}` : '',
		`State: ${card.state}`,
		`First request:\n${(card.intent || '').slice(0, 2500)}`,
		card.lastPrompt ? `Latest user message:\n${card.lastPrompt}` : '',
		card.lastText ? `Latest assistant message:\n${card.lastText}` : '',
	]
		.filter(Boolean)
		.join('\n\n');
}

/** [file, args] to continue the session in a terminal, or null without the Codex CLI. */
function resumeCommand(card) {
	return CODEX_BIN ? cliCommand(CODEX_BIN, ['resume', card.sessionId]) : null;
}

/**
 * Who writes a Codex thread now (Phase 2b ownership). Codex holds `thread-writer-locks/<id>.lock` open while a
 * process writes the thread and deletes it on exit (spike 2026-12-08). Returns { pid, command } for the holder, null
 * when no one writes, or { pid: null, unknown: true } when the board cannot tell: no lock folder (a Codex that does
 * not keep these locks), Windows, or lsof missing or failing. "Cannot tell" asks for the same confirm as a holder
 * (review R15): a check that cannot run must not read as "nobody writes".
 */
function writer(id) {
	const dir = path.join(CODEX_HOME, 'thread-writer-locks');
	const file = path.join(dir, `${id}.lock`);
	if (!/^[\w-]{8,64}$/.test(String(id))) return Promise.resolve(null);
	if (!fs.existsSync(dir) || IS_WIN) return Promise.resolve({ pid: null, unknown: true });
	if (!fs.existsSync(file)) return Promise.resolve(null);
	return new Promise((resolve) =>
		execFile('lsof', ['-Fpc', file], { env: ENV, timeout: 5000 }, (err, out) => {
			const pid = /^p(\d+)$/m.exec(out || '');
			const cmd = /^c(.+)$/m.exec(out || '');
			if (pid) return resolve({ pid: Number(pid[1]), command: cmd ? cmd[1] : null });
			// lsof exits 1 with no output when no process has the file open: a stale lock, nobody writes.
			resolve(err && err.code === 1 && !out ? null : { pid: null, unknown: true });
		}),
	);
}

/**
 * The threads whose writer locks one process holds (Phase 4 identity, ADR 0003): [ids], or null when the board
 * cannot ask (Windows, no lsof). The caller picks the process: the nearest `codex` above the MCP server (review R7).
 */
function locksHeld(pid) {
	if (IS_WIN) return Promise.resolve(null);
	let dir = path.join(CODEX_HOME, 'thread-writer-locks');
	try {
		dir = fs.realpathSync.native(dir); // lsof prints real paths (macOS: /private/var/…)
	} catch {
		return Promise.resolve([]);
	}
	return new Promise((resolve) =>
		execFile('lsof', ['-a', '-p', String(Number(pid)), '-Fn'], { env: ENV, timeout: 5000 }, (err, out) => {
			if (err && err.code === 'ENOENT') return resolve(null);
			const ids = new Set();
			for (const line of String(out || '').split('\n')) {
				const m = line.startsWith('n') && path.dirname(line.slice(1)) === dir && /^([\w-]{8,64})\.lock$/.exec(path.basename(line));
				if (m) ids.add(m[1]);
			}
			resolve([...ids]);
		}),
	);
}

/** Model slugs from Codex's own cache (models_cache.json), for the new-task form's suggestions; [] when absent. */
let modelsMemo = { mtime: 0, list: [] };
function models() {
	const file = path.join(CODEX_HOME, 'models_cache.json');
	try {
		const m = fs.statSync(file).mtimeMs;
		if (m !== modelsMemo.mtime) {
			const j = JSON.parse(fs.readFileSync(file, 'utf8'));
			const list = (Array.isArray(j.models) ? j.models : []).filter((x) => x && x.visibility !== 'hide').map((x) => x.slug).filter((x) => typeof x === 'string' && /^[\w.-]{1,40}$/.test(x));
			modelsMemo = { mtime: m, list: list.slice(0, 16) };
		}
	} catch {
		modelsMemo = { mtime: 0, list: [] };
	}
	return modelsMemo.list;
}

module.exports = { id: 'codex', label: 'Codex', models, writer, locksHeld, detect, originOf, listCards, detail, digest, resumeCommand, CODEX_HOME, CODEX_BIN };
