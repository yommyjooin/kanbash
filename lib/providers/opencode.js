// opencode sessions, observed (plan docs/plans/multi-agent.md, Phase 5, spike D-9). Read-only.
// Source: opencode's SQLite file <data>/opencode.db (<data> = $XDG_DATA_HOME/opencode or ~/.local/share/opencode;
// OPENCODE_DB names another file). Checked with opencode 2.4.6 (2026-12-09):
// - `session_v2`: id `ses_…`, directory, title, version, model (JSON), time_* in ms. A running session has time_busy
//   set and time_idle NULL; a finished one has time_idle and idle_outcome.
// - `session_message`: type `user` (data.text), `assistant` (data.model, finish), `idle` (data.outcome), by seq.
// - `session_part`: the answer text, type `text`, data.text, by ordinal.
// - Every run goes through a shared background server; <state>/opencode/service.json names its pid.
// The board reads the file read-only through ./observed.js. Every field is read defensively.
'use strict';
const { env } = require('../env');
const fs = require('fs');
const path = require('path');
const { HOME, splitWorktree, resolveCli, cliCommand } = require('../platform');
const observed = require('./observed');
const { json, clip, lastLine, iso, readFile } = observed;
const { prLinks } = require('../prlinks');
const peer = require('../peer');

const DATA = path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'opencode');
const STATE = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state'), 'opencode');
const DB = process.env.OPENCODE_DB ? path.resolve(DATA, process.env.OPENCODE_DB) : path.join(DATA, 'opencode.db');
const MAX_AGE_DAYS = Number(env('CODEX_DAYS')) || 30; // same window as Codex
const MAX_SESSIONS = 60;
const IDLE_MS = 2 * 60 * 60 * 1000; // a finished session this recent shows as idle, older as ended
const ORPHAN_MS = 2 * 60 * 1000; // "busy", no live server older than the run, no write for this long: the run died

const OPENCODE_BIN = resolveCli('opencode', 'KANBASH_OPENCODE');
const query = (sql) => observed.query(DB, sql);

function detect() {
	return fs.existsSync(DB);
}

const modelOf = (s) => {
	const m = json(s);
	return m && m.id ? (m.providerID ? `${m.providerID}/${m.id}` : m.id) : null;
};

