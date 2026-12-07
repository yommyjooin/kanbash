// Collects the live picture of every local Claude Code session from the CLI and ~/.claude.
// Sources (all read-only): `claude agents --json --all`, ~/.claude/jobs/<id>/{state.json,timeline.jsonl},
// ~/.claude/sessions/<pid>.json, ~/.claude/tasks/<sessionId>/*.json, ~/.claude/projects/*/<sessionId>.jsonl
// and its subagents/*.meta.json. Formats are Claude Code internals: every field is read defensively.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const HOME = os.homedir();
const CLAUDE = path.join(HOME, '.claude');
const SUBAGENT_ID = /^a[0-9a-f]{16}$/;
const PR_URL = /https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|bitbucket\.org\/[\w.-]+\/[\w.-]+\/pull-requests\/\d+)/g;

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
}

function listAgents() {
	return new Promise((resolve) => {
		execFile('claude', ['agents', '--json', '--all'], { cwd: HOME, timeout: 20000, maxBuffer: 8 << 20 }, (err, out) => {
			if (err) return resolve({ error: String(err.message || err), list: [] });
			try {
				resolve({ list: JSON.parse(out) });
			} catch (e) {
				resolve({ error: 'claude agents --json returned non-JSON', list: [] });
			}
		});
	});
}

// sessionId -> transcript path. Rebuilt when a session id is not found.
let transcriptIndex = new Map();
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
	if (!transcriptIndex.has(sessionId)) indexTranscripts();
	return transcriptIndex.get(sessionId) || null;
}
function safeReaddir(d) {
	try {
		return fs.readdirSync(d);
	} catch {
		return [];
	}
}

// Incremental transcript parser: keeps per-file stats and parses only appended bytes.
const parsed = new Map();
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
		agents: new Map(), // tool_use id -> { description, type, at, done }
		messages: [], // { dir: 'out'|'in', scope: 'subagent'|'session', peer, summary, at }
		links: new Set(),
		branch: null,
		model: null,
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
	if (size > st.offset) {
		const fd = fs.openSync(file, 'r');
		const buf = Buffer.alloc(size - st.offset);
		fs.readSync(fd, buf, 0, buf.length, st.offset);
		fs.closeSync(fd);
		const text = buf.toString('utf8');
		const lastNl = text.lastIndexOf('\n');
		if (lastNl >= 0) {
			for (const line of text.slice(0, lastNl).split('\n')) ingest(st, line);
			st.offset += Buffer.byteLength(text.slice(0, lastNl + 1));
		}
	}
	parsed.set(file, st);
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
					if (ag) ag.done = true;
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
		for (const mm of t.matchAll(/<(agent-message|cross-session-message)\s+from=\\?"([^"\\]+)\\?"[^>]*>([\s\S]{0,400})/g)) {
			if (mm[2] === '...') continue;
			st.messages.push({
				dir: 'in',
				scope: mm[1] === 'agent-message' ? 'subagent' : 'session',
				peer: mm[2],
				summary: mm[3].replace(/<\/?[a-z-]+>/g, '').trim().slice(0, 200),
				at,
			});
		}
		for (const u of t.matchAll(PR_URL)) st.links.add(u[0]);
	} else if (e.type === 'assistant') {
		if (m.model) st.model = m.model;
		if (!Array.isArray(content)) return;
		for (const b of content) {
			if (!b) continue;
			if (b.type === 'text' && b.text && b.text.trim()) {
				st.lastAssistantText = b.text.slice(-4000);
				st.lastAssistantAt = at;
				for (const u of b.text.matchAll(PR_URL)) st.links.add(u[0]);
			} else if (b.type === 'tool_use') {
				const inp = b.input || {};
				if (b.name === 'AskUserQuestion') {
					const q = (inp.questions || []).map((x) => x.question).join(' / ');
					st.pendingQuestions.set(b.id, q || 'Question for you');
				} else if (b.name === 'Agent' || b.name === 'Task') {
					st.agents.set(b.id, {
						description: inp.description || '',
						type: inp.subagent_type || 'general-purpose',
						model: inp.model || null,
						background: !!inp.run_in_background,
						at,
						done: false,
					});
				} else if (b.name === 'SendMessage') {
					const to = String(inp.to || '');
					st.messages.push({
						dir: 'out',
						scope: SUBAGENT_ID.test(to) || to === 'main' ? 'subagent' : 'session',
						peer: to,
						summary: String(inp.summary || inp.message || '').slice(0, 200),
						at,
					});
				}
			}
		}
	}
}

