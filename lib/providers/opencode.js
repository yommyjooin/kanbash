// opencode sessions, observed (plan docs/plans/multi-agent.md, Phase 5, spike D-9). Read-only.
// Source: opencode's SQLite file <data>/opencode.db (<data> = $XDG_DATA_HOME/opencode or ~/.local/share/opencode;
// OPENCODE_DB names another file). Checked with opencode 2.4.6 (2026-12-09):
// - `session_v2`: id `ses_…`, directory, title, version, model (JSON), time_* in ms. A running session has time_busy
//   set and time_idle NULL; a finished one has time_idle and idle_outcome.
// - `session_message`: type `user` (data.text), `assistant` (data.model, finish), `idle` (data.outcome), by seq.
// - `session_part`: the answer text, type `text`, data.text, by ordinal.
// - Every run goes through a shared background server; <state>/opencode/service.json names its pid.
// The file is in WAL mode and opencode writes it while the board reads: the board only opens it read-only, with the
// system sqlite3 (-readonly) or node:sqlite (readOnly). Every field is read defensively.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { HOME, ENV, splitWorktree, resolveCli, cliCommand, findOnPath } = require('../platform');
const { prLinks } = require('../prlinks');

const DATA = path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'opencode');
const STATE = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state'), 'opencode');
const DB = process.env.OPENCODE_DB ? path.resolve(DATA, process.env.OPENCODE_DB) : path.join(DATA, 'opencode.db');
const MAX_AGE_DAYS = Number(process.env.CLAUDE_BOARD_CODEX_DAYS) || 30; // same window as Codex
const MAX_SESSIONS = 60;
const IDLE_MS = 2 * 60 * 60 * 1000; // a finished session this recent shows as idle, older as ended
const ORPHAN_MS = 2 * 60 * 1000; // "busy" with no live server and no write for this long: the run died

const OPENCODE_BIN = resolveCli('opencode', 'CLAUDE_BOARD_OPENCODE');
const SQLITE = findOnPath(['sqlite3']);

function detect() {
	return fs.existsSync(DB);
}

/** Rows of a read-only query, or [] when the file or a reader is missing. */
function query(sql) {
	if (!detect()) return Promise.resolve([]);
	if (SQLITE)
		return new Promise((resolve) =>
			execFile(SQLITE, ['-readonly', '-json', DB, sql], { env: ENV, timeout: 10000, maxBuffer: 32 << 20 }, (err, out) => {
				if (err) return resolve([]);
				try {
					resolve(out.trim() ? JSON.parse(out) : []);
				} catch {
					resolve([]);
				}
			}),
		);
	try {
		const { DatabaseSync } = require('node:sqlite'); // Node 22.5+; no new dependency
		const db = new DatabaseSync(DB, { readOnly: true });
		try {
			return Promise.resolve(db.prepare(sql).all());
		} finally {
			db.close();
		}
	} catch {
		return Promise.resolve([]);
	}
}

