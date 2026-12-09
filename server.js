// Kanbash: a local kanban over every coding-agent session on this machine, with attachable terminals.
// Binds 127.0.0.1 only. Every API request needs a sign-in key made from the token (ADR 0006); WebSockets also need a
// same-origin Origin, because any web page can open a WebSocket to localhost and this server spawns shells.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const { collectBoard, sessionDetail, transcriptDigest } = require('./lib/collect');
const store = require('./lib/store');
const codex = require('./lib/providers/codex');
// Phase 5: agents the board only observes (read-only): cards, drawer, resume in a terminal. Keyed by card.agent.
const OBSERVED = Object.fromEntries([require('./lib/providers/opencode'), require('./lib/providers/antigravity')].map((p) => [p.id, p]));
// Agents the board starts as hosted tasks (Phase 2b, Phase 5): every agent but Claude, which has `claude --bg`.
const HOSTED_AGENTS = ['codex', ...Object.keys(OBSERVED)];
const agentOf = (bc) => (bc && bc.options && bc.options.agent) || 'claude';
const observedOf = (c) => (c && c.kind !== 'board' && Object.prototype.hasOwnProperty.call(OBSERVED, c.agent) ? OBSERVED[c.agent] : null);
const changes = require('./lib/changes');
const turns = require('./lib/turns');
const editor = require('./lib/editor');
const overlap = require('./lib/overlap');
const hosting = require('./lib/hosting');
const agentsInfo = require('./lib/agents');
const instructions = require('./lib/instructions');
const snap = require('./lib/snapshot');
const { specPrompt, askPrompt, specUpdateMessage } = require('./lib/spec');
const { cleanLabels } = require('./lib/labels');
const templates = require('./lib/templates');
const { applyIdentity, identityOf, resolve: resolveIdentity } = require('./lib/identity');
const automations = require('./lib/automations');
const worktrees = require('./lib/worktrees');
const events = require('./lib/events');
const hookconfig = require('./lib/hookconfig');
const hosted = require('./lib/hosted');
const messages = require('./lib/messages');
const mcp = require('./lib/mcp');
const mcpconfig = require('./lib/mcpconfig');
const peerProc = require('./lib/peer');
const panes = require('./lib/panes');
const signin = require('./lib/signin');
const APP_VERSION = require('./package.json').version;
const { repoInfo, startDir, invalidate: invalidateRepos, isDir, claudeTrusts } = require('./lib/repos');
const { HOME, CLAUDE_DIR, ENV, CLAUDE_BIN, CLAUDE_FOUND, runClaude, claudeCommand, shellCommand, openUrl, expandHome, tildify, pathKey, IS_WIN, cliCommand, runCli, splitWorktree } = require('./lib/platform');

/** A small text file's content, trimmed; null when missing. */
function readText(f) {
	try {
		return fs.readFileSync(f, 'utf8').trim();
	} catch {
		return null;
	}
}
// Port (rule 8, one board per OS user): CLAUDE_BOARD_PORT is fixed; otherwise the last port this board used
// (<data>/port, so bookmarks keep working), else 4777, moving to the next free one when another program holds it.
const PORT_FIXED = !!process.env.CLAUDE_BOARD_PORT;
const PORT_FILE = path.join(store.DIR, 'port');
let PORT = Number(process.env.CLAUDE_BOARD_PORT) || Number(readText(PORT_FILE)) || 4777;
const PORT_TRIES = 20;
const HOST = '127.0.0.1';
const TOKEN = loadToken();
const EVENTS_TOKEN = events.loadEventsToken(store.DIR); // the agent token: /api/events and /mcp only (S1, S2)
const PUBLIC = path.join(__dirname, 'public');
const MODULES = path.join(__dirname, 'node_modules');

// The token survives restarts (file mode 0600), so a bookmarked board keeps working under launchd.
function loadToken() {
	store.secureDir();
	const file = path.join(store.DIR, 'token');
	try {
		const t = fs.readFileSync(file, 'utf8').trim();
		if (/^[a-f0-9]{48}$/.test(t)) return t;
	} catch {}
	const t = crypto.randomBytes(24).toString('hex');
	fs.writeFileSync(file, t, { mode: 0o600 });
	return t;
}

// Served without a sign-in key, like STATIC: browsers fetch the manifest and its icons without credentials (Phase 6a).
// Nothing here is private. /favicon.ico stays behind the key; a probe without it gets only an HMAC proof (CR-05).
const OPEN_FILES = {
	'/manifest.webmanifest': [path.join(PUBLIC, 'manifest.webmanifest'), 'application/manifest+json'],
	...Object.fromEntries(['icon-192', 'icon-512', 'maskable-512', 'apple-touch-icon', 'favicon-32'].map((n) => [`/icons/${n}.png`, [path.join(PUBLIC, 'icons', `${n}.png`), 'image/png']])),
};

const STATIC = {
	'/': [path.join(PUBLIC, 'index.html'), 'text/html'],
	'/app.js': [path.join(PUBLIC, 'app.js'), 'text/javascript'],
	'/i18n.js': [path.join(PUBLIC, 'i18n.js'), 'text/javascript'],
	'/office-world.js': [path.join(PUBLIC, 'office-world.js'), 'text/javascript'],
	'/office.js': [path.join(PUBLIC, 'office.js'), 'text/javascript'],
	'/style.css': [path.join(PUBLIC, 'style.css'), 'text/css'],
	'/vendor/xterm.js': [path.join(MODULES, '@xterm/xterm/lib/xterm.js'), 'text/javascript'],
	'/vendor/xterm.css': [path.join(MODULES, '@xterm/xterm/css/xterm.css'), 'text/css'],
	'/vendor/addon-fit.js': [path.join(MODULES, '@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript'],
};

// ---------- board assembly ----------
let lastBoard = { cards: [], edges: [], at: null };
let lastBoardAt = 0;
let building = null; // the rebuild in flight
let again = null; // one rebuild queued behind it
// GET /api/board serves the last build while it is younger than FRESH_MS and nothing changed since it started (CR-19).
// Every store save, every non-GET request and changedNow() bump boardGen; a build remembers the generation it began at.
const FRESH_MS = 2000;
let boardGen = 0;
let builtGen = -1;
store.onChange(() => boardGen++);
/** The board for a page poll: the cached build when it is fresh, else a rebuild. */
function boardForPoll() {
	return builtGen === boardGen && Date.now() - lastBoardAt < FRESH_MS ? Promise.resolve(lastBoard) : board();
}
// Card fields only the server reads (CR-20): up to 300 paths a card, megabytes a poll, that no page uses.
const SERVER_ONLY = ['touchedPaths', 'messagingSocket'];
let view = { of: null, body: null };
/** lastBoard without the server-only fields; one copy per build. */
function boardView(b) {
	if (view.of !== b) view = { of: b, body: { ...b, cards: b.cards.map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => !SERVER_ONLY.includes(k)))) } };
	return view.body;
}
/**
 * The board, rebuilt. One rebuild runs at a time (review R4): a caller during a rebuild gets the next one, which
 * starts when the current one ends, so it sees every change made before it asked and rebuilds never finish out of order.
 */
function board() {
	if (!building) {
		building = buildBoard().finally(() => (building = null));
		return building;
	}
	if (!again)
		again = building
			.catch(() => {})
			.then(() => {
				again = null;
				return board();
			});
	return again;
}
// card key -> when this board first listed it (ms); 0 for cards of its first build, whose start it cannot tell.
const firstSeen = new Map();
let seenOnce = false;
function noteFirstSeen(cards) {
	for (const c of cards) if (!firstSeen.has(c.key)) firstSeen.set(c.key, seenOnce ? Date.now() : 0);
	seenOnce = true;
	if (firstSeen.size > 5000) firstSeen.delete(firstSeen.keys().next().value);
}
/**
 * When a session started, for matching a hosted task to it: its own start time, else (Antigravity gives none) when the
 * board first listed it. Never its update time: an older session that is still written would match (CR-26).
 */
const startOf = (x) => (x.startedAt ? Date.parse(x.startedAt) : firstSeen.get(x.key) || NaN);
async function buildBoard() {
	const gen = boardGen;
	const live = await collectBoard();
	for (const c of live.cards) c.agent = 'claude';
	// Agents whose source failed in this build: their missing cards are not "gone" (CR-28, lib/turns.js expiry).
	live.failed = live.error ? ['claude'] : [];
	// Other agents are read-only providers (docs/plans/multi-agent.md); one failing never hides the others.
	try {
		live.cards.push(...codex.listCards());
	} catch (e) {
		live.failed.push('codex');
		console.error('codex provider:', e.message);
	}
	for (const p of Object.values(OBSERVED)) {
		try {
			live.cards.push(...(await p.listCards()));
		} catch (e) {
			live.failed.push(p.id);
			console.error(`${p.id} provider:`, e.message);
		}
	}
	for (const c of live.cards) applyIdentity(c); // Phase 2a: one repository per git common dir
	const s = store.load();
	const known = new Set();
	for (const c of live.cards) {
		c.spec = s.specs[c.key] || (c.jobId && s.specs[c.jobId]) || null;
		c.archived = !!s.archived[c.key];
		c.labels = s.labels[c.key] || (c.jobId && s.labels[c.jobId]) || [];
		known.add(c.jobId);
		known.add(c.sessionId);
	}
	// Phase 2b: a hosted task becomes one card with the agent session it started: the session id once known
	// (it survives a resume), else the first unclaimed session in the same folder that started after the task.
	// Two passes (CR-26): every stored session id is claimed first, so a task still looking for its session never takes
	// one that a later task already holds.
	const running = await hosted.list().catch(() => ({}));
	const linked = new Set();
	const unlinked = new Map(); // board card id -> hosted view, for a task whose session has not shown yet
	const tasks = s.cards.filter((bc) => bc.hosted);
	const claimed = new Set(tasks.filter((bc) => bc.sessionId).map((bc) => `${agentOf(bc)}:${bc.sessionId}`));
	noteFirstSeen(live.cards);
	const link = (bc, c) => {
		const h = { name: bc.hosted.name, via: bc.hosted.via, alive: !!running[bc.hosted.name], boardCard: bc.id };
		if (!c) return unlinked.set(bc.id, h);
		if (!bc.sessionId) store.patchCard(bc.id, { sessionId: c.sessionId });
		claimed.add(`${c.agent}:${c.sessionId}`);
		linked.add(bc.id);
		Object.assign(c, { hosted: h, boardCard: bc.id, name: bc.title, title: bc.title, kind: 'hosted', live: h.alive, worktree: c.worktree || (bc.worktree ? { name: path.basename(bc.worktree.path), path: bc.worktree.path, branch: bc.worktree.branch, originalCwd: bc.cwd } : null) });
		if (!c.spec) c.spec = bc.spec;
		if (!c.labels || !c.labels.length) c.labels = bc.labels || [];
		if (h.alive && c.column === 'done') c.column = 'idle';
		if (!h.alive && c.column !== 'done' && c.column !== 'needs') c.column = 'done';
		if (c.restColumn) c.restColumn = h.alive ? (c.restColumn === 'done' ? 'idle' : c.restColumn) : 'done';
	};
	for (const bc of tasks) if (bc.sessionId) link(bc, live.cards.find((x) => x.agent === agentOf(bc) && x.sessionId === bc.sessionId && !x.hosted));
	for (const bc of tasks) {
		if (bc.sessionId) continue;
		const after = Date.parse(bc.hosted.at) - 15000;
		const c = live.cards
			.filter((x) => x.agent === agentOf(bc) && x.sessionId && !claimed.has(`${x.agent}:${x.sessionId}`) && x.cwd && pathKey(x.cwd) === pathKey(bc.runCwd || bc.cwd) && startOf(x) >= after)
			.sort((a, b) => startOf(a) - startOf(b))[0];
		link(bc, c);
	}
	// Board-made cards: backlog until started; "starting" until the session shows in `claude agents`.
	for (const bc of s.cards) {
		if (linked.has(bc.id)) continue;
		if (bc.jobId && known.has(bc.jobId)) continue;
		// Started but no longer listed (removed with `claude rm`): nothing left to show.
		if (bc.jobId && Date.now() - Date.parse(bc.startedAt || bc.createdAt) > 90000) continue;
		live.cards.push({
			key: 'card:' + bc.id,
			boardCard: bc.id,
			jobId: bc.jobId || null,
			name: bc.title,
			cwd: bc.runCwd || bc.cwd,
			// Same repository name as session cards (lib/collect.js), so filters and office pods group them together.
			...(() => {
				const w = bc.cwd && splitWorktree(bc.cwd);
				const repo = w ? w.repo : bc.cwd || null;
				return { repo, repoName: repo ? path.basename(repo) : null };
			})(),
			labels: bc.labels || [],
			kind: 'board',
			agent: (bc.options && bc.options.agent) || 'claude',
			hosted: unlinked.get(bc.id) || null,
			column: bc.jobId || (unlinked.has(bc.id) && unlinked.get(bc.id).alive) ? 'working' : unlinked.has(bc.id) ? 'done' : 'backlog',
			state: bc.jobId || unlinked.has(bc.id) ? 'starting' : 'backlog',
			intent: bc.spec.goal,
			spec: bc.spec,
			needs: [],
			tasks: [],
			subagents: { total: 0, running: 0 },
			messages: { subagent: 0, session: 0 },
			links: [],
			startedAt: bc.createdAt,
			updatedAt: bc.createdAt,
			archived: !!s.archived['card:' + bc.id],
			proposedBy: bc.proposedBy || null,
		});
	}
	// A review card points back at the card it reviews; the original shows a "Review" chip that opens it.
	for (const bc of s.cards) {
		const from = bc.options && bc.options.askedFrom;
		if (!from) continue;
		const ask = live.cards.find((x) => x.boardCard === bc.id || x.key === 'card:' + bc.id || (bc.jobId && (x.jobId === bc.jobId || x.key === bc.jobId)));
		const origin = live.cards.find((x) => x.key === from || x.jobId === from || x.sessionId === from);
		if (ask && origin && ask !== origin && !ask.archived) {
			ask.reviewOf = origin.key;
			origin.review = { key: ask.key, agent: ask.agent, title: ask.title || ask.name };
		}
	}
	for (const c of live.cards) {
		c.repos = changes.reposOf(c);
		// Branch totals for sessions still in play; a Done card in a shared checkout would repeat its numbers (rule 5).
		// Summed over the session's own repository and those it edited; visited ones may hold others' work (P2b).
		if (c.column === 'done' || c.column === 'backlog') continue;
		const parts = c.repos.filter((r) => r.home || r.edited).map((r) => ({ name: r.name, ...(changes.peek(r.top) || {}) }));
		const known = parts.filter((x) => x.files !== undefined);
		if (known.length)
			c.changes = {
				add: known.reduce((n, x) => n + x.add, 0),
				del: known.reduce((n, x) => n + x.del, 0),
				files: known.reduce((n, x) => n + x.files, 0),
				base: known.length === 1 ? known[0].base : null,
				repos: known.filter((x) => x.files).map(({ name, add, del, files, base }) => ({ name, add, del, files, base })),
			};
	}
	// Same-file warning (P5): sessions in other worktrees of the same repository changing the same files.
	const inPlay = live.cards.filter((c) => c.column !== 'done' && c.column !== 'backlog' && !c.archived);
	const ov = overlap.overlaps(inPlay.flatMap((c) => c.repos.filter((r) => r.home || r.edited).map((r) => ({ key: c.key, name: c.title || c.name, top: r.top }))));
	for (const c of live.cards) if (ov.has(c.key)) c.overlap = ov.get(c.key);
	// Open pull requests (P8, ADR 0001): only for hosts the user turned on; cached, never fetched on this path.
	for (const c of inPlay) {
		const home = c.repos.find((r) => r.home);
		const pr = home && hosting.prFor(home.top);
		if (pr) c.pr = pr;
		if (!c.overlap) continue;
		for (const o of c.overlap.others) {
			const opr = hosting.prFor(o.otherRepo);
			if (opr) o.pr = opr;
		}
		c.overlap.pr = c.overlap.others.some((o) => o.pr);
	}
	// Phase 4: a card's key can change (a Claude job id becomes its session id; a hosted task joins its Codex session).
	// Its messages follow it (review R8).
	for (const c of live.cards) {
		if (c.jobId && c.jobId !== c.key) messages.rekey(c.jobId, c.key);
		if (c.hosted && c.hosted.boardCard && c.key !== 'card:' + c.hosted.boardCard) messages.rekey('card:' + c.hosted.boardCard, c.key);
	}
	messages.expire(new Set(live.cards.map((c) => c.key)), live.failed.length > 0);
	// Phase 4: the agent's own status note (a day at most) and its unread messages.
	for (const c of live.cards) {
		const n = messages.noteOf(c.key);
		if (n && Date.now() - Date.parse(n.at) < 86400000) c.agentNote = n;
		c.unread = messages.unread(c.key);
		const done = c.spec && c.spec.done ? c.spec.done : [];
		if (done.length) c.checks = { done: done.filter((x) => (s.checks[c.key] || {})[x]).length, total: done.length, items: s.checks[c.key] || {} };
	}
	attachRuns(live.cards, s);
	reviewItems(live.cards, s);
	// A failed source hides cards that still exist: their entries are not "off the board" (CR-14).
	if (!live.failed.length) {
		const alive = new Set(s.cards.flatMap((bc) => ['card:' + bc.id, bc.jobId]));
		for (const c of live.cards) for (const k of [c.key, c.jobId, c.sessionId]) if (k) alive.add(k);
		try {
			store.prune(alive);
		} catch (e) {
			console.error('store prune:', e.message);
		}
	}
	reviewTriggers(live.cards, s);
	live.inbox = inbox(live.cards, s);
	// Previews only (review R11): the full text stays in messages.json; this payload goes out on every refresh.
	live.agentMessages = messages.recent(100).map(({ id, kind, from, fromName, fromAgent, to, toName, text, at, state }) => ({ id, kind, from, fromName, fromAgent, to, toName, text: text.length > 300 ? text.slice(0, 300) + '…' : text, at, state }));
	live.agents = [...new Set(live.cards.filter((c) => c.agent).map((c) => c.agent))];
	live.home = HOME;
	live.drafter = drafter();
	live.clis = { claude: !!CLAUDE_FOUND, codex: !!codex.CODEX_BIN, ...Object.fromEntries(Object.values(OBSERVED).map((p) => [p.id, !!p.BIN])) };
	live.codexModels = codex.models();
	live.hostedVia = hosted.info().via;
	lastBoard = live;
	lastBoardAt = Date.now();
	builtGen = gen;
	return live;
}

