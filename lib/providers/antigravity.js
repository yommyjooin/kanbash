// Antigravity CLI (`agy`) conversations, observed (plan docs/plans/multi-agent.md, Phase 5). Read-only.
// Source: agy's SQLite index <gemini>/antigravity-cli/conversation_summaries.db (<gemini> = $ANTIGRAVITY_GEMINI_DIR
// or ~/.gemini), one row per conversation in table `conversation_summaries`.
// Checked on agy 1.5.25 (2026-12-09) WITHOUT a signed-in run, from the empty table and the binary's gorm tags:
// - Columns: conversation_id, title, preview, step_count, last_modified_time (gorm time), workspace_uris (JSON),
//   status (text), source, agent_name, parent_conversation_id ('' = top level), not_fully_idle, killed,
//   last_user_input_time.
// - UNVERIFIED (gap: needs a signed-in run): the `status` strings (the binary has CASCADE_RUN_STATUS_IDLE / RUNNING /
//   BUSY / CANCELING), the time format, the workspace_uris shape, and what `preview` holds. Every field is read
//   defensively, so a wrong guess shows a wrong column, never a crash.
'use strict';
const { env } = require('../env');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { execFile } = require('child_process');
const { HOME, ENV, IS_WIN, splitWorktree, resolveCli, cliCommand } = require('../platform');
const observed = require('./observed');
const { clip, lastLine, iso, json } = observed;
const { prLinks } = require('../prlinks');
const { lstartMs } = require('../peer');

const GEMINI = process.env.ANTIGRAVITY_GEMINI_DIR || path.join(HOME, '.gemini');
const DATA = path.join(GEMINI, 'antigravity-cli');
const DB = path.join(DATA, 'conversation_summaries.db');
const MAX_AGE_DAYS = Number(env('CODEX_DAYS')) || 30; // same window as Codex and opencode
const MAX_SESSIONS = 60;
const IDLE_MS = 2 * 60 * 60 * 1000; // a finished conversation this recent shows as idle, older as ended
const ORPHAN_MS = 2 * 60 * 1000; // "running", no agy process older than the run, no write for this long: the run died
const PS_TTL_MS = 5000;

const AGY_BIN = resolveCli('agy', 'KANBASH_AGY');
const query = (sql) => observed.query(DB, sql);

function detect() {
	return fs.existsSync(DB);
}

/** gorm time ("2026-12-09 01:03:00.123456789+09:00"), RFC 3339, or epoch seconds/ms → ms; NaN when unreadable. */
function timeOf(v) {
	if (v == null || v === '') return NaN;
	if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
		const n = Number(v);
		return n > 1e12 ? n : n * 1000;
	}
	const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(String(v));
	if (!m) return Date.parse(String(v));
	const zone = !m[4] ? 'Z' : m[4] === 'Z' ? 'Z' : m[4].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
	return Date.parse(`${m[1]}T${m[2]}${m[3] ? m[3].slice(0, 4) : ''}${zone}`);
}

/** The first workspace folder: workspace_uris is a JSON list of `file://` URIs or paths (shape unverified). */
function folderOf(raw) {
	const list = json(raw);
	for (const e of Array.isArray(list) ? list : []) {
		const u = typeof e === 'string' ? e : e && (e.uri || e.path);
		if (typeof u !== 'string' || !u) continue;
		if (u.startsWith('file:')) {
			try {
				return url.fileURLToPath(u);
			} catch {
				continue;
			}
		}
		if (path.isAbsolute(u)) return u;
	}
	return null;
}