const json = (s) => {
	try {
		return JSON.parse(s);
	} catch {
		return null;
	}
};
const clip = (s, n) => {
	const t = String(s || '').replace(/\s+/g, ' ').trim();
	return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
function lastLine(text, prefix) {
	const re = new RegExp('^\\s*' + prefix + '\\s*(.+)$', 'im');
	for (const l of String(text || '').split('\n').reverse()) {
		const m = l.match(re);
		if (m) return m[1].trim();
	}
	return null;
}
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const modelOf = (s) => {
	const m = json(s);
	return m && m.id ? (m.providerID ? `${m.providerID}/${m.id}` : m.id) : null;
};

/** Whether opencode's shared background server runs: true, false, or null when it has no service file. */
function serverAlive() {
	const s = json(readFile(path.join(STATE, 'service.json')));
	if (!s || !Number.isInteger(s.pid)) return null;
	try {
		process.kill(s.pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
	}
}
function readFile(f) {
	try {
		return fs.readFileSync(f, 'utf8');
	} catch {
		return '';
	}
}

const idOk = (id) => /^ses_[\w]{8,64}$/.test(String(id));
const LIST_SQL = (cutoff) => `
with s as (
  select id, directory, title, version, model, time_created, time_updated, time_busy, time_idle, idle_outcome
  from session_v2 where parent_id is null and time_archived is null and time_updated > ${Number(cutoff)}
  order by time_updated desc limit ${MAX_SESSIONS})
select s.*,
  (select data from session_message m where m.session_id = s.id and m.type = 'user' order by seq asc limit 1) as first_user,
  (select data from session_message m where m.session_id = s.id and m.type = 'user' order by seq desc limit 1) as last_user,
  (select group_concat(t, '') from (select json_extract(p.data, '$.text') as t from session_part p
     where p.type = 'text' and p.message_id = (select id from session_message m where m.session_id = s.id and m.type = 'assistant' order by seq desc limit 1)
     order by p.ordinal)) as last_text
from s`;

// The last rows, kept while the file and its WAL do not change: the board polls often, opencode writes rarely.
let memo = { stamp: '', rows: [] };
function stamp() {
	return ['', '-wal']
		.map((x) => {
			try {
				const s = fs.statSync(DB + x);
				return `${s.mtimeMs}:${s.size}`;
			} catch {
				return '-';
			}
		})
		.join('|');
}

function toCard(r, alive) {
	const first = json(r.first_user) || {};
	const last = json(r.last_user) || {};
	const lastText = typeof r.last_text === 'string' ? r.last_text : null;
	const updated = Number(r.time_updated) || Number(r.time_created) || 0;
	const sinceWrite = Date.now() - updated;
	// Busy until opencode writes time_idle. A run whose server is gone never writes it: not working after a while.
	const busy = r.time_busy != null && (r.time_idle == null || Number(r.time_busy) > Number(r.time_idle));
	const working = busy && (alive === true || sinceWrite < ORPHAN_MS);
	const needsText = !working && lastLine(lastText, 'needs input:');
	const column = working ? 'working' : needsText ? 'needs' : sinceWrite < IDLE_MS ? 'idle' : 'done';
	const wt = splitWorktree(r.directory);
	const repo = wt ? wt.repo : r.directory;
	const intent = typeof first.text === 'string' ? first.text : null;
	const title = clip(r.title, 80) || clip(intent, 80) || 'opencode session';
	return {
		key: 'opencode:' + r.id,
		agent: 'opencode',
		kind: 'observed',
		origin: 'cli',
		version: r.version || null,
		jobId: null,
		sessionId: r.id,
		pid: null,
		live: null,
		resumable: !!OPENCODE_BIN,
		name: title,
		title,
		cwd: r.directory || null,
		branch: null,
		model: modelOf(r.model),
		state: column === 'done' ? 'ended' : column,
		status: null,
		column,
		startedAt: iso(Number(r.time_created)),
		updatedAt: iso(updated),
		intent: intent ? intent.slice(0, 2000) : null,
		lastPrompt: typeof last.text === 'string' ? last.text.slice(0, 1500) : null,
		detail: null,
		lastText: lastText ? lastText.slice(-1200) : null,
		result: lastLine(lastText, 'result:'),
		failed: r.idle_outcome && !/^succeeded$/.test(r.idle_outcome) && !busy ? r.idle_outcome : null,
		needs: needsText ? [{ kind: 'input', text: needsText }] : [],
		tasks: [],
		progress: null,
		subagents: { total: 0, running: 0, failed: 0, stopped: 0, done: 0, active: [] },
		worktree: wt ? { name: wt.name, path: r.directory, originalCwd: null } : null,
		repo,
		repoName: repo ? path.basename(repo) : null,
		messages: { subagent: 0, session: 0 },
		links: lastText ? prLinks(lastText).slice(-5) : [],
		touchedPaths: [],
		transcript: null,
	};
}

/** Cards for opencode sessions of the last 30 days (at most 60, sub-sessions and archived ones left out). */
async function listCards() {
	if (!detect()) return [];
	const now = stamp();
	if (now !== memo.stamp) memo = { stamp: now, rows: await query(LIST_SQL(Date.now() - MAX_AGE_DAYS * 86400000)) };
	const alive = serverAlive();
	return memo.rows.filter((r) => r && idOk(r.id)).map((r) => toCard(r, alive));
}

/** Drawer data: one timeline entry per user message, finished when an `idle` record follows it. */
async function detail(card) {
	if (!idOk(card.sessionId)) return { timeline: [], tasks: [], subagentList: [], messageList: [] };
	const rows = await query(`select type, data from session_message where session_id = '${card.sessionId}' and type in ('user', 'idle') order by seq`);
	const turns = [];
	for (const r of rows) {
		const d = json(r.data) || {};
		const at = d.time && Number(d.time.created);
		if (r.type === 'user') turns.push({ startedAt: at, completedAt: null, prompt: d.text, outcome: null });
		else if (turns.length && !turns[turns.length - 1].completedAt) Object.assign(turns[turns.length - 1], { completedAt: at, outcome: d.outcome || null });
	}
	return {
		timeline: turns
			.slice(-25)
			.reverse()
			.map((t) => ({
				at: iso(t.completedAt || t.startedAt),
				state: t.completedAt ? 'turn done' : 'turn running',
				detail: [t.completedAt && t.startedAt ? `${Math.round((t.completedAt - t.startedAt) / 1000)} s` : '', t.outcome && t.outcome !== 'succeeded' ? t.outcome : '', clip(t.prompt, 140)].filter(Boolean).join(' · '),
			})),
		tasks: [],
		subagentList: [],
		messageList: [],
	};
}

function digest(card) {
	return [
		`opencode session: ${card.name}`,
		`Folder: ${card.cwd}`,
		`State: ${card.state}`,
		`First request:\n${(card.intent || '').slice(0, 2500)}`,
		card.lastPrompt ? `Latest user message:\n${card.lastPrompt}` : '',
		card.lastText ? `Latest assistant message:\n${card.lastText}` : '',
	]
		.filter(Boolean)
		.join('\n\n');
}

/** [file, args] to continue the session in a terminal (`opencode -s <id>`), or null without the opencode CLI. */
function resumeCommand(card) {
	return OPENCODE_BIN && idOk(card.sessionId) ? cliCommand(OPENCODE_BIN, ['-s', card.sessionId]) : null;
}

/** Sign-in for the inventory: providers with stored credentials (count only); free opencode models need none. */
async function auth() {
	const r = await query('select count(*) as n from credential');
	const n = r[0] ? Number(r[0].n) || 0 : 0;
	return { signedIn: n > 0, mode: n > 0 ? 'provider' : null };
}

module.exports = { id: 'opencode', label: 'opencode', detect, listCards, detail, digest, resumeCommand, auth, serverAlive, DATA, DB, OPENCODE_BIN };