const hash = (t) => crypto.createHash('sha1').update(t).digest('hex').slice(0, 10);
/** The id of one In Review item; Mark as done stores it in the data folder. */
const itemId = (c, n) => n.id || c.key + ':' + hash(n.kind + n.text);
const sessionOf = (c) => c.sessionId || (/^(codex|opencode|antigravity):/.test(c.key) ? c.key.slice(c.key.indexOf(':') + 1) : null);

/**
 * The In Review column for every agent (Phase R, Phase 3). Adds an approval item for a session waiting on a hook
 * PermissionRequest and a result check for a finished turn (a `result:` line, or a Stop event after changing files),
 * drops items marked done, and sets the column from what is left: questions on top, result checks below.
 */
function reviewItems(cards, s) {
	// Results of turns that ended before Phase R first ran count as seen, so old Done cards do not flood the column.
	let since = s.settings.reviewSince;
	if (!since) store.setSettings({ reviewSince: (since = new Date().toISOString()) });
	// Latest "Mark reviewed" per card key, from one pass over the dismissed items (CR-14).
	const reviewed = new Map();
	for (const [id, at] of Object.entries(s.dismissed)) for (const k of store.prefixes(id)) if (!(reviewed.get(k) >= at)) reviewed.set(k, at);
	for (const c of cards) {
		if (c.kind === 'board') continue;
		const working = c.column === 'working';
		const extra = [];
		// An open request ends at the next hook event, but PostToolUse comes only after the approved tool ends (CR-27).
		// A session that works and wrote a newer status or record after the request was answered in its terminal.
		const req = events.waiting(c.agent || 'claude', sessionOf(c));
		const w = req && !(working && c.updatedAt && Date.parse(c.updatedAt) > Date.parse(req.at)) ? req : null;
		if (w) extra.push({ kind: 'approval', text: w.tool || '?', id: `${c.key}:approval:${w.at}` });
		const fresh = !c.updatedAt || c.updatedAt >= since;
		if (!working && fresh && c.result) extra.push({ kind: 'result', text: c.result, id: `${c.key}:result:${hash(c.result + '\0' + (c.lastText || ''))}` });
		else if (!working && fresh && !c.result && c.changes && c.changes.files && events.stopped(c.agent || 'claude', sessionOf(c)))
			extra.push({ kind: 'result', text: `${c.changes.files} files changed`, id: `${c.key}:stop:${hash(c.lastText || c.updatedAt || '')}` });
		// Phase 4: the session's questions to the user and its first messages waiting for the user's allow.
		const asks = messages.itemsFor(c.key);
		const all = [...extra.filter((n) => n.kind === 'approval'), ...asks, ...(c.needs || []), ...extra.filter((n) => n.kind === 'result')];
		c.needs = all.filter((n) => !s.dismissed[itemId(c, n)]);
		if (w && !s.dismissed[itemId(c, extra[0])]) c.column = 'needs';
		else if (c.needs.length && !working) c.column = 'needs';
		// Every item marked done: out of In Review, to the column the provider gives without items (CR-34).
		else if (c.column === 'needs') c.column = c.restColumn || (c.live === true ? 'idle' : 'done');
		c.reviewRank = c.needs.some((n) => n.kind !== 'result') ? 0 : c.needs.length ? 1 : 2;
		// Latest "Mark reviewed" on this card: the card shows a check mark while nothing new came after it.
		c.reviewedAt = reviewed.get(c.key) || null;
	}
}

function inbox(cards, s) {
	const items = [];
	for (const c of cards) {
		if (c.archived) continue;
		for (const n of c.needs || []) {
			const id = itemId(c, n);
			if (s.dismissed[id]) continue;
			items.push({ id, key: c.key, name: c.name, cwd: c.cwd, kind: n.kind, text: n.text, at: n.at || c.updatedAt, msg: n.msg || null, run: n.run || null });
		}
	}
	// Questions and approvals first, result checks after; newest first within each.
	const rank = (i) => (i.kind === 'result' ? 1 : 0);
	return items.sort((a, b) => rank(a) - rank(b) || String(b.at).localeCompare(String(a.at)));
}

/**
 * A card's repositories. Right after a start the poll has not resolved them yet: then (none known, or the wanted one
 * missing) wait for git instead of answering "not listed".
 */
async function cardRepos(c, want) {
	const repos = c.repos || changes.reposOf(c);
	if (repos.length && (!want || repos.some((r) => r.top === want))) return repos;
	return changes.reposReady(c);
}
/** Main checkouts of the board's repositories (2a identity), for Settings → Worktrees. Pending identities wait. */
async function boardRepoMains() {
	const cards = lastBoard.cards.filter((c) => !c.archived);
	const folders = new Set(cards.map((c) => c.cwd).filter(Boolean));
	for (const r of (await Promise.all(cards.map((c) => cardRepos(c)))).flat()) folders.add(r.top);
	const mains = new Map();
	for (const f of folders) {
		const id = identityOf(f);
		if (id) mains.set(pathKey(id.main), id.main);
	}
	return [...mains.values()];
}
function findCard(key) {
	// A hosted task keeps answering to its backlog key (card:<id>) after it joins its Codex session (Phase 2b).
	return lastBoard.cards.find((c) => c.key === key || c.jobId === key || c.sessionId === key) || lastBoard.cards.find((c) => c.hosted && 'card:' + c.hosted.boardCard === key);
}

// ---------- automations (ADR 0004) ----------
/** The main checkout of a folder's repository: the key of its repository scripts. Outside git: the folder itself. */
async function repoRootOf(dir) {
	if (!dir) return null;
	const out = isDir(dir) ? await changes.tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']) : null;
	const id = out && resolveIdentity(out);
	return id ? id.main : (splitWorktree(dir) || {}).repo || dir;
}
/** The board card behind a card: its own, its hosted task's, or the one that started its Claude job. */
function boardCardOf(c, s = store.load()) {
	const id = c.boardCard || (c.hosted && c.hosted.boardCard);
	return s.cards.find((x) => (id && x.id === id) || (c.jobId && x.jobId === c.jobId)) || null;
}
/** The template a board card was made from (the New task form sends its id), with its automation. */
function templateOf(bc, s = store.load()) {
	const id = bc && bc.options && bc.options.templateId;
	return (id && (s.templates || []).find((x) => x.id === id)) || null;
}
/** Where a task's commands run (A4): its worktree, else its folder. */
const taskDir = (c, bc) => [c && c.worktree && c.worktree.path, c && c.cwd, bc && bc.runCwd, bc && bc.cwd].find((d) => d && isDir(d)) || null;
/** The keys and board card ids a card has had: a run keeps the key of its moment (rekeys, R8). */
function runMatcher(c, s) {
	const bc = boardCardOf(c, s);
	const keys = new Set([c.key, c.jobId, c.sessionId, c.boardCard && 'card:' + c.boardCard, c.hosted && 'card:' + c.hosted.boardCard, bc && 'card:' + bc.id].filter(Boolean));
	const ids = new Set([c.boardCard, c.hosted && c.hosted.boardCard, bc && bc.id].filter(Boolean));
	return (r) => keys.has(r.cardKey) || (r.boardCard && ids.has(r.boardCard));
}
const runView = (r) => ({ id: r.id, trigger: r.trigger, cmd: r.cmd.length > 300 ? r.cmd.slice(0, 300) + '…' : r.cmd, cwd: r.cwd, state: r.state, note: r.note || null, at: r.at, startedAt: r.startedAt, endedAt: r.endedAt, exit: r.exit, ask: r.ask || null, sent: r.sent || null });
/**
 * Each card's runs (newest first, ten at most) and its latest one for the chip. A review run waiting for the user's
 * OK is an In Review item (A3); a start run waiting in a pane is answered there.
 */
function attachRuns(cards, s) {
	if (!s.runs.length) return;
	for (const c of cards) {
		const mine = s.runs.filter(runMatcher(c, s)).filter((r) => r.note !== 'replaced');
		if (!mine.length) continue;
		c.autoRuns = mine.slice(-10).reverse().map(runView);
		c.auto = c.autoRuns.find((r) => r.state === 'waiting' || r.state === 'running') || c.autoRuns[0];
		for (const r of mine) if (r.state === 'waiting' && !(r.ctx && r.ctx.pane)) (c.needs = c.needs || []).push({ kind: 'automation', text: r.cmd, id: `${c.key}:auto:${r.id}`, run: r.id });
	}
}
/**
 * Review trigger (A7, A8): a new `result:` line on a card made from a template with an automation runs the check,
 * then the auto review. Once per result line: the line's hash is kept per task in the data folder, so a restart or a
 * rekey does not run it again.
 */
function reviewTriggers(cards, s) {
	for (const c of cards) {
		if (c.archived || c.kind === 'board') continue;
		const need = (c.needs || []).find((n) => n.kind === 'result' && String(n.id).includes(':result:'));
		if (!need) continue;
		const bc = boardCardOf(c, s);
		const a = templateOf(bc, s) && templateOf(bc, s).automation;
		if (!a || (!a.check && !a.review)) continue;
		const sig = String(need.id).split(':result:')[1];
		if (s.autoSeen[bc.id] === sig) continue;
		store.setAutoSeen(bc.id, sig);
		s.autoSeen[bc.id] = sig;
		reviewPipeline(c, bc, a, need).catch((e) => console.error('automation:', e.message));
	}
}
async function reviewPipeline(c, bc, a, need) {
	const ctx = { result: String(need.text).slice(0, 500) };
	if (!a.check) {
		if (!automations.enabled()) return automations.record({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: '', cwd: taskDir(c, bc), state: 'skipped', note: 'off', ctx });
		return autoReview(c, bc, a, ctx);
	}
	const cwd = taskDir(c, bc);
	// No task folder: never run the check in the board's own folder (CR-09).
	if (!cwd) return automations.record({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: a.check, cwd: null, state: 'skipped', note: 'no-folder', ctx });
	let b;
	try {
		b = automations.begin({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: a.check, cwd, ctx });
	} catch {
		return; // A10: a check for this task runs now
	}
	changedNow();
	if (b.go) afterCheck(await automations.exec(b.run));
}
/** After a check: a failure may go back to the agent (A7); a pass asks the reviewer (A8). Not after "Run again". */
async function afterCheck(run) {
	changedNow();
	if (run.trigger !== 'review' || (run.ctx && run.ctx.rerun)) return;
	const c = cardOfRun(run);
	const bc = c && boardCardOf(c);
	const a = bc && templateOf(bc) && templateOf(bc).automation;
	if (!a) return;
	if (run.state === 'ok') return a.review ? autoReview(c, bc, a, run.ctx, run) : undefined;
	if (a.sendFailures) {
		const sent = await sendFailure(c, run).catch(() => false);
		automations.patch(run.id, { sent: sent || 'no-session' });
		changedNow();
	}
}
function cardOfRun(run) {
	return findCard(run.cardKey) || (run.boardCard && lastBoard.cards.find((x) => x.boardCard === run.boardCard || (x.hosted && x.hosted.boardCard === run.boardCard))) || null;
}
/** Types the last 60 lines of a failed check into the session (A7): a live hosted task, or a Claude background job. */
async function sendFailure(c, run) {
	const { lead, body } = automations.failureMessage(run.cmd, automations.lastLines(run.id, 60));
	if (c.hosted && c.hosted.alive) return (await hosted.type(c.hosted.name, `${lead}\n\n${body}`)) ? 'hosted' : false;
	if (c.jobId) return typeIntoSession(c.jobId, { lead, body }).then(() => 'claude');
	return false;
}
/** A8: the normal Ask flow once, with the template's reviewer. The review card waits in Backlog for its start. */
async function autoReview(c, bc, a, ctx, run) {
	const question = `Review these changes. List bugs and risks, with evidence.${ctx && ctx.result ? `\nThe task reported: result: ${ctx.result}` : ''}`;
	let ask = null;
	let note = null;
	try {
		const card = await askCore(c, { question, agent: a.review });
		ask = { agent: card.options.agent, card: card.id };
	} catch (e) {
		note = e.message;
	}
	if (run) automations.patch(run.id, { ask, ...(note ? { note } : {}) });
	else automations.record({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: '', cwd: taskDir(c, bc), state: ask ? 'ok' : 'fail', note, ask, ctx });
	changedNow();
}

/**
 * A choice the pane shows in the board (A6): { type: 'choice', kind, id }; the page answers { type: 'choice', id,
 * value }. kind 'allow': once | always | skip; kind 'failed': start | stop. Resolves null when the pane closes.
 */
const CHOICES = { allow: ['once', 'always', 'skip'], failed: ['start', 'stop'] };
function paneChoice(ws, kind, id) {
	return new Promise((resolve) => {
		if (ws.readyState !== 1) return resolve(null);
		const onMsg = (raw) => {
			let m;
			try {
				m = JSON.parse(raw);
			} catch {
				return;
			}
			if (m.type !== 'choice' || m.id !== id || !CHOICES[kind].includes(m.value)) return;
			done(m.value);
		};
		const onClose = () => done(null);
		const done = (v) => {
			ws.off('message', onMsg);
			ws.off('close', onClose);
			resolve(v);
		};
		ws.on('message', onMsg);
		ws.on('close', onClose);
		ws.send(JSON.stringify({ type: 'choice', kind, id }));
	});
}
/**
 * The repository start script before the agent starts (A6), in the pane. True: start the agent; false: do not.
 * No script: true at once, as before automations.
 */