function subagentMeta(transcript) {
	if (!transcript) return [];
	const dir = path.join(transcript.slice(0, -6), 'subagents');
	return safeReaddir(dir)
		.filter((f) => f.endsWith('.meta.json'))
		.map((f) => {
			const meta = readJson(path.join(dir, f)) || {};
			let mtime = null;
			try {
				mtime = fs.statSync(path.join(dir, f)).mtime.toISOString();
			} catch {}
			return {
				id: f.replace(/^agent-/, '').replace(/\.meta\.json$/, ''),
				type: meta.agentType || 'agent',
				description: meta.description || '',
				model: meta.model || null,
				finished: !!meta.finished,
				at: mtime,
			};
		});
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

function lastLine(text, prefix) {
	if (!text) return null;
	const re = new RegExp('^\\s*' + prefix + '\\s*(.+)$', 'im');
	const lines = text.split('\n').reverse();
	for (const l of lines) {
		const m = l.match(re);
		if (m) return m[1].trim();
	}
	return null;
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
function buildCard(a, procs) {
	const proc = a.pid ? procs.get(a.pid) : null;
	const sessionId = a.sessionId || (proc && proc.sessionId) || null;
	const job = a.id ? readJson(path.join(CLAUDE, 'jobs', a.id, 'state.json')) : null;
	const tpath = sessionId ? transcriptPath(sessionId, job && job.linkScanPath) : null;
	const st = tpath ? parseTranscript(tpath) : null;
	const tasks = sessionId ? tasksFor(sessionId) : [];
	const live = pidAlive(a.pid);
	const state = (job && job.state) || a.state || null;
	const status = a.status || (proc && proc.status) || null;
	const lastText = st && st.lastAssistantText;
	const needsLine = lastLine(lastText, 'needs input:');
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

	let column;
	if (state === 'working' || status === 'busy') column = 'working';
	else if (needs.length) column = 'needs';
	else if (state === 'done' || state === 'failed' || state === 'stopped') column = 'done';
	else if (live) column = 'idle';
	else column = 'done';

	const subagents = subagentMeta(tpath);
	const runningAgents = st ? [...st.agents.values()].filter((x) => !x.done).length : 0;
	const msgs = st ? st.messages : [];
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
		state,
		status,
		column,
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
		subagents: { total: subagents.length, running: Math.max(runningAgents, subagents.filter((s) => !s.finished).length) },
		messages: {
			subagent: msgs.filter((m) => m.scope === 'subagent').length,
			session: msgs.filter((m) => m.scope === 'session').length,
		},
		links: st ? [...st.links].slice(-5) : [],
		transcript: tpath,
		messagingSocket: proc && proc.messagingSocketPath,
	};
}

async function collectBoard() {
	const { list, error } = await listAgents();
	const procs = sessionFiles();
	const cards = list.map((a) => buildCard(a, procs));
	// Cross-session edges: outbound SendMessage to a session name, or inbound cross-session messages.
	const byName = new Map(cards.map((c) => [c.name, c]));
	const edges = [];
	for (const c of cards) {
		const st = c.transcript && parsed.get(c.transcript);
		if (!st) continue;
		for (const m of st.messages) {
			if (m.scope !== 'session') continue;
			const peer = byName.get(m.peer) || cards.find((x) => x.jobId === m.peer || x.sessionId === m.peer);
			edges.push({
				from: m.dir === 'out' ? c.key : peer ? peer.key : m.peer,
				to: m.dir === 'out' ? (peer ? peer.key : m.peer) : c.key,
				fromName: m.dir === 'out' ? c.name : peer ? peer.name : m.peer,
				toName: m.dir === 'out' ? (peer ? peer.name : m.peer) : c.name,
				summary: m.summary,
				at: m.at,
			});
		}
	}
	return { cards, edges, error, at: new Date().toISOString() };
}

function sessionDetail(card) {
	const st = card.transcript ? parseTranscript(card.transcript) : null;
	return {
		timeline: card.jobId ? timelineTail(card.jobId, 25) : [],
		tasks: card.tasks,
		subagentList: subagentMeta(card.transcript)
			.sort((a, b) => String(b.at).localeCompare(String(a.at)))
			.slice(0, 40),
		agentCalls: st ? [...st.agents.values()].slice(-40).reverse() : [],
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

module.exports = { collectBoard, sessionDetail, transcriptDigest, CLAUDE };