const serverPid = () => {
	const s = json(readFile(path.join(STATE, 'service.json')));
	return s && Number.isInteger(s.pid) ? s.pid : null;
};
/** Whether opencode's shared background server runs: true, false, or null when it has no service file. */
function serverAlive() {
	const pid = serverPid();
	if (!pid) return null;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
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
  (select max(seq) from session_message m where m.session_id = s.id and m.type = 'user') as last_user_seq,
  (select max(seq) from session_message m where m.session_id = s.id and m.type = 'assistant') as last_answer_seq,
  (select group_concat(t, '') from (select json_extract(p.data, '$.text') as t from session_part p
     where p.type = 'text' and p.message_id = (select id from session_message m where m.session_id = s.id and m.type = 'assistant' order by seq desc limit 1)
     order by p.ordinal)) as last_text
from s`;

// The last rows, kept while the file and its WAL do not change: the board polls often, opencode writes rarely.
let memo = { stamp: '', rows: [] };

function toCard(r, alive, serverStart = NaN) {
	const first = json(r.first_user) || {};
	const last = json(r.last_user) || {};
	const lastText = typeof r.last_text === 'string' ? r.last_text : null;
	const updated = Number(r.time_updated) || Number(r.time_created) || 0;
	const sinceWrite = Date.now() - updated;
	// Busy until opencode writes time_idle. A run whose server is gone never writes it: not working after a while.
	const busy = r.time_busy != null && (r.time_idle == null || Number(r.time_busy) > Number(r.time_idle));
	// A run that began before the live server started belonged to a server that died: it gets the bound too (CR-32).
	const predates = Number.isFinite(serverStart) && Number(r.time_busy) < serverStart;
	const working = busy && ((alive === true && !predates) || sinceWrite < ORPHAN_MS);
	const answered = r.last_user_seq != null && r.last_answer_seq != null && Number(r.last_user_seq) > Number(r.last_answer_seq); // CR-30
	const needsText = !working && !answered && lastLine(lastText, 'needs input:');
	const restColumn = working ? 'working' : sinceWrite < IDLE_MS ? 'idle' : 'done'; // without In Review items (CR-34)
	const column = needsText ? 'needs' : restColumn;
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
		restColumn,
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
	const now = observed.stamp(DB);
	if (now !== memo.stamp) memo = { stamp: now, rows: await query(LIST_SQL(Date.now() - MAX_AGE_DAYS * 86400000)) };
	const alive = serverAlive();
	const pid = alive ? serverPid() : null;
	const start = pid ? (await peer.startTimes([pid])).get(pid) : null;
	return observed.cardsOf(memo.rows.filter((r) => r && idOk(r.id)), (r) => toCard(r, alive, start == null ? NaN : start), 'opencode');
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

// Token usage (Phase 5): every assistant message carries data.tokens = { input, output, reasoning, cache: { read,
// write } } and data.time.created in ms (opencode 2.4.6, checked 2026-12-09). In = input + cache read + cache write and
// out = output + reasoning, like Claude's count. Sub-sessions count too: they spend the same quota.
const USAGE_SQL = (day, week) => `
with t as (
  select json_extract(data, '$.time.created') as at,
    coalesce(json_extract(data, '$.tokens.input'), 0) + coalesce(json_extract(data, '$.tokens.cache.read'), 0) + coalesce(json_extract(data, '$.tokens.cache.write'), 0) as i,
    coalesce(json_extract(data, '$.tokens.output'), 0) + coalesce(json_extract(data, '$.tokens.reasoning'), 0) as o
  from session_message where type = 'assistant' and time_created > ${Number(week)})
select coalesce(sum(case when at > ${Number(day)} then i end), 0) as day_in, coalesce(sum(case when at > ${Number(day)} then o end), 0) as day_out,
  coalesce(sum(case when at > ${Number(week)} then i end), 0) as week_in, coalesce(sum(case when at > ${Number(week)} then o end), 0) as week_out
from t`;
let usageMemo = { stamp: '', hour: -1, value: null };

/** { day: {in,out}, week: {in,out}, ready, at } like lib/usage.js, or null without the database. */
async function usage() {
	if (!detect()) return null;
	const now = Date.now();
	const st = observed.stamp(DB);
	const hour = Math.floor(now / 3600000); // windows move: read again at least once an hour
	if (st !== usageMemo.stamp || hour !== usageMemo.hour) {
		const [r] = await query(USAGE_SQL(now - 86400000, now - 7 * 86400000));
		const n = (v) => Number(v) || 0;
		usageMemo = { stamp: st, hour, value: r ? { day: { in: n(r.day_in), out: n(r.day_out) }, week: { in: n(r.week_in), out: n(r.week_out) }, ready: true, at: now } : null };
	}
	return usageMemo.value;
}

/** Sign-in for the inventory: providers with stored credentials (count only); free opencode models need none. */
async function auth() {
	const r = await query('select count(*) as n from credential');
	const n = r[0] ? Number(r[0].n) || 0 : 0;
	return { signedIn: n > 0, mode: n > 0 ? 'provider' : null };
}

/** The command line the terminal pane shows before it resumes. */
const resumeText = (card) => `opencode -s ${card.sessionId}`;

// Hosted tasks (Phase 5, spike 2026-12-09): `--prompt` sends the first prompt and keeps the session interactive.
// The interactive client has no model or agent flag, and the shared server ignores OPENCODE_CONFIG_CONTENT from the
// client, so a hosted task uses opencode's own default model and agent (switch to Plan with Tab in the terminal).
const hostedOptions = { model: false, readOnly: false };
const startArgs = (prompt) => ['--prompt', prompt];
const resumeArgs = (id) => ['-s', id];

module.exports = {
	id: 'opencode',
	label: 'opencode',
	cli: 'opencode', // the command name the user types
	envVar: 'KANBASH_OPENCODE',
	install: 'brew install opencode',
	BIN: OPENCODE_BIN,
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
	usage,
	serverAlive,
	DATA,
	DB,
	OPENCODE_BIN,
};