// The agy processes: { running: true / false, or null where `ps` does not exist; since: start of the oldest one in ms,
// or NaN }. Cached for a few seconds.
let ps = { at: 0, value: { running: null, since: NaN } };
function agyRunning() {
	if (IS_WIN) return Promise.resolve(ps.value);
	if (Date.now() - ps.at < PS_TTL_MS) return Promise.resolve(ps.value);
	return new Promise((resolve) =>
		execFile('ps', ['-axo', 'lstart=,comm='], { env: { ...ENV, TZ: 'UTC', LC_ALL: 'C' }, timeout: 5000, maxBuffer: 8 << 20 }, (err, out) => {
			let value = { running: null, since: NaN };
			if (!err) {
				const starts = [];
				for (const l of String(out).split('\n')) {
					const m = /^\s*(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/.exec(l);
					if (m && /^(antigravity|agy)$/.test(path.basename(m[2].trim()))) starts.push(lstartMs(m[1]));
				}
				value = { running: starts.length > 0, since: Math.min(...starts.filter(Number.isFinite)) };
			}
			ps = { at: Date.now(), value };
			resolve(value);
		}),
	);
}

const idOk = (id) => /^[\w-]{8,80}$/.test(String(id));
const LIST_SQL = `
select conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, agent_name,
  not_fully_idle, killed, last_user_input_time
from conversation_summaries where coalesce(parent_conversation_id, '') = ''
order by last_modified_time desc limit ${MAX_SESSIONS}`;

let memo = { stamp: '', rows: [] };

function toCard(r, agy) {
	const updated = timeOf(r.last_modified_time);
	const sinceWrite = Number.isFinite(updated) ? Date.now() - updated : Infinity;
	const status = String(r.status || '');
	const killed = Number(r.killed) === 1 || r.killed === true;
	// RUNNING, BUSY and CANCELING are not idle yet; not_fully_idle covers a turn that waits for more input.
	const busy = !killed && (/RUNNING|BUSY|CANCELING/i.test(status) || Number(r.not_fully_idle) === 1);
	// A run asked for before every live agy process started belongs to one that died: it gets the orphan bound (CR-32).
	const asked = timeOf(r.last_user_input_time);
	const predates = Number.isFinite(asked) && Number.isFinite(agy.since) && asked < agy.since;
	const working = busy && ((agy.running === true && !predates) || sinceWrite < ORPHAN_MS);
	const preview = typeof r.preview === 'string' && r.preview ? r.preview : null;
	const needsText = !working && lastLine(preview, 'needs input:');
	const restColumn = working ? 'working' : sinceWrite < IDLE_MS ? 'idle' : 'done'; // without In Review items (CR-34)
	const column = needsText ? 'needs' : restColumn;
	const cwd = folderOf(r.workspace_uris);
	const wt = cwd && splitWorktree(cwd);
	const repo = wt ? wt.repo : cwd;
	const title = clip(r.title, 80) || clip(preview, 80) || 'Antigravity conversation';
	return {
		key: 'antigravity:' + r.conversation_id,
		agent: 'antigravity',
		kind: 'observed',
		origin: 'cli',
		source: r.source || null,
		version: null, // the index does not say which agy version wrote it
		jobId: null,
		sessionId: r.conversation_id,
		pid: null,
		live: null,
		resumable: !!AGY_BIN && !!cwd,
		name: title,
		title,
		cwd,
		branch: null,
		model: null, // agent_name is the agent profile ("default"), not a model
		state: column === 'done' ? 'ended' : column,
		status: status || null,
		column,
		restColumn,
		startedAt: null,
		updatedAt: iso(updated),
		lastAskedAt: iso(asked),
		steps: Number(r.step_count) || 0,
		intent: null,
		lastPrompt: null,
		detail: null,
		lastText: preview ? preview.slice(-1200) : null,
		result: lastLine(preview, 'result:'),
		failed: killed ? 'killed' : /ERROR|FAIL/i.test(status) ? 'error' : null,
		needs: needsText ? [{ kind: 'input', text: needsText }] : [],
		tasks: [],
		progress: null,
		subagents: { total: 0, running: 0, failed: 0, stopped: 0, done: 0, active: [] },
		worktree: wt ? { name: wt.name, path: cwd, originalCwd: null } : null,
		repo,
		repoName: repo ? path.basename(repo) : null,
		messages: { subagent: 0, session: 0 },
		links: preview ? prLinks(preview).slice(-5) : [],
		touchedPaths: [],
		transcript: null,
	};
}

/** Cards for Antigravity conversations of the last 30 days (at most 60, sub-conversations left out). */
async function listCards() {
	if (!detect()) return [];
	const now = observed.stamp(DB);
	if (now !== memo.stamp) memo = { stamp: now, rows: await query(LIST_SQL) };
	const agy = await agyRunning();
	const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
	return observed
		.cardsOf(memo.rows.filter((r) => r && idOk(r.conversation_id)), (r) => toCard(r, agy), 'antigravity')
		.filter((c) => !c.updatedAt || Date.parse(c.updatedAt) > cutoff);
}

/** Drawer data: the index holds no turns, so one entry with the last request time and the step count. */
async function detail(card) {
	const at = card.lastAskedAt || card.updatedAt;
	return {
		timeline: at ? [{ at, state: card.column === 'working' ? 'turn running' : 'turn done', detail: [card.steps ? `${card.steps} steps` : '', card.status || ''].filter(Boolean).join(' · ') }] : [],
		tasks: [],
		subagentList: [],
		messageList: [],
	};
}

function digest(card) {
	return [`Antigravity conversation: ${card.name}`, `Folder: ${card.cwd}`, `State: ${card.state}`, card.lastText ? `Latest preview:\n${card.lastText}` : ''].filter(Boolean).join('\n\n');
}

/** [file, args] to continue the conversation in a terminal (`agy --conversation <id>`), or null. */
function resumeCommand(card) {
	return AGY_BIN && idOk(card.sessionId) ? cliCommand(AGY_BIN, ['--conversation', card.sessionId]) : null;
}
const resumeText = (card) => `agy --conversation ${card.sessionId}`;

// Hosted tasks (Phase 5, from `agy --help` 1.5.25, unverified without sign-in): `-i` (--prompt-interactive) sends
// the first prompt and keeps the session; `--model`; read-only = `--mode plan`.
const hostedOptions = { model: true, readOnly: true };
const startArgs = (prompt, o = {}) => [...(o.model ? ['--model', o.model] : []), ...(o.readOnly ? ['--mode', 'plan'] : []), '-i', prompt];
const resumeArgs = (id) => ['--conversation', id];

/** agy keeps its sign-in in the system keychain; the board does not read it, so the state is unknown. */
async function auth() {
	return { signedIn: null, mode: null };
}

module.exports = {
	id: 'antigravity',
	label: 'Antigravity',
	cli: 'agy', // the command name the user types
	envVar: 'KANBASH_AGY',
	install: 'brew install --cask antigravity-cli',
	BIN: AGY_BIN,
	detect,
	listCards,
	detail,
	digest,
	resumeCommand,
	resumeText,
	hostedOptions,
	startArgs,
	resumeArgs,
	auth,
	timeOf,
	DATA,
	DB,
};