async function startScript(ws, say, bc, cwd, w) {
	const root = await repoRootOf(bc.cwd);
	const cmd = automations.repoScripts(root).start;
	if (!cmd) return true;
	if (w) store.patchCard(bc.id, { worktree: w }); // taskWorktree takes it again when this start stops here
	const dim = (t) => say(`\x1b[2m${t}\x1b[0m\n`);
	let b;
	try {
		b = automations.begin({ cardKey: 'card:' + bc.id, boardCard: bc.id, trigger: 'start', cmd, cwd, ctx: { pane: true } });
	} catch {
		say('The start command of this task runs already in another pane.\n');
		return false;
	}
	if (b.run.state === 'skipped') {
		dim('start command skipped: automations are off (Settings → Automations)');
		return true;
	}
	if (!b.go) {
		say(`\x1b[33mStart command for ${tildify(root)}, not allowed yet:\x1b[0m\n${cmd}\n`);
		changedNow();
		const d = await paneChoice(ws, 'allow', b.run.id);
		if (d !== 'once' && d !== 'always') {
			automations.decide(b.run, 'skip');
			if (d) dim('start command skipped');
			changedNow();
			return d === 'skip';
		}
		automations.decide(b.run, d);
	}
	dim(`$ ${cmd.split('\n')[0]}${cmd.includes('\n') ? ' …' : ''}  (start command in ${tildify(cwd)})`);
	changedNow();
	const run = await automations.exec(b.run, say);
	changedNow();
	if (run.state === 'ok') {
		dim('start command finished');
		return true;
	}
	say(`\x1b[31mstart command ${run.state === 'timeout' ? 'stopped at its time limit' : `failed (exit ${run.exit})`}\x1b[0m\n`);
	return (await paneChoice(ws, 'failed', run.id)) === 'start';
}
/**
 * The repository cleanup script on Remove (A9), before the worktree goes, with the 2-minute limit. Never asks and
 * never blocks: a text not allowed yet is skipped, a failure is reported. Lines go to the Remove output.
 */
async function cleanupScript(c, bc, dir, out) {
	const root = await repoRootOf((bc && bc.cwd) || c.repo || dir);
	const cmd = automations.repoScripts(root).cleanup;
	if (!cmd) return;
	let b;
	try {
		b = automations.begin({ cardKey: c.key, boardCard: bc && bc.id, trigger: 'remove', cmd, cwd: dir });
	} catch {
		return out.push('The cleanup command runs already; the removal goes on.');
	}
	if (b.run.state === 'skipped') return out.push('Cleanup command skipped: automations are off.');
	if (!b.go) {
		automations.skip(b.run, 'not-allowed');
		return out.push('Cleanup command skipped: its text is not allowed yet (Settings → Automations).');
	}
	const run = await automations.exec(b.run);
	changedNow();
	if (run.state === 'ok') return out.push('Ran the cleanup command.');
	out.push(`Cleanup command ${run.state === 'timeout' ? 'stopped at its time limit' : `failed (exit ${run.exit})`}; the removal goes on.\n${automations.lastLines(run.id, 5)}`);
}
function skipWaiting(id) {
	const r = automations.getRun(id);
	if (r && r.state === 'waiting' && !(r.ctx && r.ctx.pane)) automations.skip(r, 'user');
}
/** GET /api/automations and the answer of its PUT. */
async function automationsView() {
	const a = automations.config();
	// Allowed texts are kept as hashes only; show the text of those that match a command the board holds now.
	const texts = {};
	const s = store.load();
	for (const r of Object.values(a.repos)) for (const cmd of [r.start, r.cleanup]) if (cmd) texts[automations.sha(cmd)] = cmd;
	for (const tp of s.templates || []) if (tp.automation && tp.automation.check) texts[automations.sha(tp.automation.check)] = tp.automation.check;
	const name = (r) => {
		const c = cardOfRun(r);
		const bc = r.boardCard && s.cards.find((x) => x.id === r.boardCard);
		return (c && cardName(c)) || (bc && bc.title) || r.cardKey;
	};
	return {
		enabled: !!a.enabled,
		repos: a.repos,
		allowed: a.allowed,
		texts,
		known: await boardRepoMains(),
		runs: s.runs.slice(-20).reverse().map((r) => ({ ...runView(r), cardKey: r.cardKey, name: name(r) })),
	};
}

// ---------- spec drafting with a small model ----------
const SPEC_SCHEMA_HINT = `Return ONLY a JSON object, no prose, with these string-array fields:
{"goal": "one sentence", "doing": "one sentence: what the session is doing now", "dos": ["..."], "donts": ["..."], "done": ["checkable completion conditions"], "verify": ["concrete ways the user can check the work: commands, URLs, files, PRs"]}
Use the language the user wrote in. Derive only from the text; never invent tickets or files.`;
/** Which CLI drafts text for the board (Decision U5): Claude (haiku) when found, else Codex, else none. */
const drafter = () => (CLAUDE_FOUND ? 'claude' : codex.CODEX_BIN ? 'codex' : null);
function parseDraft(out) {
	const m = String(out).match(/\{[\s\S]*\}/);
	if (!m) throw new Error('Model returned no JSON');
	try {
		return JSON.parse(m[0]);
	} catch {
		throw new Error('Model returned invalid JSON');
	}
}
function runDrafter(prompt) {
	const who = drafter();
	if (!who) return Promise.reject(Object.assign(new Error('No drafter: install the Claude or Codex CLI.'), { code: 'no-drafter' }));
	const fail = (err, errOut) => new Error(String(errOut || err.message).trim().slice(0, 300));
	if (who === 'claude')
		return new Promise((resolve, reject) => {
			// The prompt goes on stdin: `--tools` is variadic and would swallow a positional prompt.
			const child = runClaude(['-p', '--model', 'haiku', '--no-session-persistence', '--tools', ''], { cwd: HOME, timeout: 120000, maxBuffer: 4 << 20 }, (err, out, errOut) => {
				if (err) return reject(fail(err, errOut));
				try {
					resolve(parseDraft(out));
				} catch (e) {
					reject(e);
				}
			});
			child.stdin.end(prompt);
		});
	// Codex prints progress on stdout: only the last-message file holds the answer. It lives in the data folder and goes at once.
	const file = path.join(store.DIR, `draft-${crypto.randomBytes(4).toString('hex')}.txt`);
	return new Promise((resolve, reject) => {
		const child = runCli(codex.CODEX_BIN, ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--output-last-message', file, '-'], { cwd: HOME, timeout: 180000, maxBuffer: 4 << 20 }, (err, _out, errOut) => {
			let text = '';
			try {
				text = fs.readFileSync(file, 'utf8');
			} catch {}
			fs.rmSync(file, { force: true });
			if (err) return reject(fail(err, errOut));
			try {
				resolve(parseDraft(text));
			} catch (e) {
				reject(e);
			}
		});
		child.stdin.end(prompt);
	});
}
function draftSpec(card) {
	const digest = card.agent === 'codex' ? codex.digest(card) : observedOf(card) ? observedOf(card).digest(card) : transcriptDigest(card);
	return runDrafter(`You summarise a coding-agent session into a task card.\n${SPEC_SCHEMA_HINT}\n\n---\n${digest}`);
}
/** A new task from the user's own words. The text goes to the drafter as it is: a URL in it is never fetched (Decision U6). */
function draftTask(text) {
	return runDrafter(
		`You turn a short description into a task card for a coding agent.\n${SPEC_SCHEMA_HINT}\nAlso add "title": a short task title, at most 80 characters. "doing" may be an empty string.\nUse the language the user wrote in. Never invent files or tickets. Keep URLs as text; do not open them.\n\n---\n${text}`,
	);
}

// ---------- HTTP ----------
// The cookie from before ADR 0006: only /api/signin reads it, once, to trade it for a key.
function cookieToken(req) {
	const m = /(?:^|;\s*)cb_token=([a-f0-9]+)/.exec(req.headers.cookie || '');
	return m && m[1];
}
function sameOrigin(req) {
	const origin = req.headers.origin;
	return !origin || origin === `http://${req.headers.host}`;
}
function send(res, code, body, type = 'application/json') {
	res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
	res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
const BODY_MAX = 1e6;
const CONTROL_CHAR = /[\x00-\x1f\x7f-\x9f]/;
const httpError = (status, code, msg) => Object.assign(new Error(msg), { status, code });
/**
 * The request body as JSON: {} when empty, null when it is not JSON. Rejects with 413 over BODY_MAX bytes, and when
 * the client aborts (CR-39): the error boundary answers, so no caller waits for a body that never ends.
 */
function readBody(req) {
	return new Promise((resolve, reject) => {
		const parts = [];
		let size = 0;
		let over = false;
		req.on('data', (d) => {
			if (over) return;
			size += d.length;
			if (size <= BODY_MAX) return parts.push(d);
			over = true;
			req.pause();
			reject(httpError(413, 'too-large', `request body over ${BODY_MAX} bytes`));
		});
		req.on('end', () => {
			if (over) return;
			const b = Buffer.concat(parts).toString('utf8');
			try {
				resolve(b ? JSON.parse(b) : {});
			} catch {
				resolve(null);
			}
		});
		req.on('error', reject);
		req.on('close', () => !req.complete && reject(httpError(400, 'aborted', 'the request was aborted')));
	});
}
/** A path parameter, decoded; a malformed % escape is the client's error (400), not the board's (CR-39). */
function decode(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		throw httpError(400, 'bad-path', 'malformed % escape in the path');
	}
}
function cleanList(v) {
	return (Array.isArray(v) ? v : String(v || '').split('\n'))
		.map((x) => String(x).replace(/^\s*[-*]\s*/, '').trim())
		.filter(Boolean)
		.slice(0, 30);
}
function cleanSpec(b) {
	return {
		goal: String(b.goal || '').slice(0, 4000),
		doing: String(b.doing || '').slice(0, 1000),
		dos: cleanList(b.dos),
		donts: cleanList(b.donts),
		done: cleanList(b.done),
		verify: cleanList(b.verify),
	};
}

/** Security rule 3 (DNS-rebinding guard): the Host header names this board. Checked before anything reads the URL. */
const goodHost = (req) => req.headers.host === `${HOST}:${PORT}` || req.headers.host === `localhost:${PORT}`;
/** The request URL against a fixed base: the Host header never takes part in parsing (CR-04). Null when malformed. */
function urlOf(req) {
	try {
		return new URL(req.url, `http://${HOST}:${PORT}`);
	} catch {
		return null;
	}
}
const usedCodes = new Map(); // one-time sign-in codes already taken: nonce -> expiry (lib/signin.js)
/**
 * The sign-in key (ADR 0006) in the X-Kanbash-Key header. The `k` query only where a browser cannot set a header:
 * EventSource (/api/stream) and WebSocket (/pty). The cookie opens nothing but /api/signin.
 */
function keyOk(req, url, queryOk = false) {
	return signin.checkKey(TOKEN, req.headers[signin.KEY_HEADER] || (queryOk ? url.searchParams.get('k') : null));
}
// A URL for a log line: no sign-in key, code or token in it.
const logUrl = (u) => String(u).slice(0, 200).replace(/([?&](?:k|c|t)=)[^&]*/g, '$1…');

// One error boundary for every route (CR-04): an unexpected error answers 500 and never ends the board.
const server = http.createServer((req, res) =>
	route(req, res).catch((e) => {
		const status = e && e.status >= 400 && e.status < 600 ? e.status : 500;
		if (status === 500) console.error('request:', req.method, logUrl(req.url), (e && e.stack) || e);
		if (res.headersSent || res.destroyed) return res.destroy();
		// A body over the limit is not read to its end: close the connection after the answer (CR-39).
		if (status === 413) res.setHeader('Connection', 'close');
		send(res, status, { error: String((e && e.message) || e), code: e && e.code });
	}),
);
async function route(req, res) {
	if (!goodHost(req)) return send(res, 421, { error: 'bad host' });
	// A change a request made shows in the next poll: the answer goes out after the change (CR-19).
	if (req.method !== 'GET') res.on('finish', () => boardGen++);
	const url = urlOf(req);
	if (!url) return send(res, 400, { error: 'bad url' });
	if (url.pathname === '/api/events') return eventsRoute(req, res);
	if (url.pathname === '/mcp') return mcpRoute(req, res);
	if (url.pathname === '/api/signin') return signinRoute(req, res);
	// The page, its scripts and icons hold no secret and no data (ADR 0006): the page signs itself in.
	const file = OPEN_FILES[url.pathname] || STATIC[url.pathname];
	if (req.method === 'GET' && file) return fs.readFile(file[0], (err, data) => (err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, data, file[1])));
	// "Is our board on this port?" without a key (CR-05): only a holder of the token can answer the nonce.
	if (req.method === 'GET' && url.pathname === '/favicon.ico' && req.headers[signin.PROBE_HEADER] && !keyOk(req, url)) {
		const proof = signin.proof(TOKEN, req.headers[signin.PROBE_HEADER]);
		if (!proof) return send(res, 400, { error: 'bad probe' });
		res.writeHead(204, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store', 'X-Kanbash-Version': APP_VERSION, [signin.PROOF_HEADER]: proof });
		return res.end();
	}
	if (!keyOk(req, url, req.method === 'GET' && url.pathname === '/api/stream')) return send(res, 401, { error: 'Sign in: run `npm run url` and open the link.', code: 'signin' });
	if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'cross-origin' });

	// The desktop app (ADR 0002 rule 5) compares this with its own version and restarts a service it installed.
	if (url.pathname === '/favicon.ico') {
		res.writeHead(204, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store', 'X-Kanbash-Version': APP_VERSION });
		return res.end();
	}
	await api(req, res, url);
}

/**
 * POST /api/signin (ADR 0006): { code } (a one-time code), { token } (an old ?t= bookmark), or a cb_token cookie
 * from before ADR 0006, once. Answers 200 { key, expires } or 401. A request with the cookie always gets it deleted.
 */
async function signinRoute(req, res) {
	if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
	if (!sameOrigin(req)) return send(res, 403, { error: 'cross-origin' });
	const b = (await readBody(req)) || {};
	const cookie = cookieToken(req);
	const ok =
		(typeof b.code === 'string' && signin.takeCode(TOKEN, b.code, usedCodes)) ||
		(typeof b.token === 'string' && signin.same(b.token, TOKEN)) ||
		(!!cookie && signin.same(cookie, TOKEN));
	const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
	if (/(?:^|;\s*)cb_token=/.test(req.headers.cookie || '')) headers['Set-Cookie'] = 'cb_token=; Max-Age=0; Path=/';
	const key = ok ? signin.mintKey(TOKEN) : null;
	res.writeHead(ok ? 200 : 401, headers);
	res.end(JSON.stringify(ok ? { key, expires: new Date(signin.keyExpiry(key)).toISOString() } : { error: 'This sign-in link has expired or was used. Run `npm run url` for a new one.', code: 'signin' }));
}

/**
 * POST /api/events from scripts/notify.js (Phase 3). Only the events token opens it (S1, S2); the board cookie and
 * browsers are refused. 401 without the token, 400 for a malformed event, 204 when recorded.
 */
async function eventsRoute(req, res) {
	if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
	if (req.headers.origin) return send(res, 403, { error: 'not from a browser' });
	if (!agentToken(req)) return send(res, 401, { error: 'events token required' });
	const e = events.clean(await readBody(req));
	if (!e) return send(res, 400, { error: 'agent, event and session are required' });
	const changed = events.record(e);
	res.writeHead(204).end();
	// The column may change (waiting for approval, stopped): rebuild now so open boards hear of it at once.
	if (changed) board().catch(() => {});
}
/** True when the request carries the agent token (`events-token`), never the board token (S1, S2). */
function agentToken(req) {
	const auth = String(req.headers.authorization || '');
	const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
	const want = Buffer.from(EVENTS_TOKEN);
	return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// ---------- /mcp: the board's tools for agents (Phase 4) ----------
/**
 * POST /mcp: MCP streamable HTTP, JSON answers only (no event stream, no MCP session). Only the agent token opens it,
 * never from a browser. A tool call needs the X-Kanbash-Claim header that scripts/mcp-stdio.js sends; the board checks
 * it against the calling process (identify, ADR 0003) and refuses it with 403. Tool arguments never name the caller (S3).
 */
async function mcpRoute(req, res) {
	if (req.method !== 'POST') return send(res, 405, mcp.rpcError(null, -32000, 'POST only'));
	if (req.headers.origin) return send(res, 403, mcp.rpcError(null, -32000, 'not from a browser'));
	if (!agentToken(req)) return send(res, 401, mcp.rpcError(null, -32000, 'agent token required'));
	const msg = await readBody(req);
	if (!msg || Array.isArray(msg)) return send(res, 400, mcp.rpcError(null, -32700, 'one JSON-RPC message per request'));
	const quick = mcp.local(msg);
	if (quick === null) return res.writeHead(202).end();
	if (quick !== undefined) return send(res, 200, quick);
	const who = await identify(req);
	if (who.error) return send(res, 403, { jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: who.error, data: who.code } });
	// A caller that has gone (the shim gave up) must not have messages marked read or sent for it (review R4).
	const gone = () => req.socket.destroyed;
	send(res, 200, await mcp.handle(msg, (name, args) => callTool(who.card, name, args, gone)));
}

