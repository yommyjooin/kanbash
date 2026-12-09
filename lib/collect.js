// Collects the live picture of every local Claude Code session from the CLI and ~/.claude.
// Sources (all read-only): `claude agents --json --all`, ~/.claude/jobs/<id>/{state.json,timeline.jsonl},
// ~/.claude/sessions/<pid>.json, ~/.claude/tasks/<sessionId>/*.json, ~/.claude/projects/*/<sessionId>.jsonl
// and its subagents/*.meta.json. Formats are Claude Code internals: every field is read defensively.
'use strict';
const fs = require('fs');
const path = require('path');
const { HOME, CLAUDE_DIR: CLAUDE, CLAUDE_FOUND, runClaude, splitWorktree } = require('./platform');
const touched = require('./touched');
const SUBAGENT_ID = /^a[0-9a-f]{16}$/;
const { prLinks } = require('./prlinks');
const { readLines } = require('./lines');
const { lastLine } = require('./markers');
const peer = require('./peer');

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
}

function listAgents() {
	return new Promise((resolve) => {
		if (!CLAUDE_FOUND) return resolve({ error: 'claude-not-found', list: [] });
		runClaude(['agents', '--json', '--all'], { cwd: HOME, timeout: 20000, maxBuffer: 8 << 20 }, (err, out) => {
			if (err) return resolve({ error: err.code === 'ENOENT' ? 'claude-not-found' : String(err.message || err), list: [] });
			try {
				resolve({ list: JSON.parse(out) });
			} catch (e) {
				resolve({ error: 'claude agents --json returned non-JSON', list: [] });
			}
		});
	});
}

// sessionId -> transcript path. Rebuilt when a session id is not found, at most once a build, and only when a
// projects folder changed since the last rebuild (a new transcript changes its folder's mtime) (CR-22).
let transcriptIndex = new Map();
let build = 0; // collectBoard calls
let checkedBuild = -1;
let indexedSig = null;
/** The mtimes of the projects folder and its folders: changes when a transcript file is added or removed. */
function projectsSig() {
	const root = path.join(CLAUDE, 'projects');
	const mt = (d) => {
		try {
			return fs.statSync(d).mtimeMs;
		} catch {
			return 0;
		}
	};
	return [mt(root), ...safeReaddir(root).map((d) => mt(path.join(root, d)))].join(',');
}
function indexTranscripts() {
	const idx = new Map();
	const root = path.join(CLAUDE, 'projects');
	for (const dir of safeReaddir(root)) {
		for (const f of safeReaddir(path.join(root, dir))) {
			if (f.endsWith('.jsonl')) idx.set(f.slice(0, -6), path.join(root, dir, f));
		}
	}
	transcriptIndex = idx;
}
function transcriptPath(sessionId, hint) {
	if (hint && fs.existsSync(hint)) return hint;
	if (!transcriptIndex.has(sessionId) && checkedBuild !== build) {
		checkedBuild = build;
		const sig = projectsSig();
		if (sig !== indexedSig) (indexTranscripts(), (indexedSig = sig));
	}
	return transcriptIndex.get(sessionId) || null;
}
function safeReaddir(d) {
	try {
		return fs.readdirSync(d);
	} catch {
		return [];
	}
}