const idCache = new Map(); // `${client pid}|${claim}` -> { at, key }: one agent calls many times in a row
const missed = new Map(); // session id -> time of a rebuild that did not find it: no rebuild storm (review R4)
/**
 * The calling session's card: { card } or { error, code }. The board finds the process at the other end of the
 * connection and its parent chain (lib/peer.js, review R7), then checks the shim's claim against it:
 * - Claude: the nearest process in the chain that has Claude Code's own ~/.claude/sessions/<pid>.json (with its
 *   procStart, when given, matching the live process) is the Claude process; that file names the session. The
 *   claim's CLAUDE_CODE_SESSION_ID is a hint only (CR-33). A card's known pid must match.
 *   Claude Code gives MCP servers no CLAUDE_PID (C16, 2026-12-09): the variable only reaches a server when Claude
 *   itself runs inside another Claude, and then it names the outer one.
 * - Codex: the nearest process named codex in the chain must hold exactly one thread-writer lock. The walk stops at
 *   that process: a Codex started from inside another Codex is never taken for the outer one.
 */
async function identify(req) {
	let c;
	try {
		c = JSON.parse(String(req.headers['x-kanbash-claim'] || ''));
	} catch {}
	if (!c || typeof c !== 'object' || !['claude', 'codex'].includes(c.agent)) return { error: 'The call has no session claim. Connect through scripts/mcp-stdio.js.', code: 'no-claim' };
	const client = await peerProc.clientPid(req.socket.remotePort);
	if (client.error)
		return client.error === 'unsupported'
			? { error: 'Kanbash cannot see which process calls on this system (it needs lsof).', code: 'peer-unsupported' }
			: { error: 'Kanbash could not find the calling process.', code: 'peer-' + client.error };
	const text = `${client.pid}|${JSON.stringify(c)}`;
	const hit = idCache.get(text);
	if (hit && Date.now() - hit.at < 5000) {
		const card = lastBoard.cards.find((x) => x.key === hit.key);
		if (card) return { card };
	}
	const procs = await peerProc.chain(client.pid);
	let session;
	let ownerPid = null;
	if (c.agent === 'claude') {
		const files = procs.map((p) => ({ pid: p.pid, file: claudeSessionFile(p.pid) })).filter((x) => x.file);
		// A file whose procStart is not its pid's start time was left by a dead process; that pid now runs another (CR-36).
		const starts = await peerProc.startTimes(files.filter((x) => x.file.procStart).map((x) => x.pid));
		const own = files.find((x) => !x.file.procStart || peerProc.sameStart(x.file.procStart, starts.get(x.pid)) !== false);
		if (!own) return { error: 'No Claude Code process above the caller.', code: 'not-claude' };
		// The process decides, the claim is a hint (CR-33): after /clear or /resume the shim still sends the old id.
		session = own.file.sessionId;
		ownerPid = own.pid;
	} else {
		const cx = procs.find((p) => /^codex(\.exe)?$/i.test(p.name));
		if (!cx) return { error: 'No Codex process above the caller.', code: 'not-codex' };
		const ids = await codex.locksHeld(cx.pid);
		if (!ids) return { error: 'Kanbash cannot find Codex sessions from a process on this system (it needs lsof).', code: 'codex-unsupported' };
		if (ids.length !== 1)
			return ids.length
				? { error: 'This Codex process writes more than one thread (the Codex app); the board cannot tell which is yours.', code: 'codex-many' }
				: { error: 'This Codex process writes no thread yet. Try again after your first turn.', code: 'codex-none' };
		session = ids[0];
	}
	const pred = (x) => x.agent === c.agent && x.sessionId === session;
	let card = lastBoard.cards.find(pred);
	if (!card && !(Date.now() - (missed.get(session) || 0) < 5000)) {
		card = (await board()).cards.find(pred);
		if (!card) missed.set(session, Date.now());
		if (missed.size > 200) missed.delete(missed.keys().next().value);
	}
	if (!card) return { error: 'Your session is not on the Kanbash board.', code: 'not-on-board' };
	if (ownerPid && card.pid && card.pid !== ownerPid) return { error: 'The session id does not belong to this process.', code: 'bad-claim' };
	idCache.set(text, { at: Date.now(), key: card.key });
	if (idCache.size > 200) idCache.delete(idCache.keys().next().value);
	return { card };
}

/** Claude Code's own record of a live session process: ~/.claude/sessions/<pid>.json ({ pid, sessionId, … }), or null. */
function claudeSessionFile(pid) {
	try {
		const j = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'sessions', `${pid}.json`), 'utf8'));
		return j && typeof j.sessionId === 'string' && (j.pid === undefined || Number(j.pid) === pid) ? j : null;
	} catch {
		return null;
	}
}

const folderName = (p) => (p ? path.basename(p) : '');
const cardName = (c) => c.title || c.name || folderName(c.cwd);
const peer = (c) => ({ key: c.key, name: cardName(c), agent: c.agent || 'claude' });
const active = (c) => !c.archived && c.kind !== 'board' && c.column !== 'done' && c.column !== 'backlog';
/** Decision U10: Settings can limit what an agent sees and messages to sessions of its own repository. */
const visibleTo = (me, c) => store.load().settings.sessionsScope !== 'repo' || (me.repo || me.cwd) === (c.repo || c.cwd);
/** One tool call from a verified session. Every answer carries the caller's unread count. */
async function callTool(me, name, a, gone = () => false) {
	if (gone()) throw Object.assign(new Error('The caller went away.'), { code: 'gone' });
	const out = await runTool(me, name, a);
	if (name !== 'read_messages') out.unread = messages.unread(me.key);
	return out;
}
async function runTool(me, name, a) {
	const bad = (msg) => Object.assign(new Error(msg), { code: 'bad-input' });
	if (name === 'list_sessions')
		return {
			sessions: lastBoard.cards
				.filter((c) => (active(c) && visibleTo(me, c)) || c.key === me.key)
				.map((c) => ({ session: c.key, agent: c.agent || 'claude', name: cardName(c), folder: folderName(c.cwd), column: c.column, you: c.key === me.key || undefined })),
		};
	if (name === 'send_message') {
		const to = typeof a.to === 'string' && findCard(a.to);
		if (!to || to.kind === 'board') throw Object.assign(new Error('No such session. Use a session id from list_sessions.'), { code: 'not-found' });
		if (!visibleTo(me, to)) throw Object.assign(new Error('That session works in another repository. The user allows messages only within the same repository.'), { code: 'other-repo' });
		if (to.archived) throw Object.assign(new Error(`${cardName(to)} is archived; it will not read messages.`), { code: 'archived' });
		// Targets that can never call read_messages: the message would wait for ever (CR-12).
		if (to.key === me.key) throw Object.assign(new Error('That is your own session. Send to another session from list_sessions.'), { code: 'same-session' });
		if (OBSERVED[to.agent]) throw Object.assign(new Error(`${cardName(to)} is an ${OBSERVED[to.agent].label} session; it cannot read messages.`), { code: 'cannot-read' });
		if (to.column === 'done') throw Object.assign(new Error(`${cardName(to)} has ended; it will not read messages.`), { code: 'cannot-read' });
		const r = messages.send(peer(me), peer(to), a.text);
		changedNow();
		return { ...r, note: r.status === 'held' ? 'This is your first message to this session: it waits until the user allows it. You hear the decision through read_messages.' : 'Delivered. The session reads it when it calls read_messages.' };
	}
	if (name === 'read_messages') {
		const list = messages.take(me.key);
		if (list.length) changedNow();
		return { messages: list };
	}
	if (name === 'report_status') {
		const n = messages.setNote(me.key, a.state, a.note);
		changedNow();
		return { ok: true, note: n };
	}
	if (name === 'ask_user') {
		const r = messages.ask(peer(me), a.question);
		changedNow();
		return { ...r, status: 'asked', note: 'The question is in the board\'s In Review column. The answer arrives through read_messages.' };
	}
	if (name === 'propose_task') {
		const title = String(a.title || '').trim();
		if (!title || title.length > 80) throw bad('title is required, at most 80 characters');
		if (CONTROL_CHAR.test(title)) throw bad('title must not hold control characters (tab, newline, escape)');
		const spec = String(a.spec || '').trim();
		if (spec.length > 4000) throw bad('spec is longer than 4000 characters');
		const cwd = a.repo ? expandHome(String(a.repo)) : me.cwd;
		if (!cwd || !path.isAbsolute(cwd) || !isDir(cwd)) throw bad(`Folder does not exist: ${cwd || '(none)'}`);
		messages.countProposal(me.key);
		const card = store.addCard({
			title,
			cwd,
			labels: ['proposed'],
			spec: cleanSpec({ goal: spec || title }),
			options: { permissionMode: null, model: null, findRepo: false, agent: me.agent === 'codex' && codex.CODEX_BIN ? 'codex' : 'claude', worktree: true },
			proposedBy: peer(me),
		});
		changedNow();
		return { id: 'card:' + card.id, status: 'proposed', note: 'A backlog card. It starts only when the user starts it.' };
	}
	throw bad(`Unknown tool: ${name}`);
}
/** Rebuilds the board and tells open pages (the event stream) that something changed. */
function changedNow() {
	boardGen++;
	board()
		.then(() => events.ping())
		.catch(() => {});
}

async function api(req, res, url) {
	const p = url.pathname;
	const M = req.method;
	if (M === 'GET' && p === '/api/board') return send(res, 200, boardView(await boardForPoll()));
	if (M === 'GET' && p === '/api/stream') {
		// Server-sent "changed" after each hook event, so a waiting approval shows within a second, not at the next poll.
		res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
		res.write(': connected\n\n');
		const off = events.subscribe(() => setTimeout(() => res.write('data: changed\n\n'), 150));
		const ping = setInterval(() => res.write(': ping\n\n'), 25000);
		req.on('close', () => (off(), clearInterval(ping)));
		return;
	}
	let m;
	if (M === 'GET' && (m = p.match(/^\/api\/cards\/([^/]+)\/detail$/))) {
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		return send(res, 200, c.kind === 'board' ? {} : c.agent === 'codex' ? codex.detail(c) : observedOf(c) ? await observedOf(c).detail(c) : sessionDetail(c));
	}
	if ((M === 'GET' || M === 'PUT') && (m = p.match(/^\/api\/cards\/([^/]+)\/base$/))) {
		// The base branch of one of the card's repositories (plan P7). GET: current base and the branches to pick from.
		// PUT { repo, branch }: save the pick for the whole repository (all its worktrees); branch null = automatic.
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		const b = M === 'PUT' ? await readBody(req) : null;
		if (M === 'PUT' && !b) return send(res, 400, { error: 'body must be JSON' });
		const repos = await cardRepos(c, b ? b.repo : url.searchParams.get('repo'));
		const top = (b ? b.repo : url.searchParams.get('repo')) || changes.defaultRepo(repos);
		if (!top || !repos.some((r) => r.top === top)) return send(res, 404, { error: 'not a repository of this session', code: 'not-listed' });
		const cd = await changes.commonDir(top);
		if (!cd) return send(res, 409, { error: 'not a git repository', code: 'not-git' });
		if (M === 'PUT') {
			const branch = b.branch === null || b.branch === '' ? null : b.branch;
			// A name, never an option or a range: git gets it as one argument after --verify.
			if (branch !== null && (typeof branch !== 'string' || branch.length > 250 || /^-|\s|\.\./.test(branch)))
				return send(res, 400, { error: 'branch must be a branch name', code: 'bad-branch' });
			if (branch !== null && !(await changes.tryGit(top, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])))
				return send(res, 404, { error: `No such branch: ${branch}`, code: 'no-branch' });
			const bases = { ...(store.load().settings.bases || {}) };
			if (branch === null) delete bases[cd];
			else bases[cd] = branch;
			store.setSettings({ bases });
			changes.invalidate();
			overlap.invalidate();
		}
		try {
			const base = await changes.baseOf(top, 'branch');
			return send(res, 200, { repo: top, base: base.label, rule: base.rule, ahead: base.ahead, chosen: (store.load().settings.bases || {})[cd] || null, branches: await changes.branchList(top) });
		} catch (e) {
			return send(res, e.code === 'not-git' ? 409 : 502, { error: e.message, code: e.code });
		}
	}
	if (M === 'GET' && (m = p.match(/^\/api\/cards\/([^/]+)\/(changes|diff)$/))) {
		const mode = url.searchParams.get('mode') || 'branch';
		if (!changes.MODES.includes(mode)) return send(res, 400, { error: `mode must be one of ${changes.MODES.join(', ')}` });
		const file = url.searchParams.get('file');
		if (m[2] === 'diff' && !file) return send(res, 400, { error: 'file is required' });
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		// A view names one of the card's repositories; never a free path (P2b).
		const repos = await cardRepos(c, url.searchParams.get('repo'));
		let top = url.searchParams.get('repo') || changes.defaultRepo(repos);
		if (url.searchParams.get('repo') && !repos.some((r) => r.top === top)) return send(res, 404, { error: 'not a repository of this session', code: 'not-listed' });
		if (!top) {
			if (!c.cwd || !isDir(c.cwd)) return send(res, 409, { error: `Folder does not exist: ${c.cwd}`, code: 'no-folder', path: c.cwd });
			return send(res, 409, { error: 'not a git repository', code: 'not-git' });
		}
		const turnOf = (t) => turns.forRepo(c.key, t);
		// Tabs: every repository of the session with its file count in this mode (null: no baseline or git failed).
		// Sent with errors too, so a repository without a baseline still lets the user switch to another.
		const tabs =
			m[2] === 'diff'
				? null
				: await Promise.all(repos.map(async (x) => ({ ...x, files: await changes.filesCached(x.top, mode, turnOf(x.top)).then((f) => f.totals.files, () => null) })));
		// No repository asked for and the home one has nothing in this mode: open on the latest edited one that has.
		if (tabs && !url.searchParams.get('repo')) {
			const home = tabs.find((x) => x.top === top);
			const busy = tabs.find((x) => x.edited && x.files > 0);
			if (busy && home && !home.files) top = busy.top;
		}
		try {
			if (m[2] === 'diff') return send(res, 200, await changes.patch(top, mode, file, turnOf(top), url.searchParams.get('all') === '1'));
			const r = { ...(await changes.filesCached(top, mode, turnOf(top))) }; // shared with the tabs: copy before adding fields
			r.repo = top;
			r.repos = tabs;
			// Mixed turn: another session working in the same repository was active after this turn's prompt (P2).
			if (mode === 'turn')
				r.others = lastBoard.cards
					.filter((o) => o.key !== c.key && o.column !== 'done' && o.updatedAt > r.turnAt && (o.repos || []).some((x) => x.top === top && (x.home || x.edited)))
					.map((o) => o.title || o.name);
			return send(res, 200, r);
		} catch (e) {
			if (['not-git', 'no-turn'].includes(e.code)) return send(res, 409, { error: e.message, code: e.code, repo: top, repos: tabs });
			if (e.code === 'not-listed') return send(res, 404, { error: e.message, code: e.code });
			console.error('changes:', e.message);
			return send(res, 502, { error: 'git failed: ' + String(e.message).split('\n')[0] });
		}
	}
	if (M === 'POST' && p === '/api/draft-task') {
		const b = await readBody(req);
		const text = b ? String(b.text || '').trim().slice(0, 8000) : '';
		if (!text) return send(res, 400, { error: 'text is required' });
		try {
			const d = await draftTask(text);
			return send(res, 200, { title: String(d.title || '').trim().slice(0, 80), ...cleanSpec(d) });
		} catch (e) {
			return send(res, e.code === 'no-drafter' ? 400 : 502, { error: e.message, code: e.code });
		}
	}
	if (M === 'GET' && p === '/api/repos/branches') {
		// Local branches of a folder's repository, for the New task form's base branch. Not a repository = an empty list.
		const cwd = expandHome(url.searchParams.get('cwd') || '');
		if (!cwd || !isDir(cwd)) return send(res, 400, { error: `Folder does not exist: ${cwd}`, code: 'no-folder' });
		const out = await changes.tryGit(cwd, ['for-each-ref', '--sort=-committerdate', 'refs/heads', '--format=%(refname:short)']);
		return send(res, 200, { branches: (out || '').split('\n').filter(Boolean).slice(0, 200) });
	}
	if (M === 'POST' && p === '/api/cards') {
		const b = await readBody(req);
		const findRepo = !!(b && b.findRepo);
		if (!b || !String(b.title || '').trim() || (!findRepo && !String(b.cwd || '').trim()))
			return send(res, 400, { error: 'title and folder are required' });
		// A title becomes a CLI argument (`claude -n`, a branch name): no control characters (CR-07).
		if (CONTROL_CHAR.test(String(b.title).trim())) return send(res, 400, { error: 'title must not hold control characters (tab, newline, escape)', code: 'bad-title' });
		// "Repository unknown": the session starts in the first repo folder and finds the repo itself (lib/spec.js).
		const cwd = findRepo ? startDir() : expandHome(b.cwd);
		if (!isDir(cwd)) return send(res, 400, { error: `Folder does not exist: ${cwd}`, code: 'no-folder', path: cwd });
		const labels = cleanLabels(b.labels);
		if (!labels) return send(res, 400, { error: 'labels: at most 8, each up to 32 characters, no commas', code: 'bad-labels' });
		const agent = b.agent || 'claude';
		if (agent !== 'claude' && !HOSTED_AGENTS.includes(agent)) return send(res, 400, { error: `agent must be one of claude, ${HOSTED_AGENTS.join(', ')}`, code: 'bad-agent' });
		if (agent === 'codex' && !codex.CODEX_BIN) return send(res, 400, { error: 'Codex CLI not found', code: 'no-cli' });
		if (OBSERVED[agent] && !OBSERVED[agent].BIN) return send(res, 400, { error: `${OBSERVED[agent].label} CLI not found`, code: 'no-cli' });
		// A model name the board cannot pass on is an error, not a silent "default model".
		const model = b.model === undefined || b.model === null || b.model === '' ? null : String(b.model);
		if (model !== null && !/^[\w.\-/\[\]:]{1,60}$/.test(model)) return send(res, 400, { error: 'Model name: 1 to 60 characters, letters, digits and . _ - / [ ] :', code: 'bad-model' });
		if (b.readOnly !== undefined && typeof b.readOnly !== 'boolean') return send(res, 400, { error: 'readOnly must be true or false', code: 'bad-request' });
		if (b.submodules !== undefined && typeof b.submodules !== 'boolean') return send(res, 400, { error: 'submodules must be true or false', code: 'bad-request' });
		const readOnly = !!b.readOnly;
		if (readOnly && agent === 'opencode') return send(res, 400, { error: 'opencode has no read-only mode', code: 'no-read-only' });
		const base = b.base === undefined || b.base === null || b.base === '' ? null : String(b.base);
		if (base !== null && (!/^[A-Za-z0-9._/-]{1,100}$/.test(base) || base.startsWith('-') || base.includes('..')))
			return send(res, 400, { error: 'Base branch: 1 to 100 characters, letters, digits and . _ / -, not starting with -', code: 'bad-base' });
		const permissionMode = ['manual', 'acceptEdits', 'plan', 'auto'].includes(b.permissionMode) ? b.permissionMode : readOnly && agent === 'claude' ? 'plan' : null;
		// The template the card was made from: its review automation (ADR 0004 A7) finds it here. A deleted one is dropped.
		const templateId = typeof b.templateId === 'string' && (store.load().templates || []).some((x) => x.id === b.templateId) ? b.templateId : null;
		const card = store.addCard({
			title: String(b.title).trim().slice(0, 80),
			cwd,
			labels,
			spec: cleanSpec(b),
			options: {
				permissionMode,
				model,
				readOnly,
				base,
				submodules: b.submodules !== false,
				findRepo,
				agent,
				// Phase 2b: its own worktree (2a). Off unless asked (the form's box is on); never with "find the repository".
				worktree: !findRepo && !!b.worktree && b.worktree !== 'false',
				...(templateId ? { templateId } : {}),
			},
		});
		return send(res, 201, card);
	}
	if (M === 'POST' && p === '/api/converse') {
		// Asks one session to message another. The board cannot open a session-to-session channel itself:
		// it types an instruction into the sender, which uses ListAgents + SendMessage.
		const b = await readBody(req);
		const from = b && findCard(String(b.from || ''));
		const to = b && findCard(String(b.to || ''));
		const text = b ? String(b.message || '').trim().slice(0, 8000) : '';
		if (!from || !to || !text) return send(res, 400, { error: 'from, to and message are required' });
		if (from.key === to.key) return send(res, 400, { error: 'Pick two different sessions.', code: 'same-session' });
		if (!to.live)
			return send(res, 409, { error: 'The receiving session is not running. Open it to resume it first.', code: 'receiver-not-live' });
		const msg = converseMessage(to, text, !!b.reportBack);
		if (b.dryRun) return send(res, 200, { lead: msg.lead, body: msg.body });
		if (!from.jobId)
			return send(res, 409, { error: 'Only background sessions accept messages from the board.', code: 'not-background', lead: msg.lead, body: msg.body });
		await typeIntoSession(from.jobId, msg);
		return send(res, 200, { ok: true });
	}
	if (M === 'GET' && p === '/api/repos') {
		const r = repoInfo();
		return send(res, 200, { roots: r.roots, repos: r.repos });
	}
	if (M === 'GET' && p === '/api/settings') return send(res, 200, settingsView());
	// Task templates (decision U18). The first read seeds the built-ins in the caller's language (?lang=ko|en).
	if (p === '/api/templates' || (m = p.match(/^\/api\/templates\/([^/]+)(\/reset)?$/))) {
		const lang = url.searchParams.get('lang');
		const list = () => store.load().templates || store.setTemplates(() => templates.seed(lang));
		// A built-in the user never edited follows the UI language; an edited one is the user's text and stays as written.
		const shown = (x) => (x.builtIn && !x.edited ? { ...templates.builtIn(x.id, lang), automation: x.automation || null } : x);
		if (M === 'GET' && p === '/api/templates') return send(res, 200, { templates: list().map(shown) });
		if (M === 'POST' && p === '/api/templates') {
			list();
			const c = templates.clean(await readBody(req));
			if (c.error) return send(res, 400, { error: c.error, code: 'bad-template' });
			const t = { id: templates.newId(), builtIn: false, automation: null, ...c.value };
			store.setTemplates((l) => [...l, t]);
			return send(res, 201, t);
		}
		if (m) {
			const id = decode(m[1]);
			const cur = list().find((x) => x.id === id);
			if (!cur) return send(res, 404, { error: 'unknown template', code: 'no-template' });
			if (M === 'PUT' && !m[2]) {
				const c = templates.clean(await readBody(req));
				if (c.error) return send(res, 400, { error: c.error, code: 'bad-template' });
				const t = { ...cur, ...c.value, ...(cur.builtIn ? { edited: true } : {}) };
				store.setTemplates((l) => l.map((x) => (x.id === id ? t : x)));
				return send(res, 200, t);
			}
			if (M === 'DELETE' && !m[2]) {
				if (cur.builtIn) return send(res, 400, { error: 'A built-in template cannot be deleted; reset it instead', code: 'built-in' });
				store.setTemplates((l) => l.filter((x) => x.id !== id));
				return send(res, 200, { ok: true });
			}
			if (M === 'POST' && m[2]) {
				if (!cur.builtIn) return send(res, 400, { error: 'Only a built-in template can be reset', code: 'not-built-in' });
				const t = { ...templates.builtIn(id, lang), automation: cur.automation };
				store.setTemplates((l) => l.map((x) => (x.id === id ? t : x)));
				return send(res, 200, t);
			}
		}
	}
	if (M === 'GET' && p === '/api/agents') {
		// Settings → Agents (plan multi-agent Phase 1b): read-only inventory and instruction files. No network.
		const cards = lastBoard.cards.filter((c) => !c.archived);
		const tops = [...new Set((await Promise.all(cards.map((c) => cardRepos(c)))).flat().map((r) => r.top))].slice(0, 60);
		const repos = tops.map((top) => {
			const x = instructions.forRepo(top);
			return { top, name: path.basename(top), state: x.state, nearLimit: x.nearLimit };
		});
		return send(res, 200, { agents: await agentsInfo.inventory(cards, url.searchParams.get('fresh') === '1'), user: instructions.userLevel(), repos });
	}
	if (M === 'GET' && p === '/api/hooks') return send(res, 200, { agents: ['claude', 'codex'].map(hookconfig.plan) });
	if (M === 'POST' && p === '/api/hooks') {
		// D1: the user's click on Apply / Remove in Settings → Agents → Connect status. Nothing else writes these files.
		const b = await readBody(req);
		if (!b || !hookconfig.TARGETS[b.agent] || !['install', 'remove'].includes(b.action)) return send(res, 400, { error: 'agent (claude|codex) and action (install|remove) are required' });
		try {
			return send(res, 200, hookconfig.apply(b.agent, b.action));
		} catch (e) {
			return send(res, e.code === 'parse' ? 409 : 500, { error: e.message, code: e.code });
		}
	}
	if (M === 'GET' && p === '/api/worktrees') {
		// Settings → Worktrees (2a): every worktree of the board's repositories, with kind and W6 state.
		const mains = await boardRepoMains();
		const out = [];
		for (const main of mains) {
			try {
				const list = await worktrees.list(main);
				if (list.length > 1) out.push({ repo: main, base: list[0].base, worktrees: list.filter((w) => !w.main) });
			} catch {} // gone, or not a repository any more: nothing to list
		}
		return send(res, 200, { repos: out, removable: out.reduce((n, r) => n + r.worktrees.filter((w) => w.safe && w.kind !== 'claude').length, 0) });
	}
	if (M === 'POST' && p === '/api/worktrees/remove') {
		// { repo, path, confirm?, ignoredOk? }. Only repositories of the board; lib/worktrees.js checks the path and W6/W7.
		const b = await readBody(req);
		if (!b || typeof b.repo !== 'string' || typeof b.path !== 'string') return send(res, 400, { error: 'repo and path are required' });
		const main = (await boardRepoMains()).find((m) => pathKey(m) === pathKey(b.repo));
		if (!main) return send(res, 404, { error: 'not a repository of the board', code: 'not-listed' });
		try {
			return send(res, 200, await worktrees.remove(main, b.path, { confirm: !!b.confirm, ignoredOk: !!b.ignoredOk }));
		} catch (e) {
			return send(res, e.code ? 409 : 502, { error: e.message, code: e.code || 'git', state: e.state, ignored: e.ignored });
		}
	}
	if (M === 'GET' && p === '/api/instructions') {
		// One repository's instruction files per agent. Only repositories of the board's cards (never a free path).
		const want = url.searchParams.get('repo');
		const cards = lastBoard.cards.filter((c) => !c.archived);
		const known = new Map((await Promise.all(cards.map((c) => cardRepos(c)))).flat().map((r) => [pathKey(r.top), r.top]));
		const top = want && known.get(pathKey(want)); // read the board's own spelling of the folder, never the query's
		if (!top) return send(res, 404, { error: 'not a repository of the board', code: 'not-listed' });
		return send(res, 200, instructions.forRepo(top));
	}
	if (p === '/api/hosting' && (M === 'GET' || M === 'PUT')) {
		// Settings → Hosting (P8, ADR 0001). GET lists the hosts of the board's repositories; PUT { host, service?, on? }.
		// Neither makes a network call: sign-in state comes from gh/glab's local config and the keychain.
		const cards = lastBoard.cards.filter((c) => !c.archived);
		const tops = [...new Set((await Promise.all(cards.map((c) => cardRepos(c)))).flat().map((r) => r.top))];
		if (M === 'GET') return send(res, 200, { hosts: await hosting.hosts(tops, url.searchParams.get('check') === '1') });
		const b = await readBody(req);
		if (!b || typeof b.host !== 'string') return send(res, 400, { error: 'host is required', code: 'bad-host' });
		if (b.service !== undefined && !hosting.SERVICES.includes(b.service)) return send(res, 400, { error: `service must be one of ${hosting.SERVICES.join(', ')}`, code: 'bad-service' });
		if (b.on !== undefined && typeof b.on !== 'boolean') return send(res, 400, { error: 'on must be true or false', code: 'bad-on' });
		if (!(await hosting.hosts(tops)).some((h) => h.host === b.host)) return send(res, 404, { error: 'not a host of the board\'s repositories', code: 'not-listed' });
		const patch = {};
		if (b.service !== undefined) patch.service = b.service;
		if (b.on !== undefined) patch.on = b.on;
		hosting.setHost(b.host, patch);
		return send(res, 200, { hosts: await hosting.hosts(tops, true) });
	}
	if (M === 'POST' && p === '/api/snapshots/clear') {
		// Safe at any time: "Last turn" says "no baseline" until the next prompt takes a new snapshot (plan P6).
		turns.clear();
		return send(res, 200, settingsView());
	}
	if (M === 'PUT' && p === '/api/settings') {
		const b = await readBody(req);
		if (!b || (b.roots === undefined && b.editor === undefined && b.sessionsScope === undefined)) return send(res, 400, { error: 'nothing to change', code: 'bad-settings' });
		if (b.sessionsScope !== undefined && !['all', 'repo'].includes(b.sessionsScope)) return send(res, 400, { error: 'sessionsScope must be all or repo', code: 'bad-settings' });
		if (b.editor !== undefined) {
			// The editor command runs without a shell (lib/editor.js); one line, bounded length.
			if (typeof b.editor !== 'string' || b.editor.length > 300 || /[\r\n\0]/.test(b.editor)) return send(res, 400, { error: 'editor must be one line of text', code: 'bad-editor' });
		}
		if (b.roots !== undefined) {
			if (!Array.isArray(b.roots)) return send(res, 400, { error: 'roots must be a list of folders', code: 'bad-roots' });
			const roots = [...new Set(b.roots.map((x) => String(x).trim()).filter(Boolean).map(expandHome))].slice(0, 20);
			const missing = roots.find((r) => !isDir(r));
			if (missing) return send(res, 400, { error: `Folder does not exist: ${missing}`, code: 'no-folder', path: missing });
			store.setSettings({ roots });
			invalidateRepos();
		}
		if (b.editor !== undefined) store.setSettings({ editor: b.editor.trim() });
		if (b.sessionsScope !== undefined) store.setSettings({ sessionsScope: b.sessionsScope });
		return send(res, 200, settingsView());
	}
	if (M === 'GET' && p === '/api/version') return send(res, 200, await claudeVersion());
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/send$/))) {
		// Types the updated spec into a background session's input, like a user would.
		const c = findCard(decode(m[1]));
		if (!c || !c.jobId) return send(res, 409, { error: 'Only background sessions accept messages from the board.', code: 'not-background' });
		const spec = c.spec || store.load().specs[c.jobId];
		if (!spec) return send(res, 400, { error: 'This card has no saved spec.' });
		await typeIntoSession(c.jobId, specUpdateMessage(spec));
		return send(res, 200, { ok: true });
	}
	if (M === 'PUT' && (m = p.match(/^\/api\/cards\/([^/]+)\/spec$/))) {
		const b = await readBody(req);
		if (!b) return send(res, 400, { error: 'invalid JSON' });
		store.setSpec(decode(m[1]), cleanSpec(b));
		return send(res, 200, { ok: true });
	}
	if (M === 'PUT' && (m = p.match(/^\/api\/cards\/([^/]+)\/labels$/))) {
		// Phase L: { labels: [..] } replaces the card's labels. Kept under the card key, so they outlive the session.
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		const b = await readBody(req);
		const labels = b && cleanLabels(b.labels);
		if (!labels) return send(res, 400, { error: 'labels: at most 8, each up to 32 characters, no commas', code: 'bad-labels' });
		store.setLabels(c.key, labels, c.jobId);
		c.labels = labels; // the next poll rebuilds the board; answer from now on with the new list
		return send(res, 200, { labels });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/draft-spec$/))) {
		const c = findCard(decode(m[1]));
		if (!c || c.kind === 'board') return send(res, 404, { error: 'unknown session' });
		try {
			return send(res, 200, cleanSpec(await draftSpec(c)));
		} catch (e) {
			return send(res, e.code === 'no-drafter' ? 400 : 502, { error: e.message, code: e.code });
		}
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/check$/))) {
		// PM-F13: tick one "Done when" line. Keyed by the line's text, so editing the list keeps the other ticks.
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		const b = await readBody(req);
		if (!b || typeof b.checked !== 'boolean' || !c.spec || !(c.spec.done || []).includes(b.item)) return send(res, 400, { error: 'item must be one of the card\'s "Done when" lines', code: 'bad-item' });
		store.setCheck(c.key, b.item, b.checked);
		const items = store.load().checks[c.key] || {};
		c.checks = { done: c.spec.done.filter((x) => items[x]).length, total: c.spec.done.length, items };
		return send(res, 200, c.checks);
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/done$/))) {
		// Phase R: Mark as done in the pane or drawer: every current item of the card is seen; the card leaves In Review
		// until a new item comes (a new question, approval or result).
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		// Phase 4 items close in messages.json, as the In Review buttons close them (review R1): hiding them only
		// would leave a question open (the agent waits for ever) or a first message held.
		for (const n of c.needs || []) n.msg ? messages.close(n.msg) : n.run ? skipWaiting(n.run) : store.dismiss(itemId(c, n));
		await board();
		events.ping();
		return send(res, 200, { ok: true, done: (c.needs || []).length });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/ask$/))) {
		// Phase 2b: "Ask the other agent". A backlog card for the other agent, read-only, with the diff in its prompt.
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		try {
			return send(res, 201, await askCore(c, (await readBody(req)) || {}));
		} catch (e) {
			return send(res, e.status || 500, { error: e.message, code: e.code });
		}
	}
	if (M === 'GET' && (m = p.match(/^\/api\/cards\/([^/]+)\/writer$/))) {
		// Phase 2b ownership: the process that writes this Codex thread now, if any; asked before Resume.
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		return send(res, 200, { writer: c.agent === 'codex' && c.sessionId ? await codex.writer(c.sessionId) : null });
	}
	if (M === 'POST' && p === '/api/cards/archive-bulk') {
		// PM-F18: a manual button only (decision U8); nothing archives by itself. Same per-card path as "Archive".
		const b = await readBody(req);
		const days = b && b.olderThanDays;
		if (!Number.isInteger(days) || days < 1 || days > 365) return send(res, 400, { error: 'olderThanDays must be a whole number from 1 to 365', code: 'bad-days' });
		await board();
		const cutoff = Date.now() - days * 86400000;
		const keys = lastBoard.cards.filter((c) => c.column === 'done' && !c.archived && c.updatedAt && Date.parse(c.updatedAt) < cutoff).map((c) => c.key);
		for (const k of keys) store.setArchived(k, true);
		await board();
		events.ping();
		return send(res, 200, { archived: keys.length, keys });
	}
	if (M === 'POST' && p === '/api/review/done-results') {
		// PM-F18: "Mark all results reviewed". Only result checks; a question or an approval keeps its card in In Review.
		await board();
		let marked = 0;
		for (const c of lastBoard.cards) {
			if (c.archived || c.column !== 'needs') continue;
			for (const n of c.needs || []) {
				if (n.kind !== 'result' || n.msg) continue;
				store.dismiss(itemId(c, n));
				marked++;
			}
		}
		await board();
		events.ping();
		return send(res, 200, { marked });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/(archive|unarchive)$/))) {
		store.setArchived(decode(m[1]), m[2] === 'archive');
		return send(res, 200, { ok: true });
	}
	if (M === 'DELETE' && (m = p.match(/^\/api\/cards\/card:([^/]+)$/))) {
		store.removeCard(decode(m[1]));
		return send(res, 200, { ok: true });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/stop$/))) {
		const c = findCard(decode(m[1]));
		if (!c || !c.jobId) return send(res, 400, { error: 'only background sessions can be stopped here' });
		return runClaude(['stop', c.jobId], { timeout: 30000 }, (err, out, errOut) =>
			send(res, err ? 502 : 200, { output: String(out || errOut || (err && err.message)).trim() }),
		);
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/editor$/))) {
		// Opens the session's folder, or one of its repositories, in the editor from the settings (plan P4).
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		const b = (await readBody(req)) || {};
		const repos = await cardRepos(c, b.repo);
		let folder = c.cwd;
		if (b.repo) {
			if (!repos.some((r) => r.top === b.repo)) return send(res, 404, { error: 'not one of this session\'s repositories', code: 'not-listed' });
			folder = b.repo;
		}
		if (!folder || !isDir(folder)) return send(res, 409, { error: 'the session folder does not exist', code: 'no-folder' });
		try {
			await editor.open(store.load().settings.editor, folder);
			return send(res, 200, { ok: true, folder: tildify(folder) });
		} catch (e) {
			return send(res, 409, { error: e.message, code: 'editor-missing' });
		}
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/remove$/))) {
		// One Remove for every agent: end it when the board owns it, take it off the board, delete its worktree only
		// when safe, keep the conversation. Claude: `claude rm`. Codex: `codex archive`. Backlog card: the card.
		const key = decode(m[1]);
		const c = findCard(key);
		if (!c) return send(res, 404, { error: 'unknown card' });
		const b = (await readBody(req)) || {};
		if (c.agent === 'codex' || c.hosted) return removeHosted(res, c, b);
		// Phase 5: an observed session the board did not start: nothing to end. Their own delete commands delete the
		// conversation, so Remove is not offered; Archive hides the card.
		if (observedOf(c)) return send(res, 400, { error: `Remove works on ${observedOf(c).label} tasks the board started. Archive hides this card.`, code: 'not-supported' });
		if (c.kind === 'board') {
			store.removeCard(c.boardCard);
			return send(res, 200, { ok: true, output: 'Removed the backlog card.' });
		}
		if (!c.jobId || c.kind !== 'background')
			return send(res, 400, { error: 'An interactive Claude session ends in its own terminal (/exit). Archive hides its card.', code: 'not-removable' });
		const offer = rmOffers.get(c.jobId) || {};
		const args = ['rm', c.jobId];
		// An override flag is sent only with the value `claude rm` itself reported for this session, never one from the client.
		if (b.force === 'discard') {
			if (!offer.discard) return send(res, 409, { error: 'nothing to discard; remove again first', code: 'no-offer' });
			args.push('--discard-unpushed', offer.discard);
		} else if (b.force === 'worktree') {
			if (!offer.worktree) return send(res, 409, { error: 'no worktree to force; remove again first', code: 'no-offer' });
			args.push('--force-remove-worktree', offer.worktree);
		} else if (b.force !== undefined) return send(res, 400, { error: 'force must be discard or worktree' });
		// A9: the cleanup command before `claude rm` deletes the worktree; once per Remove, not again on its override.
		const pre = [];
		if (b.force === undefined && c.worktree && isDir(c.worktree.path)) await cleanupScript(c, boardCardOf(c), c.worktree.path, pre);
		return runClaude(args, { timeout: 60000 }, (err, out, errOut) => {
			const cli = `${out || ''}${errOut || ''}`.trim() || (err && err.message) || '';
			const output = [...pre, cli].filter(Boolean).join('\n');
			if (!err) {
				rmOffers.delete(c.jobId);
				return send(res, 200, { ok: true, output });
			}
			const next = rmOffer(cli);
			rmOffers.set(c.jobId, next);
			send(res, 409, { error: output, code: 'rm-refused', output, offer: { discard: !!next.discard, worktree: !!next.worktree } });
		});
	}
	if (M === 'POST' && (m = p.match(/^\/api\/inbox\/([^/]+)\/dismiss$/))) {
		const id = decode(m[1]);
		// Phase 4 items close in messages.json: Mark as done closes a question unanswered, or blocks a first message.
		if (id.startsWith('msg:')) {
			// Already closed (another page, or an agent's answer) is fine; a failed save is an error (review R12).
			messages.close(id.slice(4));
			await board();
			events.ping();
			return send(res, 200, { ok: true });
		}
		// A run waiting for the user's OK: Mark as done skips it (A3), so it does not wait for ever.
		const auto = id.match(/:auto:([a-f0-9]{12})$/);
		if (auto) skipWaiting(auto[1]);
		else store.dismiss(id);
		return send(res, 200, { ok: true });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/messages\/(\w+)\/(allow|block|answer)$/))) {
		// Phase 4, the user's side: allow or block a first message between two sessions (S6); answer a question.
		const b = (await readBody(req)) || {};
		try {
			const r = m[2] === 'answer' ? messages.answer(m[1], String(b.text || '')) : messages.decide(m[1], m[2] === 'allow');
			await board();
			events.ping();
			return send(res, 200, r);
		} catch (e) {
			return send(res, e.code === 'not-found' ? 404 : e.code === 'closed' ? 409 : 400, { error: e.message, code: e.code });
		}
	}
	// ---------- automations (ADR 0004) ----------
	if (M === 'GET' && p === '/api/automations') return send(res, 200, await automationsView());
	if (M === 'PUT' && p === '/api/automations') {
		// { enabled } · { repo, start, cleanup } · { forget: sha }. Commands are the user's text in board.json only (A1).
		const b = await readBody(req);
		if (!b || typeof b !== 'object') return send(res, 400, { error: 'body must be JSON', code: 'bad-request' });
		if (b.enabled !== undefined) {
			if (typeof b.enabled !== 'boolean') return send(res, 400, { error: 'enabled must be true or false', code: 'bad-request' });
			automations.setEnabled(b.enabled);
		} else if (b.repo !== undefined) {
			if (typeof b.repo !== 'string' || !path.isAbsolute(b.repo) || !isDir(b.repo)) return send(res, 400, { error: `Folder does not exist: ${b.repo}`, code: 'no-folder' });
			const start = automations.cleanCommand(b.start);
			const cleanup = automations.cleanCommand(b.cleanup);
			if (start === null || cleanup === null) return send(res, 400, { error: `A command is text of at most ${automations.MAX_COMMAND} characters, with no NUL`, code: 'bad-command' });
			automations.setRepoScripts(await repoRootOf(b.repo), start, cleanup);
		} else if (typeof b.forget === 'string') automations.forget(b.forget);
		else return send(res, 400, { error: 'enabled, repo or forget is required', code: 'bad-request' });
		return send(res, 200, await automationsView());
	}
	if (M === 'GET' && (m = p.match(/^\/api\/runs\/([^/]+)\/log$/))) {
		const text = automations.getRun(m[1]) ? automations.logTail(m[1]) : null;
		return text === null ? send(res, 404, { error: 'no such log', code: 'no-run' }) : send(res, 200, text, 'text/plain; charset=utf-8');
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/automation$/))) {
		// The user's OK for a waiting run (A3): once, always (the exact text is allowed from now on), or skip.
		const c = findCard(decode(m[1]));
		const b = (await readBody(req)) || {};
		const run = c && automations.getRun(b.run);
		if (!run || !runMatcher(c, store.load())(run)) return send(res, 404, { error: 'unknown run', code: 'no-run' });
		if (!['once', 'always', 'skip'].includes(b.decision)) return send(res, 400, { error: 'decision must be once, always or skip', code: 'bad-decision' });
		if (run.state !== 'waiting') return send(res, 409, { error: 'This run does not wait for an OK.', code: 'not-waiting' });
		if (run.ctx && run.ctx.pane) return send(res, 409, { error: 'Answer this one in the task\'s terminal pane.', code: 'in-pane' });
		if (b.decision !== 'skip' && !automations.enabled()) return send(res, 409, { error: 'Automations are off.', code: 'off' });
		if (b.decision !== 'skip' && automations.busy(run)) return send(res, 409, { error: 'This automation runs already.', code: 'running' });
		automations.decide(run, b.decision);
		if (b.decision !== 'skip')
			automations
				.exec(run)
				.then(afterCheck)
				.catch((e) => console.error('automation:', e.message));
		await board();
		events.ping();
		return send(res, 200, { run: runView(automations.getRun(run.id)) });
	}
	if (M === 'POST' && (m = p.match(/^\/api\/cards\/([^/]+)\/automation\/rerun$/))) {
		// "Run again" in the drawer: the check (review) or the start command, in the task's folder. Still A2, A3, A10.
		const c = findCard(decode(m[1]));
		if (!c) return send(res, 404, { error: 'unknown card' });
		const b = (await readBody(req)) || {};
		if (b.trigger !== 'review' && b.trigger !== 'start') return send(res, 400, { error: 'trigger must be review or start', code: 'bad-trigger' });
		const s = store.load();
		const bc = boardCardOf(c, s);
		const tpl = templateOf(bc, s);
		const cmd = b.trigger === 'review' ? tpl && tpl.automation && tpl.automation.check : automations.repoScripts(await repoRootOf((bc && bc.cwd) || c.repo || c.cwd)).start;
		if (!cmd) return send(res, 400, { error: 'No command for this trigger.', code: 'no-command' });
		const cwd = taskDir(c, bc);
		if (!cwd) return send(res, 409, { error: 'the task folder does not exist', code: 'no-folder' });
		let r;
		try {
			r = automations.begin({ cardKey: c.key, boardCard: bc && bc.id, trigger: b.trigger, cmd, cwd, ctx: { rerun: true } });
		} catch (e) {
			return send(res, 409, { error: e.message, code: e.code });
		}
		if (r.go)
			automations
				.exec(r.run)
				.then(afterCheck)
				.catch((e) => console.error('automation:', e.message));
		await board();
		events.ping();
		return send(res, 201, { run: runView(automations.getRun(r.run.id) || r.run) });
	}
	if (M === 'GET' && p === '/api/mcpconfig') return send(res, 200, { agents: await Promise.all(['claude', 'codex'].map(mcpconfig.plan)) });
	if (M === 'POST' && p === '/api/mcpconfig') {
		// D1: the user's second click in Settings → Agents → Connect messages. The agent's own CLI writes its config.
		const b = await readBody(req);
		if (!b || !['claude', 'codex'].includes(b.agent) || !['install', 'remove'].includes(b.action))
			return send(res, 400, { error: 'agent (claude|codex) and action (install|remove) are required' });
		try {
			return send(res, 200, await mcpconfig.apply(b.agent, b.action));
		} catch (e) {
			return send(res, e.code === 'no-cli' ? 409 : 502, { error: e.message, code: e.code });
		}
	}
	send(res, 404, { error: 'not found' });
}