// Incremental transcript parser: keeps per-file stats and parses only appended bytes. collectBoard drops the stats of
// transcripts no card shows (CR-17).
const parsed = new Map();
// Per-session lists stay bounded however long a session runs (CR-17); cards and the drawer show fewer than these.
const MAX_MESSAGES = 200;
const MAX_LINKS = 50;
const MAX_NOTIFICATIONS = 1000;
function addMessage(st, m) {
	st.messages.push(m);
	st.msgCount[m.scope]++;
	if (st.messages.length > MAX_MESSAGES) st.messages.shift();
}
function addLink(st, u) {
	st.links.add(u);
	if (st.links.size > MAX_LINKS) st.links.delete(st.links.values().next().value);
}
function emptyStats() {
	return {
		offset: 0,
		firstPrompt: null,
		aiTitle: null,
		customTitle: null,
		lastPrompt: null,
		lastUserAt: null,
		lastAssistantText: null,
		lastAssistantAt: null,
		pendingQuestions: new Map(), // tool_use id -> question text
		agents: new Map(), // tool_use id -> { description, type, model, background, isolation, at, result, resultAt }
		notifications: new Map(), // tool_use id -> { status, summary, at } from <task-notification>
		worktree: null, // { name, path, originalCwd } while the session works in a worktree
		messages: [], // { dir: 'out'|'in', scope: 'subagent'|'session', peer, summary, at }; the last MAX_MESSAGES
		msgCount: { subagent: 0, session: 0 }, // every message seen, also those trimmed from the list
		links: new Set(), // the last MAX_LINKS
		branch: null,
		model: null,
		version: null, // Claude Code version that wrote the latest line (Phase 1b: version lag)
		touched: new Map(), // path -> { edited, at }: where the session wrote or ran commands (lib/touched.js)
	};
}
function textOf(content) {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content
		.map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'tool_result' ? textOf(b.content) : ''))
		.join('\n');
}
function parseTranscript(file) {
	let st = parsed.get(file);
	let size;
	try {
		size = fs.statSync(file).size;
	} catch {
		return null;
	}
	if (!st || size < st.offset) st = emptyStats();
	parsed.set(file, st);
	if (size > st.offset) {
		st.offset = readLines(file, st.offset, size, (line) => {
			try {
				ingest(st, line);
			} catch {} // a record of an unexpected shape is skipped, not the rest of the file
		});
	}
	return st;
}
function ingest(st, line) {
	if (!line) return;
	let e;
	try {
		e = JSON.parse(line);
	} catch {
		return;
	}
	const at = e.timestamp || null;
	if (e.version) st.version = e.version;
	// Background agents report their end in a <task-notification>; match it on the raw line (it may sit
	// in a user message, a queue record or an attachment). JSON escapes newlines as \n.
	if (line.includes('<task-notification>')) {
		for (const mm of line.matchAll(/<tool-use-id>(toolu_\w+)<\/tool-use-id>[\s\S]{0,800}?<status>(\w+)<\/status>(?:(?:\\n|\s)*<summary>([^<]{0,240})<\/summary>)?/g)) {
			st.notifications.set(mm[1], { status: mm[2], summary: (mm[3] || '').replace(/\\"/g, '"'), at });
		}
		while (st.notifications.size > MAX_NOTIFICATIONS) st.notifications.delete(st.notifications.keys().next().value);
	}
	if (e.type === 'worktree-state') {
		const w = e.worktreeSession;
		st.worktree = w && w.worktreePath ? { name: w.worktreeName || path.basename(w.worktreePath), path: w.worktreePath, originalCwd: w.originalCwd || null } : null;
	}
	if (e.type === 'ai-title') st.aiTitle = e.aiTitle;
	else if (e.type === 'custom-title') st.customTitle = e.customTitle || e.title || st.customTitle;
	else if (e.type === 'last-prompt') st.lastPrompt = e.lastPrompt;
	if (e.gitBranch) st.branch = e.gitBranch;
	const m = e.message;
	if (!m || typeof m !== 'object') return;
	const content = m.content;
	if (e.type === 'user') {
		const t = textOf(content);
		if (Array.isArray(content)) {
			for (const b of content) {
				if (b && b.type === 'tool_result') {
					st.pendingQuestions.delete(b.tool_use_id);
					const ag = st.agents.get(b.tool_use_id);
					if (ag) {
						// A background agent answers at once with "Async agent launched"; its end comes as a notification.
						const txt = textOf(b.content);
						ag.result = b.is_error ? 'failed' : /^Async agent launched/.test(txt) ? 'launched' : 'done';
						ag.resultAt = at;
						if (b.is_error) ag.error = txt.slice(0, 600);
					}
				}
			}
		}
		const isToolResult = Array.isArray(content) && content.some((b) => b && b.type === 'tool_result');
		if (!isToolResult && t && !e.isMeta) {
			const clean = t.trim();
			if (!clean.startsWith('<') && !clean.startsWith('[Request interrupted')) {
				if (!st.firstPrompt) st.firstPrompt = clean.slice(0, 2000);
				st.lastUserAt = at;
			}
		}
		// Observed 2026-12-07: <cross-session-message from="uds:/tmp/cc-socks/<pid>.sock" from-name="<session>" from-mode="…">
		// body, then a harness note "This came from another Claude session…". Subagents: <agent-message from="<id>">.
		for (const mm of t.matchAll(/<(agent-message|cross-session-message)\s+([^>]*)>([\s\S]{0,1200}?)(?:<\/\1>|$)/g)) {
			const attrs = Object.fromEntries([...mm[2].matchAll(/([\w-]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
			if (!attrs.from || attrs.from === '...') continue;
			const body = mm[3].split(/\n\s*\n\s*This came from another Claude session/)[0].replace(/<\/?[a-z-]+>/g, '').trim();
			const sock = /cc-socks[\\/](\d+)\.sock/.exec(attrs.from);
			addMessage(st, {
				dir: 'in',
				scope: mm[1] === 'agent-message' ? 'subagent' : 'session',
				peer: attrs['from-name'] || attrs.from,
				peerPid: sock ? Number(sock[1]) : null,
				text: body.slice(0, 400),
				summary: body.slice(0, 200),
				at,
			});
		}
		for (const u of prLinks(t)) addLink(st, u);
	} else if (e.type === 'assistant') {
		if (m.model) st.model = m.model;
		if (!Array.isArray(content)) return;
		for (const b of content) {
			if (!b) continue;
			if (b.type === 'text' && b.text && b.text.trim()) {
				st.lastAssistantText = b.text.slice(-4000);
				st.lastAssistantAt = at;
				for (const u of prLinks(b.text)) addLink(st, u);
			} else if (b.type === 'tool_use') {
				const inp = b.input || {};
				if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(b.name)) touched.note(st.touched, inp.file_path || inp.notebook_path, true, at);
				else if (b.name === 'Bash') for (const d of touched.bashDirs(inp.command)) touched.note(st.touched, d, false, at);
				if (b.name === 'AskUserQuestion') {
					const q = (inp.questions || []).map((x) => x.question).join(' / ');
					st.pendingQuestions.set(b.id, q || 'Question for you');
				} else if (b.name === 'Agent' || b.name === 'Task') {
					st.agents.set(b.id, {
						description: inp.description || '',
						type: inp.subagent_type || 'general-purpose',
						model: inp.model || null,
						background: !!inp.run_in_background,
						isolation: inp.isolation || null,
						at,
						result: null,
						resultAt: null,
					});
				} else if (b.name === 'SendMessage') {
					const to = String(inp.to || '');
					addMessage(st, {
						dir: 'out',
						scope: SUBAGENT_ID.test(to) || to === 'main' ? 'subagent' : 'session',
						peer: to.replace(/\s+\[[^\]]+\]$/, ''), // ListAgents may append " [ref]"
						text: String(inp.message || inp.content || '').slice(0, 400),
						summary: String(inp.summary || inp.message || '').slice(0, 200),
						at,
					});
				}
			}
		}
	}
}

// cwd, branch and last reply of one subagent, from the tail of its own transcript. Cached by size+mtime so polling
// stays cheap; only the parsed result is kept, never the raw text, and the least recently used entry goes (CR-17).
const tails = new Map(); // file -> { size, mtime, out }
const MAX_TAILS = 500;
const TAIL_BYTES = 48 * 1024;
function subagentTail(file) {
	let stat;
	try {
		stat = fs.statSync(file);
	} catch {
		return null;
	}
	const hit = tails.get(file);
	if (hit) tails.delete(file); // re-inserted below: the map's order is recency
	if (hit && hit.size === stat.size && hit.mtime === stat.mtimeMs) return tails.set(file, hit), hit.out;
	let text;
	try {
		const len = Math.min(stat.size, TAIL_BYTES);
		const buf = Buffer.alloc(len);
		const fd = fs.openSync(file, 'r');
		try {
			fs.readSync(fd, buf, 0, len, stat.size - len);
		} finally {
			fs.closeSync(fd);
		}
		text = buf.toString('utf8');
	} catch {
		return null;
	}
	const out = { mtime: new Date(stat.mtimeMs).toISOString(), cwd: null, branch: null, lastText: null };
	for (const line of text.split('\n').reverse()) {
		if (!line.startsWith('{')) continue;
		let e;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (!out.cwd && e.cwd) out.cwd = e.cwd;
		if (!out.branch && e.gitBranch) out.branch = e.gitBranch;
		if (!out.lastText && e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
			const tb = e.message.content.filter((b) => b && b.type === 'text' && b.text && b.text.trim()).pop();
			if (tb) out.lastText = tb.text.slice(-1500);
		}
		if (out.cwd && out.branch && out.lastText) break;
	}
	tails.set(file, { size: stat.size, mtime: stat.mtimeMs, out });
	if (tails.size > MAX_TAILS) tails.delete(tails.keys().next().value);
	return out;
}

const STALE_MS = 15 * 60 * 1000;
/**
 * Every subagent of a session with a status:
 * running · done · failed · stopped (from the notification or tool result) · stale (no end seen, and the
 * parent is gone or the subagent's transcript has not moved for 15 min).
 */
function subagentsOf(st, transcript, parentLive, withText, parentCwd) {
	const dir = transcript ? path.join(transcript.slice(0, -6), 'subagents') : null;
	const byTool = new Map();
	for (const f of dir ? safeReaddir(dir) : []) {
		if (!f.endsWith('.meta.json')) continue;
		const meta = readJson(path.join(dir, f)) || {};
		const id = f.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
		byTool.set(meta.toolUseId || id, { id, meta });
	}
	const keys = new Set([...(st ? st.agents.keys() : []), ...byTool.keys()]);
	const list = [];
	for (const k of keys) {
		const call = st && st.agents.get(k);
		const m = byTool.get(k);
		const meta = (m && m.meta) || {};
		const note = st && st.notifications.get(k);
		const file = m && dir ? path.join(dir, `agent-${m.id}.jsonl`) : null;
		let status;
		let endedAt = null;
		if (note && ['completed', 'failed', 'stopped', 'killed'].includes(note.status)) {
			status = note.status === 'completed' ? 'done' : note.status === 'failed' ? 'failed' : 'stopped';
			endedAt = note.at;
		} else if (call && (call.result === 'done' || call.result === 'failed')) {
			status = call.result;
			endedAt = call.resultAt;
		} else if (meta.finished) {
			status = 'done';
		} else status = 'running';
		const needTail = withText || status === 'running';
		const tail = needTail && file ? subagentTail(file) : null;
		if (status === 'running') {
			const lastMove = tail ? Date.parse(tail.mtime) : call ? Date.parse(call.at) : 0;
			if (!parentLive || Date.now() - lastMove > STALE_MS) status = 'stale';
		}
		const cwd = tail && tail.cwd;
		list.push({
			id: (m && m.id) || null,
			toolUseId: k,
			type: (call && call.type) || meta.agentType || 'agent',
			description: (call && call.description) || meta.description || '',
			model: (call && call.model) || meta.model || null,
			background: call ? call.background : meta.requestShape === 'background',
			status,
			summary: note ? note.summary : null,
			startedAt: (call && call.at) || null,
			endedAt,
			lastActivity: tail ? tail.mtime : null,
			// Its own worktree only: a subagent of a worktree session runs in the session's folder.
			worktree: !!((call && call.isolation === 'worktree') || (cwd && cwd !== parentCwd && splitWorktree(cwd))),
			error: (call && call.error) || null,
			cwd: cwd || null,
			branch: (tail && tail.branch) || null,
			lastText: withText && tail ? tail.lastText : null,
		});
	}
	return list.sort((a, b) => String(b.startedAt || b.lastActivity).localeCompare(String(a.startedAt || a.lastActivity)));
}

/** The repository a session belongs to: a worktree session points back at its original checkout. */
function repoOf(cwd, worktree) {
	if (worktree && worktree.originalCwd) return worktree.originalCwd;
	const wt = splitWorktree(cwd);
	return wt ? wt.repo : cwd;
}

function tasksFor(sessionId) {
	const dir = path.join(CLAUDE, 'tasks', sessionId);
	return safeReaddir(dir)
		.filter((f) => f.endsWith('.json'))
		.map((f) => readJson(path.join(dir, f)))
		.filter(Boolean)
		.sort((a, b) => Number(a.id) - Number(b.id))
		.map((t) => ({ id: t.id, subject: t.subject, status: t.status, blockedBy: t.blockedBy || [] }));
}

function timelineTail(jobId, n) {
	const f = path.join(CLAUDE, 'jobs', jobId, 'timeline.jsonl');
	let text;
	try {
		const size = fs.statSync(f).size;
		const len = Math.min(size, 64 * 1024);
		const fd = fs.openSync(f, 'r');
		const buf = Buffer.alloc(len);
		fs.readSync(fd, buf, 0, len, size - len);
		fs.closeSync(fd);
		text = buf.toString('utf8');
	} catch {
		return [];
	}
	const out = [];
	for (const l of text.split('\n').slice(1)) {
		try {
			const e = JSON.parse(l);
			out.push({ at: e.at, state: e.state, detail: e.detail || e.text || '' });
		} catch {}
	}
	return out.slice(-n);
}

function sessionFiles() {
	const byPid = new Map();
	const dir = path.join(CLAUDE, 'sessions');
	for (const f of safeReaddir(dir)) {
		if (!f.endsWith('.json')) continue;
		const s = readJson(path.join(dir, f));
		if (s && s.pid) byPid.set(s.pid, s);
	}
	return byPid;
}

function pidAlive(pid) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
	}
}

/** One board card per session. `column` is derived, never stored. */
function buildCard(a, procs, reused = new Set()) {
	const proc = a.pid ? procs.get(a.pid) : null;
	const sessionId = a.sessionId || (proc && proc.sessionId) || null;
	const job = a.id ? readJson(path.join(CLAUDE, 'jobs', a.id, 'state.json')) : null;
	const tpath = sessionId ? transcriptPath(sessionId, job && job.linkScanPath) : null;
	const st = tpath ? parseTranscript(tpath) : null;
	const tasks = sessionId ? tasksFor(sessionId) : [];
	const live = pidAlive(a.pid) && !reused.has(a.pid);
	const state = (job && job.state) || a.state || null;
	const status = a.status || (proc && proc.status) || null;
	const lastText = st && st.lastAssistantText;
	// A question the user already answered (a newer prompt) no longer waits for them (CR-30).
	const answered = st && st.lastUserAt && st.lastAssistantAt && Date.parse(st.lastUserAt) > Date.parse(st.lastAssistantAt);
	const needsLine = answered ? null : lastLine(lastText, 'needs input:');
	const resultLine = (job && job.output && job.output.result) || lastLine(lastText, 'result:');
	const failedLine = lastLine(lastText, 'failed:');
	const pendingQ = st ? [...st.pendingQuestions.values()] : [];

	const needs = [];
	if (job && job.needs) needs.push({ kind: 'needs', text: job.needs });
	for (const q of pendingQ) needs.push({ kind: 'question', text: q });
	if (needsLine && status !== 'busy' && state !== 'working') needs.push({ kind: 'needs-input', text: needsLine });
	if (state === 'blocked' && !needs.length) needs.push({ kind: 'blocked', text: (job && job.detail) || 'Session is blocked' });
	// The daemon often copies the session's `needs input:` line into job.needs: keep one of them.
	const seen = new Set();
	for (let i = needs.length - 1; i >= 0; i--) {
		const k = needs[i].text.slice(0, 120);
		if ([...seen].some((s) => s.startsWith(k) || k.startsWith(s))) needs.splice(i, 1);
		else seen.add(k);
	}

	// restColumn: the column without In Review items, for when every item is marked reviewed (CR-34).
	let restColumn;
	if (state === 'working' || status === 'busy') restColumn = 'working';
	else if (state === 'done' || state === 'failed' || state === 'stopped') restColumn = 'done';
	else if (live) restColumn = 'idle';
	else restColumn = 'done';
	const column = restColumn !== 'working' && needs.length ? 'needs' : restColumn;

	const subs = subagentsOf(st, tpath, live, false, a.cwd);
	const count = (k) => subs.filter((x) => x.status === k).length;
	const wt = splitWorktree(a.cwd);
	const inWorktree = (st && st.worktree) || (wt ? { name: wt.name, path: a.cwd, originalCwd: null } : null);
	const repo = repoOf(a.cwd, inWorktree);
	const updatedAt =
		(job && job.updatedAt) ||
		(proc && proc.updatedAt && new Date(proc.updatedAt).toISOString()) ||
		(st && (st.lastAssistantAt || st.lastUserAt)) ||
		null;

	return {
		key: sessionId || a.id || String(a.pid),
		jobId: a.id || null,
		sessionId,
		pid: a.pid || null,
		live,
		kind: a.kind || (job ? 'background' : 'interactive'),
		name: a.name || (st && (st.customTitle || st.aiTitle)) || (job && job.name) || 'session',
		title: (st && (st.customTitle || st.aiTitle)) || a.name || null,
		cwd: a.cwd,
		branch: st && st.branch,
		model: st && st.model,
		version: (st && st.version) || null,
		state,
		status,
		column,
		restColumn,
		startedAt: a.startedAt ? new Date(a.startedAt).toISOString() : null,
		updatedAt,
		intent: (job && job.intent) || (st && st.firstPrompt) || null,
		lastPrompt: st && st.lastPrompt,
		detail: (job && job.detail) || null,
		lastText: lastText ? lastText.slice(-1200) : null,
		result: resultLine || null,
		failed: failedLine || null,
		needs,
		tasks,
		progress: tasks.length ? { done: tasks.filter((t) => t.status === 'completed').length, total: tasks.length } : null,
		subagents: {
			total: subs.length,
			running: count('running'),
			failed: count('failed'),
			stopped: count('stopped') + count('stale'),
			done: count('done'),
			// Shown on the card: what is running now, then the latest failures.
			active: subs
				.filter((x) => x.status === 'running' || x.status === 'failed')
				.slice(0, 6)
				.map(({ lastText, ...rest }) => rest),
		},
		worktree: inWorktree,
		repo,
		repoName: repo ? path.basename(repo) : null,
		messages: st ? { ...st.msgCount } : { subagent: 0, session: 0 },
		links: st ? [...st.links].slice(-5) : [],
		touchedPaths: st ? touched.list(st.touched) : [],
		transcript: tpath,
		messagingSocket: proc && proc.messagingSocketPath,
	};
}

const badCards = new Set(); // sessions already named in the log
let lastList = null; // the last list `claude agents` gave
async function collectBoard() {
	build++;
	const got = await listAgents();
	const error = got.error;
	// A failed call is not "no sessions": build from the last good list, so Claude cards do not vanish (CR-28).
	const list = error && lastList ? lastList : got.list;
	if (!error) lastList = got.list;
	const procs = sessionFiles();
	// A sessions file whose procStart is not its pid's start time is left by a dead process whose pid is now reused
	// (CR-36): neither the file nor that pid is the session's.
	const reused = new Set();
	const starts = await peer.startTimes([...procs.values()].filter((p) => p.procStart).map((p) => p.pid));
	for (const [pid, p] of procs) if (p.procStart && peer.sameStart(p.procStart, starts.get(pid)) === false) (procs.delete(pid), reused.add(pid));
	const cards = [];
	for (const a of list) {
		try {
			cards.push(buildCard(a, procs, reused));
		} catch (e) {
			// One unreadable session must not blank the board; it is left out and named once in the log.
			const id = (a && (a.sessionId || a.id || a.pid)) || '?';
			if (!badCards.has(id)) (badCards.add(id), console.error(`claude card ${id}:`, e.message));
		}
	}
	const shown = new Set(cards.map((c) => c.transcript).filter(Boolean));
	for (const f of parsed.keys()) if (!shown.has(f)) parsed.delete(f);
	// Cross-session edges: outbound SendMessage to a session name, inbound <cross-session-message>.
	// Both ends of one message are usually on the board. The nth sent copy of a (from, to, text) pairs with
	// the nth received copy, so one message is one edge and a repeated message stays two.
	const byName = new Map(cards.map((c) => [c.name, c]));
	const byPid = new Map(cards.filter((c) => c.pid).map((c) => [c.pid, c]));
	const resolve = (m) => (m.peerPid && byPid.get(m.peerPid)) || byName.get(m.peer) || cards.find((x) => x.jobId === m.peer || x.sessionId === m.peer);
	const edges = new Map();
	const seen = new Map();
	for (const c of cards) {
		const st = c.transcript && parsed.get(c.transcript);
		if (!st) continue;
		for (const m of st.messages) {
			if (m.scope !== 'session') continue;
			const peer = resolve(m);
			const [from, to] = m.dir === 'out' ? [c, peer] : [peer, c];
			const fromKey = from ? from.key : m.peer;
			const toKey = to ? to.key : m.peer;
			const base = `${fromKey}|${toKey}|${String(m.text || m.summary).slice(0, 80)}`;
			const n = (seen.get(`${m.dir}|${base}`) || 0) + 1;
			seen.set(`${m.dir}|${base}`, n);
			const k = `${base}#${n}`;
			const prev = edges.get(k);
			if (prev && !(m.dir === 'out' && prev.dir === 'in')) continue; // the sender's record wins (it has the summary)
			edges.set(k, {
				from: fromKey,
				to: toKey,
				fromName: from ? from.name : m.peer,
				toName: to ? to.name : m.peer,
				summary: m.summary,
				text: m.text || m.summary,
				dir: m.dir,
				at: prev && prev.at < m.at ? prev.at : m.at,
			});
		}
	}
	return { cards, edges: [...edges.values()], error, at: new Date().toISOString() };
}

function sessionDetail(card) {
	const st = card.transcript ? parseTranscript(card.transcript) : null;
	return {
		timeline: card.jobId ? timelineTail(card.jobId, 25) : [],
		tasks: card.tasks,
		subagentList: subagentsOf(st, card.transcript, card.live, true, card.cwd).slice(0, 60),
		messageList: st ? st.messages.slice(-60).reverse() : [],
	};
}

/** A compact text of the session for drafting its spec with a small model. */
function transcriptDigest(card) {
	const st = card.transcript ? parseTranscript(card.transcript) : null;
	const parts = [
		`Session name: ${card.name}`,
		`Folder: ${card.cwd}`,
		card.branch ? `Branch: ${card.branch}` : '',
		`State: ${card.state || card.status}`,
		`First request:\n${(card.intent || '').slice(0, 2500)}`,
		st && st.lastPrompt ? `Latest user message:\n${st.lastPrompt.slice(0, 1500)}` : '',
		card.tasks.length ? `Task list:\n${card.tasks.map((t) => `- [${t.status}] ${t.subject}`).join('\n')}` : '',
		card.lastText ? `Latest assistant message:\n${card.lastText}` : '',
	];
	return parts.filter(Boolean).join('\n\n');
}

module.exports = { collectBoard, sessionDetail, transcriptDigest, CLAUDE, _state: { parsed, tails, MAX_MESSAGES, MAX_LINKS, MAX_TAILS } };