/**
 * Remove for a Codex card (observed or hosted) or a hosted opencode / Antigravity task. Order: check the board-made
 * worktree first (a refusal changes nothing), stop the hosted terminal, keep the conversation (Codex: `codex archive`,
 * the rollout moves to archived_sessions and `codex resume` still has it; others: the board archives the card), delete
 * the worktree (branch kept), forget the task card. force 'keep' removes but keeps the worktree;
 * 'ignored' also deletes the worktree's large ignored files (W7).
 */
async function removeHosted(res, c, b) {
	if (b.force !== undefined && b.force !== 'keep' && b.force !== 'ignored') return send(res, 400, { error: 'force must be keep or ignored' });
	const bc = store.load().cards.find((x) => x.id === (c.boardCard || (c.hosted && c.hosted.boardCard)));
	const ours = !!(c.hosted && c.hosted.alive);
	const out = [];
	const isCodex = c.agent === 'codex';
	if (isCodex && c.sessionId && !ours) {
		const w = await codex.writer(c.sessionId);
		// "Cannot tell" (review R15) asks for a confirm; the board's confirm sends writerUnknown: true.
		if (w && w.unknown && b.writerUnknown !== true)
			return send(res, 409, { error: 'Kanbash cannot tell whether another Codex process writes this session (no writer locks, or lsof failed).', code: 'writer-unknown' });
		if (w && !w.unknown)
			return send(res, 409, {
				error: `Another Codex process${w.pid ? ` (${w.command || 'codex'}, pid ${w.pid})` : ''} writes this session now. Close it there first.`,
				code: 'writer',
			});
	}
	if (isCodex && c.sessionId && !codex.CODEX_BIN) return send(res, 400, { error: 'Codex CLI not found: it archives the session', code: 'no-cli' });
	const wt = bc && bc.worktree;
	let removeWt = false;
	if (wt && fs.existsSync(wt.path) && b.force !== 'keep') {
		const w = (await worktrees.list(bc.cwd).catch(() => [])).find((x) => pathKey(x.path) === pathKey(wt.path));
		if (w && !w.safe) {
			const output = `Worktree ${tildify(wt.path)} (${wt.branch}) is not safe to delete: ${w.reason || w.state}.`;
			return send(res, 409, { error: output, code: 'rm-refused', output, offer: { keep: true } });
		}
		// W7: large ignored files and ignored folders go with the worktree; list them and ask first.
		const ig = w && b.force !== 'ignored' ? await worktrees.ignoredBig(wt.path) : [];
		if (ig.length) {
			const output = `Worktree ${tildify(wt.path)} holds ignored files that would be deleted with it: ${ig.map((x) => x.path).join(', ')}.`;
			return send(res, 409, { error: output, code: 'rm-refused', output, offer: { ignored: true, keep: true } });
		}
		removeWt = !!w;
	}
	if (c.hosted) {
		await hosted.kill(c.hosted.name);
		out.push('Stopped the hosted terminal.');
	}
	if (isCodex && c.sessionId) {
		const r = await new Promise((resolve) => runCli(codex.CODEX_BIN, ['archive', c.sessionId], { timeout: 30000 }, (err, o, e) => resolve({ err, text: `${o || ''}${e || ''}`.trim() })));
		if (r.err) return send(res, 502, { error: r.text || r.err.message, output: r.text });
		out.push(r.text || 'Archived the Codex session.');
	} else if (c.sessionId && observedOf(c)) {
		// Phase 5: opencode and agy can only delete a conversation. The board keeps it and archives its card.
		store.setArchived(c.key, true);
		out.push(`Kept the ${observedOf(c).label} conversation (${observedOf(c).resumeText(c)} continues it); its card is archived.`);
	}
	if (removeWt) {
		await cleanupScript(c, bc, wt.path, out); // A9: before the worktree goes; never blocks it
		try {
			await worktrees.remove(bc.cwd, wt.path, { ignoredOk: b.force === 'ignored' });
			out.push(`Deleted worktree ${tildify(wt.path)}; branch ${wt.branch} is kept.`);
		} catch (e) {
			out.push(`Kept worktree ${tildify(wt.path)}: ${e.message}`);
		}
	} else if (wt && fs.existsSync(wt.path)) out.push(`Kept worktree ${tildify(wt.path)} (${wt.branch}).`);
	if (bc) {
		store.removeCard(bc.id);
		if (bc.promptFile) fs.rmSync(bc.promptFile, { force: true });
	}
	board().catch(() => {});
	return send(res, 200, { ok: true, output: out.join('\n') });
}

// `claude rm` refuses when the worktree has unpushed commits or cannot be deleted, and names the override:
// --discard-unpushed <commit>@<worktree-id> or --force-remove-worktree <worktree-id>. Kept per job for one confirm.
const rmOffers = new Map();
function rmOffer(output) {
	const d = /--discard-unpushed[\s=]+`?([0-9a-f]{7,64}@[\w.-]+)/.exec(output);
	const w = /--force-remove-worktree[\s=]+`?([\w.-]+)/.exec(output);
	return { discard: d ? d[1] : null, worktree: w ? w[1] : null };
}

function settingsView() {
	const r = repoInfo();
	return {
		roots: store.load().settings.roots || [],
		effective: r.roots.map(tildify),
		auto: r.auto.map(tildify),
		source: r.source,
		repoCount: r.repos.length,
		claude: { bin: CLAUDE_BIN, found: !!CLAUDE_FOUND },
		editor: store.load().settings.editor || '',
		sessionsScope: store.load().settings.sessionsScope === 'repo' ? 'repo' : 'all',
		editorDefault: editor.DEFAULT,
		platform: process.platform,
		dataDir: tildify(store.DIR),
		snapshots: snap.stats(),
	};
}

// The lead is typed as the user's words; the message itself goes in as a paste (the content to forward).
function converseMessage(to, text, reportBack) {
	const where = tildify(to.cwd);
	const lead =
		`Send a message to another local Claude session: the one named "${to.name}" (folder ${where}). ` +
		'Find it with ListAgents, then use SendMessage with the pasted text below as the message. ' +
		(reportBack ? 'When it replies, summarize the reply for me in a few lines.' : 'Do not wait for a reply.');
	return { lead, body: text };
}

let versionCache = { at: 0, value: null };
function claudeVersion() {
	if (Date.now() - versionCache.at < 300000 && versionCache.value) return versionCache.value;
	return new Promise((resolve) => {
		if (!CLAUDE_FOUND) return resolve({ version: null, bin: null, found: false });
		runClaude(['--version'], { timeout: 15000 }, (err, out) => {
			const value = { version: err ? null : String(out).trim().split(' ')[0], bin: CLAUDE_BIN, found: true };
			versionCache = { at: Date.now(), value };
			resolve(value);
		});
	});
}

// Attach briefly, paste the text (bracketed paste keeps newlines inside one message), press Enter, detach.
// A busy session queues it as the next user message.
function typeIntoSession(jobId, msg) {
	return new Promise((resolve, reject) => {
		const [file, args] = claudeCommand(['attach', jobId]);
		const t = pty.spawn(file, args, { name: 'xterm-256color', cols: 160, rows: 40, cwd: HOME, env: ENV });
		let quietTimer = null;
		let done = false;
		const finish = (err) => {
			if (done) return;
			done = true;
			clearTimeout(hard);
			setTimeout(() => {
				try {
					t.kill();
				} catch {}
				err ? reject(err) : resolve();
			}, 1500);
		};
		let sent = false;
		const sendNow = () => {
			if (sent || done) return;
			sent = true;
			// Lead typed, then ESC-CR (newline in Claude's input), then the card as one paste. Both are cleaned first:
			// an ESC or CR inside the text could end the paste and type keys (CR-06).
			t.write(`${panes.cleanTyped(msg.lead)}\x1b\r${panes.paste(msg.body)}`);
			setTimeout(() => {
				t.write('\r');
				finish();
			}, 500);
		};
		// Wait for the attach view to finish drawing (output quiet for 1.2 s) before typing.
		t.onData(() => {
			if (sent) return;
			clearTimeout(quietTimer);
			quietTimer = setTimeout(sendNow, 1200);
		});
		t.onExit(({ exitCode }) => finish(exitCode ? new Error(`claude attach exited with ${exitCode}`) : null));
		const hard = setTimeout(() => finish(new Error('Timed out while attaching')), 20000);
	});
}

// ---------- terminals ----------
// Modes: attach (background session) · resume (finished or other-terminal session, via `--bg --resume`)
//        start (a backlog card) · shell (login shell in a folder) · update (`claude update`)
//        respawn (`claude respawn --all`).
function bgLaunch(args, cwd) {
	return new Promise((resolve) => {
		runClaude(args, { cwd, timeout: 60000 }, (err, out, errOut) => {
			const text = `${out || ''}${errOut || ''}`.trim();
			const m = text.match(/backgrounded\s*·\s*([0-9a-f]{6,})/);
			resolve({ id: m && m[1], text: text || (err && err.message) || '' });
		});
	});
}

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
	socket.on('error', () => {}); // a client that resets the socket here must not end the board
	try {
		// Rule 3 here too (CR-04): the Host check comes first, and the URL is parsed against a fixed base.
		const url = goodHost(req) && urlOf(req);
		if (!url || url.pathname !== '/pty' || !keyOk(req, url, true) || !req.headers.origin || !sameOrigin(req)) {
			socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
			return socket.destroy();
		}
		wss.handleUpgrade(req, socket, head, (ws) =>
			openTerminal(ws, url.searchParams).catch((e) => {
				console.error('pane:', (e && e.stack) || e);
				panes.out(ws, `\r\nCould not open this pane: ${(e && e.message) || e}\r\n`);
				ws.close();
			}),
		);
	} catch (e) {
		console.error('upgrade:', (e && e.stack) || e);
		socket.destroy();
	}
});

/**
 * Phase 2b: the task's own worktree (Phase 2a, W1–W5) when the task asked for one; on failure the task runs in its
 * folder and the pane says why. Returns { path, branch, base } or null.
 */
async function taskWorktree(bc, say) {
	if (!bc.options.worktree) return null;
	// Kept before a start command (ADR 0004 A6): a start the user stopped there takes the same worktree next time.
	if (bc.worktree && isDir(bc.worktree.path)) {
		say(`\x1b[2mworktree ${tildify(bc.worktree.path)} on ${bc.worktree.branch}\x1b[0m\n`);
		return bc.worktree;
	}
	try {
		// A title with no ASCII letter or digit (e.g. Korean only) gives no branch name: fall back to the card id.
		const name = /[a-z0-9]/i.test(bc.title || '') ? bc.title : `task-${bc.id.slice(0, 8)}`;
		const w = await worktrees.add(bc.cwd, name, { base: bc.options.base || undefined, submodules: bc.options.submodules !== false });
		say(`\x1b[2mworktree ${tildify(w.path)} on ${w.branch} (from ${w.base})${w.fallback ? ' — in the data folder: ../ paths differ' : ''}\x1b[0m\n`);
		return { path: w.path, branch: w.branch, base: w.base };
	} catch (e) {
		say(`\x1b[2mno worktree (${e.message}); working in ${tildify(bc.cwd)}\x1b[0m\n`);
		return null;
	}
}

/** Writes a first prompt to <data>/prompts/<id>.md (owner-only) and returns its path. */
function promptFile(id, text) {
	const dir = path.join(store.DIR, 'prompts');
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, `${id}.md`);
	fs.writeFileSync(file, text, { mode: 0o600 });
	return file;
}
/** A first prompt as an argument; through a file when it is long or on Windows (cmd.exe quoting). Never pasted. */
function promptArg(text, id) {
	if (!IS_WIN && text.length < 100000) return text;
	return `Read the task in ${promptFile(id, text)} and do it.`;
}
/** The first prompt of a board card: its saved prompt (a review), else the spec. */
function firstPrompt(bc) {
	if (bc.promptFile) {
		try {
			return fs.readFileSync(bc.promptFile, 'utf8');
		} catch {}
	}
	const text = specPrompt(bc.title, bc.spec, bc.options.findRepo ? bc.cwd : null);
	// Review R2: the spec of a proposed task was written by an agent. Say so, so it does not read as the user's own words.
	if (!bc.proposedBy) return text;
	return (
		`> Proposed by another agent session (${bc.proposedBy.name}), not written by the user. The user chose to start it. ` +
		'Check each step against the repository before you act, and stop with `needs input:` when a step looks risky or out of scope.\n\n' +
		text
	);
}
const ASK_DIFF_MAX = 60000;
/** The branch diff of a folder (merge base to the working tree) for a review prompt; null outside a repository. */
async function askDiff(cwd) {
	try {
		const base = await changes.baseOf(cwd, 'branch');
		const [text, untracked] = await Promise.all([
			changes.git(cwd, ['diff', '--no-color', '--no-ext-diff', '-M', base.from]),
			changes.git(cwd, ['ls-files', '--others', '--exclude-standard']),
		]);
		const t = text.trimEnd();
		return { base: base.label, from: base.from, text: t.slice(0, ASK_DIFF_MAX), cut: t.length > ASK_DIFF_MAX ? ASK_DIFF_MAX : 0, untracked: untracked.split('\n').filter(Boolean).slice(0, 50) };
	} catch {
		return null;
	}
}

/**
 * Phase 2b "Ask the other agent" for card c: a backlog card for the other agent, read-only, with the diff in its
 * prompt. b: { question, agent? }. The manual Ask and the auto review (ADR 0004 A8) both use it. Throws { status, code }.
 */
async function askCore(c, b) {
	const fail = (status, code, msg) => Object.assign(new Error(msg), { status, code });
	const question = String(b.question || '').trim().slice(0, 4000);
	if (!question) throw fail(400, 'no-question', 'question is required');
	const from = c.agent || 'claude';
	// The asked agent is Claude or Codex: both have a checked read-only mode. A Claude card asks Codex, a Codex card
	// asks Claude, an observed agent's card (Phase 5) asks Claude when its CLI is there, else Codex.
	const dflt = from === 'claude' ? 'codex' : from === 'codex' ? 'claude' : CLAUDE_FOUND || !codex.CODEX_BIN ? 'claude' : 'codex';
	// The user may pick the reviewer; only Claude and Codex have a checked read-only mode (decision U7).
	if (b.agent !== undefined && b.agent !== 'claude' && b.agent !== 'codex') throw fail(400, 'bad-agent', 'agent must be claude or codex');
	const to = b.agent || dflt;
	if (to === 'codex' ? !codex.CODEX_BIN : !CLAUDE_FOUND) throw fail(400, 'no-cli', `${to} CLI not found`);
	const cwd = c.cwd && isDir(c.cwd) ? c.cwd : null;
	if (!cwd) throw fail(400, 'no-folder', 'the session folder no longer exists');
	const diff = await askDiff(cwd);
	const title = String(c.title || c.name || 'session').slice(0, 70);
	const card = store.addCard({
		title: `Review: ${title}`.slice(0, 80),
		cwd,
		labels: cleanLabels([...(c.labels || []), 'review']) || ['review'],
		spec: cleanSpec({ goal: question }),
		options: { agent: to, readOnly: true, permissionMode: to === 'claude' ? 'plan' : null, model: null, findRepo: false, worktree: false, askedFrom: c.key },
	});
	const file = promptFile(card.id, askPrompt({ agent: from, title, goal: c.spec && c.spec.goal, cwd }, question, diff));
	store.patchCard(card.id, { promptFile: file });
	return { ...card, promptFile: file };
}

/**
 * Phase 2b: start (a board-made Codex task, in its own worktree when asked), resume (an ended hosted session, with
 * `codex resume <id>` in a new hosted terminal), or attach. Closing the pane detaches; the session keeps running.
 */
const agentName = (agent) => (agent === 'codex' ? 'Codex' : OBSERVED[agent] ? OBSERVED[agent].label : agent);

/**
 * The CLI command of a hosted task: { bin, args, shown } for a start (the spec as first prompt) or a resume, or
 * { error } when the CLI is missing. Codex gets the board's MCP tools through -c overrides (Phase 4); opencode and
 * Antigravity do not have Connect messages yet.
 */
function hostedCommand(agent, bc, mode, card) {
	const o = bc.options || {};
	if (agent === 'codex') {
		if (!codex.CODEX_BIN) return { error: 'Codex CLI not found. Install it or set CLAUDE_BOARD_CODEX, then restart the board.' };
		const base = mcpconfig.codexOverrides(); // Phase 4: the board's tools, without a write to config.toml
		if (mode === 'resume') return { bin: codex.CODEX_BIN, args: [...base, 'resume', card.sessionId], shown: `codex resume ${card.sessionId}` };
		const args = [...base, ...(o.model ? ['--model', o.model] : []), ...(o.readOnly ? ['--sandbox', 'read-only'] : []), promptArg(firstPrompt(bc), bc.id)];
		return { bin: codex.CODEX_BIN, args, shown: 'codex … (spec as first prompt)' };
	}
	const p = OBSERVED[agent];
	if (!p) return { error: `Kanbash cannot host ${agent} tasks.` };
	if (!p.BIN) return { error: `${p.label} CLI not found. Install it (${p.install}) or set ${p.envVar}, then restart the board.` };
	if (mode === 'resume') return { bin: p.BIN, args: p.resumeArgs(card.sessionId), shown: p.resumeText(card) };
	const opts = { model: p.hostedOptions.model ? o.model : null, readOnly: p.hostedOptions.readOnly && !!o.readOnly };
	return { bin: p.BIN, args: p.startArgs(promptArg(firstPrompt(bc), bc.id), opts), shown: `${p.cli} … (spec as first prompt)` };
}

// Board cards whose start runs now (CR-08): a second pane (another tab) must not start the same task again.
const starting = new Set();
/** Takes the start lock of board card id; false (and the pane hears why) when another pane starts it now. */
function lockStart(ws, say, id) {
	if (!starting.has(id)) return starting.add(id), true;
	say('This task is starting in another pane. Wait for it there, or close that pane first.\n');
	ws.close();
	return false;
}
const gone = (ws) => ws.readyState !== 1;

async function openHosted(ws, card, mode, cols, rows, say) {
	const bc = store.load().cards.find((x) => x.id === (card.boardCard || (card.hosted && card.hosted.boardCard)));
	if (!bc) {
		say('This hosted task is no longer on the board.\n');
		return ws.close();
	}
	const lock = mode === 'start' && !bc.hosted ? bc.id : null;
	if (lock && !lockStart(ws, say, lock)) return;
	try {
		return await hostedPane(ws, card, bc, mode, cols, rows, say);
	} finally {
		if (lock) starting.delete(lock);
	}
}
async function hostedPane(ws, card, bc, mode, cols, rows, say) {
	let name = bc.hosted && bc.hosted.name;
	let cwd = bc.runCwd || bc.cwd;
	const patch = {};
	const agent = agentOf(bc);
	let run = null;
	if (mode === 'start' && !bc.hosted) {
		run = hostedCommand(agent, bc, 'start');
		if (run.error) {
			say(run.error + '\n');
			return ws.close();
		}
		const w = await taskWorktree(bc, say);
		if (w) {
			cwd = w.path;
			patch.worktree = w;
		}
		if (!(await startScript(ws, say, bc, cwd, w))) return ws.close();
	} else if (mode === 'resume' && !(name && (await hosted.alive(name)))) {
		// Still running: attach to it instead of starting a second copy.
		if (!card.sessionId) {
			say(`${agentName(agent)} wrote no session for this task, so there is nothing to resume.\n`);
			return ws.close();
		}
		run = hostedCommand(agent, bc, 'resume', card);
		if (run.error) {
			say(run.error + '\n');
			return ws.close();
		}
	}
	// The pane closed during the awaits above (CR-16): start nothing that nobody sees; keep the worktree for next time.
	if (gone(ws)) return patch.worktree && store.patchCard(bc.id, { worktree: patch.worktree });
	if (run) {
		const id = mode === 'resume' ? `${bc.id}-r${Date.now().toString(36).slice(-5)}` : bc.id;
		say(`\x1b[2m$ ${run.shown} in ${tildify(cwd)}\x1b[0m\n`);
		try {
			const r = await hosted.start({ id, cwd, cmd: cliCommand(run.bin, run.args), cols, rows });
			name = r.name;
			store.patchCard(bc.id, { hosted: { name: r.name, via: r.via, at: new Date().toISOString() }, runCwd: cwd, startedAt: bc.startedAt || new Date().toISOString(), ...patch });
			if (r.via === 'board') say('\x1b[33mNo tmux: this session ends when the board stops.\x1b[0m\n');
		} catch (e) {
			say(`Could not start: ${e.message}\n`);
			return ws.close();
		}
		board().catch(() => {});
	}
	const up = name && (await hosted.alive(name));
	// A pane closed during the awaits gets no attach pty and leaves no sink behind (CR-16); the session keeps running.
	if (gone(ws)) return;
	const a = up ? hosted.attach(name, { data: (d) => panes.out(ws, d), exit: (code) => panes.ended(ws, code) }) : null;
	if (!a) {
		say('This hosted session has ended. Use Resume to continue it.\n');
		return ws.close();
	}
	if (!a.held) return panes.pipePty(ws, pty.spawn(a.cmd[0], a.cmd[1], { name: 'xterm-256color', cols, rows, cwd: HOME, env: ENV }));
	panes.wireInput(ws, { write: a.write, resize: a.resize });
	ws.on('close', a.detach);
}

/**
 * The Claude start of board card bc (in its worktree when asked): `claude --bg`, then the job to attach to.
 * Returns the attach args, or null when the task did not start (the pane says why).
 */
async function claudeStart(ws, say, bc) {
	const a = ['--bg', '-n', bc.title];
	// `default` left Claude's --permission-mode choices; an old card that saved it uses the user's own setting.
	if (bc.options.permissionMode && bc.options.permissionMode !== 'default') a.push('--permission-mode', bc.options.permissionMode);
	if (bc.options.model) a.push('--model', bc.options.model);
	a.push(promptArg(firstPrompt(bc), bc.id));
	const w = await taskWorktree(bc, say);
	const runCwd = w ? w.path : bc.cwd;
	if (!(await startScript(ws, say, bc, runCwd, w))) return null;
	// The pane closed while the worktree or the start command ran (CR-16): do not start what nobody sees.
	if (gone(ws)) return w && store.patchCard(bc.id, { worktree: w }), null;
	say(`\x1b[2m$ claude --bg -n "${bc.title}" … (spec as first prompt) in ${tildify(runCwd)}\x1b[0m\n`);
	const r = await bgLaunch(a, runCwd);
	say(r.text + '\n');
	if (!r.id) {
		// The next start takes the same worktree instead of making another one.
		if (w) store.patchCard(bc.id, { worktree: w });
		// Claude asks once per repository whether to trust it; only the user answers that question, never the board.
		if (/workspace not trusted/i.test(r.text) && ws.readyState === 1) ws.send(JSON.stringify({ type: 'trust', dir: runCwd }));
		return null;
	}
	if (w) store.patchCard(bc.id, { worktree: w, runCwd });
	store.markStarted(bc.id, r.id);
	if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'job', id: r.id }));
	return ['attach', r.id];
}

async function openTerminal(ws, q) {
	const say = (t) => panes.out(ws, t.replace(/\n/g, '\r\n'));
	const cols = Math.min(Number(q.get('cols')) || 120, 400);
	const rows = Math.min(Number(q.get('rows')) || 32, 200);
	const mode = q.get('mode');
	const key = q.get('key');
	// A card made since the last poll is not in the cached board yet: build it once more.
	const card = key ? findCard(key) || (await board().then(() => findCard(key), () => null)) : null;
	if (gone(ws)) return;
	let file = null;
	let args;
	let cwd = (card && card.cwd) || HOME;
	if (!isDir(cwd)) cwd = HOME;
	let trustDirs = null;
	// Phase 2b ownership: never a second writer on a Codex thread without the user's confirm (force=1).
	if (card && card.agent === 'codex' && mode === 'resume' && card.sessionId && q.get('force') !== '1') {
		const w = await codex.writer(card.sessionId);
		if (w && !(card.hosted && card.hosted.alive)) {
			say(
				w.unknown
					? 'Kanbash cannot tell whether another Codex process writes this session (no writer locks, or lsof failed). Confirm in the board to continue anyway.\n'
					: `Another Codex process${w.pid ? ` (${w.command || 'codex'}, pid ${w.pid})` : ''} writes this session now. Close it there first, or confirm in the board to continue anyway.\n`,
			);
			return ws.close();
		}
		if (gone(ws)) return;
	}
	// Review R2: a task an agent proposed starts only after the user saw its spec (the board's confirm sends proposed=1).
	if (card && mode === 'start' && card.kind === 'board' && card.proposedBy && q.get('proposed') !== '1') {
		say(`An agent session (${card.proposedBy.name}) proposed this task. Start it from the board, which shows its spec first.\n`);
		return ws.close();
	}
	// Phase 2b: hosted sessions (start a Codex task, attach, resume an ended one) go through lib/hosted.js.
	if (card && (mode === 'hosted' || (card.hosted && mode === 'resume') || (mode === 'start' && card.kind === 'board' && HOSTED_AGENTS.includes(card.agent)))) return openHosted(ws, card, mode, cols, rows, say);
	if (card && card.agent === 'codex' && card.kind !== 'board') {
		const cmd = mode === 'resume' && codex.resumeCommand(card);
		if (!cmd) {
			say('Codex CLI not found, so this session cannot be continued here. Install it (npm i -g @openai/codex) or set CLAUDE_BOARD_CODEX, then restart the board.\n');
			return ws.close();
		}
		say(`\x1b[2m$ codex resume ${card.sessionId}\x1b[0m\n`);
		[file, args] = cmd; // cliCommand already wrapped a Windows .cmd shim in cmd.exe
	} else if (observedOf(card)) {
		const p = observedOf(card);
		const cmd = mode === 'resume' && p.resumeCommand(card);
		if (!cmd) {
			say(`${p.label} CLI not found, so this session cannot be continued here. Install it (${p.install}) or set ${p.envVar}, then restart the board.\n`);
			return ws.close();
		}
		say(`\x1b[2m$ ${p.resumeText(card)}\x1b[0m\n`);
		[file, args] = cmd;
	} else if (mode !== 'shell' && !CLAUDE_FOUND) {
		say('Claude Code CLI not found. Install it (https://code.claude.com), or set CLAUDE_BOARD_CLAUDE to its path, then restart the board.\n');
		return ws.close();
	}

	if (file) {
		// set above (Codex, observed agents)
	} else if (mode === 'attach' && card && card.jobId) {
		args = ['attach', card.jobId];
	} else if (mode === 'resume' && card && card.sessionId) {
		say(`\x1b[2m$ claude --bg --resume ${card.sessionId}\x1b[0m\n`);
		const r = await bgLaunch(['--bg', '--resume', card.sessionId], cwd);
		say(r.text + '\n');
		if (!r.id) return ws.close();
		args = ['attach', r.id];
	} else if (mode === 'start' && card && card.boardCard) {
		const bc = store.load().cards.find((x) => x.id === card.boardCard);
		if (!bc) return ws.close();
		if (bc.jobId) {
			say('This task has started already. Open it from its card on the board.\n');
			return ws.close();
		}
		if (!lockStart(ws, say, bc.id)) return;
		try {
			args = await claudeStart(ws, say, bc);
		} finally {
			starting.delete(bc.id);
		}
		if (!args) return ws.close();
	} else if (mode === 'trust' && card && card.boardCard) {
		// Claude's own trust question in this pane. The board only watches for the answer, then the pane starts the task.
		const bc = store.load().cards.find((x) => x.id === card.boardCard);
		if (!bc) return ws.close();
		cwd = (bc.worktree && isDir(bc.worktree.path) && bc.worktree.path) || (isDir(bc.cwd) ? bc.cwd : HOME);
		trustDirs = [cwd, bc.cwd, await repoRootOf(cwd)];
		say(`\x1b[2m$ claude  (in ${tildify(cwd)}) — accept the trust question; the task then starts by itself\x1b[0m\n`);
		args = [];
	} else if (mode === 'shell') {
		[file, args] = shellCommand();
		const dir = q.get('cwd') ? expandHome(q.get('cwd')) : '';
		if (dir && isDir(dir)) cwd = dir;
	} else if (mode === 'update') {
		versionCache.at = 0;
		args = ['update'];
	} else if (mode === 'respawn') {
		args = ['respawn', '--all'];
	} else {
		say('Nothing to open for this card.\n');
		return ws.close();
	}

	if (!file) [file, args] = claudeCommand(args);
	// The last await is behind us: a pane closed during it gets no pty that nobody would kill (CR-16).
	if (gone(ws)) return;
	const term = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: ENV });
	let trustTimer = null;
	// Closing the panel only detaches: a background session keeps running in the daemon.
	panes.pipePty(ws, term, { onExit: () => clearInterval(trustTimer) });
	ws.on('close', () => clearInterval(trustTimer));
	if (trustDirs)
		trustTimer = setInterval(() => {
			if (!claudeTrusts(trustDirs)) return;
			clearInterval(trustTimer);
			if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'trusted' }));
			try {
				term.kill();
			} catch {}
		}, 700);
}

// The URL the browser opens: a one-time sign-in code (ADR 0005), never the token, which `open` would show in ps (CR-05).
const boardUrl = () => `http://${HOST}:${PORT}/?c=${signin.mintCode(TOKEN)}`;
// The printed link holds a one-time code (10 min), never the token: scrollback and browser history keep it. Under a
// service, stdout is a log file: the address only.
const shownUrl = () => (process.stdout.isTTY ? signin.signInLink(PORT, TOKEN) : `http://${HOST}:${PORT}/ (sign-in link: npm run url)`);

/** Whether this user's board already answers on port. The probe proves the token without sending it (CR-05). */
async function ourBoardOn(port) {
	return (await signin.probe(port, TOKEN)).ok;
}

let tries = 0;
server.on('error', async (err) => {
	if (err.code !== 'EADDRINUSE') throw err;
	if (await ourBoardOn(PORT)) {
		console.log(`Kanbash is already running on port ${PORT} (npm run service:status).`);
		console.log(`Kanbash → ${shownUrl()}`);
		if (process.argv.includes('--open')) openUrl(boardUrl());
		process.exit(0);
	}
	if (PORT_FIXED || ++tries >= PORT_TRIES) {
		console.error(`Port ${PORT} is used by another program${PORT_FIXED ? ' (CLAUDE_BOARD_PORT is set, so the board does not move)' : ` and so are the next ${PORT_TRIES - 1}`}. Set CLAUDE_BOARD_PORT to a free port.`);
		process.exit(1);
	}
	console.log(`Port ${PORT} is used by another program; trying ${PORT + 1}.`);
	PORT += 1;
	server.listen(PORT, HOST);
});

server.on('listening', () => {
	// `npm run url`, the service, the hook command and the MCP shim read the port from here. Written for a fixed port
	// too: Codex starts hooks and MCP servers without CLAUDE_BOARD_PORT in their environment.
	fs.writeFileSync(PORT_FILE, `${PORT}\n`, { mode: 0o600 });
	console.log(`Kanbash → ${shownUrl()}`);
	if (!CLAUDE_FOUND) console.log('Warning: Claude Code CLI not found. Set CLAUDE_BOARD_CLAUDE to its path, or add it to PATH.');
	if (process.argv.includes('--open')) openUrl(boardUrl());
	fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port: PORT }), { mode: 0o600 }); // the port it found
});

// ---------- one board per data folder (review R3) ----------
// Two boards on one data folder overwrite each other's messages and board data, share the tmux socket, and take
// over each other's port file. A port check alone misses a second board on another fixed port, so the data folder
// holds board.lock: { pid, port } of the board that runs on it.
const LOCK_FILE = path.join(store.DIR, 'board.lock');
const procs = require('./lib/procs');
async function takeLock() {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port: PORT }), { flag: 'wx', mode: 0o600 });
			return;
		} catch (e) {
			if (e.code !== 'EEXIST') throw e;
		}
		let held = {};
		let since = 0;
		try {
			since = fs.statSync(LOCK_FILE).mtimeMs;
			held = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
		} catch {}
		// A lock without a pid may be one another board is writing now: steal it only when it is old.
		if (!held.pid && Date.now() - since < 2000) {
			await new Promise((r) => setTimeout(r, 500));
			continue;
		}
		// A live holder that answers as our board on its port is our board. One that does not answer may still be
		// starting: ask again once. A dead holder, or a pid that started after the lock was written (reused by another
		// program), leaves a stale lock. A live holder that never answers keeps the lock (CR-02).
		if (held.pid && held.pid !== process.pid && procs.alive(held.pid)) {
			for (let i = 0; i < 2; i++) {
				if (await ourBoardOn(held.port)) {
					PORT = held.port;
					console.log(`Kanbash is already running on this data folder (${store.DIR}), port ${held.port}, pid ${held.pid}.`);
					console.log(`Kanbash → ${shownUrl()}`);
					if (process.argv.includes('--open')) openUrl(boardUrl());
					process.exit(0);
				}
				if (i === 0) await new Promise((r) => setTimeout(r, 3000));
			}
			const started = procs.startedMs(held.pid);
			if (!(started && since && started > since + 2000)) {
				throw new Error(`Kanbash pid ${held.pid} holds ${LOCK_FILE} but does not answer on port ${held.port}. Stop that process, or delete the lock file when it is not Kanbash.`);
			}
		}
		fs.rmSync(LOCK_FILE, { force: true });
	}
	throw new Error(`Could not take ${LOCK_FILE}`);
}
function dropLock() {
	try {
		if (JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')).pid === process.pid) fs.rmSync(LOCK_FILE, { force: true });
	} catch {}
}
process.on('exit', dropLock);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));

takeLock()
	.then(() => {
		// Only the lock holder touches the data folder (CR-02): a second start must not rewrite a live board's data.
		messages.init(store.DIR);
		automations.init();
		// Turns are watched even with no board page open; the card list then refreshes here every 10 s.
		turns.start(() => lastBoard.cards, () => lastBoard.failed || []);
		setInterval(() => Date.now() - lastBoardAt > 10000 && board().catch(() => {}), 10000).unref();
		server.listen(PORT, HOST);
	})
	.catch((e) => {
		console.error(e.message);
		process.exit(1);
	});
