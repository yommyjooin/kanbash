// Code changes of a session folder, from git (plan docs/plans/changes-view.md). Read-only: never touches the index,
// the stash or the working tree. Board polls read cached totals and never wait for git (rule 3).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');
const { ENV, CLAUDE_DIR, pathKey } = require('./platform');
const snap = require('./snapshot');
const os = require('os');

const MODES = ['turn', 'uncommitted', 'branch'];
const PATCH_LINES = 3000; // a longer patch is cut unless the client asks for all
const PATCH_ALL_LINES = 50000;
const TTL_MS = 15000;
const MAX_PARALLEL = 3;
const MAX_UNTRACKED = 200; // a folder full of build output is not "changes"
const MAX_COUNT_BYTES = 1024 * 1024; // count lines of untracked files up to this size

// Two queues (CR-23): a request the user waits for (a Changes view, a base pick) runs before background refreshes
// (totals, repository lookups, pull requests, overlaps). Code inside background() runs as background work.
const bg = new AsyncLocalStorage();
const background = (fn) => bg.run(true, fn);
let running = 0;
const queue = { user: [], background: [] };
function next() {
	const go = queue.user.shift() || queue.background.shift();
	if (go) go();
}
function git(cwd, args) {
	const lane = bg.getStore() ? queue.background : queue.user;
	return new Promise((resolve, reject) => {
		const go = () => {
			running++;
			execFile('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { env: GIT_ENV, timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
				running--;
				next();
				if (err) reject(err);
				else resolve(out);
			});
		};
		if (running < MAX_PARALLEL) go();
		else lane.push(go);
	});
}
// Reads must not take the repository's index.lock (a plain `git diff` may refresh the index and collide with the
// user's own commit). Only the board's git calls get this; terminals keep the user's environment.
const GIT_ENV = { ...ENV, GIT_OPTIONAL_LOCKS: '0' };
const tryGit = (cwd, args) => git(cwd, args).then((s) => s.trim(), () => null);

/**
 * The branch the work will merge into: { name, rule } or null. Only local refs are read (any git host, no network).
 * rule 'remote': 1. HEAD of the remote the current branch tracks; 2. `origin`'s, then any remote's HEAD.
 * rule 'local': 3. `init.defaultBranch`, main, master, trunk, develop.
 * rule 'guess': 4. the nearest branch (P7): fewest own commits since it, among the 30 newest branches.
 */
async function defaultBranch(cwd) {
	const sig = await refsSig(cwd);
	const hit = branchCache.get(cwd);
	if (hit && sig && hit.sig === sig && Date.now() - hit.at < BRANCH_TTL_MS) return hit.p;
	const p = findDefaultBranch(cwd);
	branchCache.delete(cwd);
	if (sig) branchCache.set(cwd, { sig, at: Date.now(), p });
	if (branchCache.size > 500) branchCache.delete(branchCache.keys().next().value);
	p.catch(() => branchCache.delete(cwd));
	return p;
}
async function findDefaultBranch(cwd) {
	// The tracked remote from config (a remote name may contain '/'); '.' means a local branch.
	const branch = await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
	const tracked = branch && (await tryGit(cwd, ['config', '--get', `branch.${branch}.remote`]));
	const remotes = [...new Set([tracked !== '.' && tracked, 'origin'].filter(Boolean))];
	for (const r of remotes) {
		const head = await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${r}/HEAD`]);
		if (head) return { name: head, rule: 'remote' };
	}
	const any = await tryGit(cwd, ['for-each-ref', '--format=%(symref:short)', 'refs/remotes/*/HEAD']);
	const first = any && any.split('\n').find(Boolean);
	if (first) return { name: first, rule: 'remote' };
	const configured = await tryGit(cwd, ['config', '--get', 'init.defaultBranch']);
	for (const b of [...new Set([configured, 'main', 'master', 'trunk', 'develop'].filter(Boolean))])
		if (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return { name: b, rule: 'local' };
	const near = await nearestBranch(cwd, branch);
	return near ? { name: near, rule: 'guess' } : null;
}

// cwd -> { sig, at, p }: defaultBranch (with its nearest-branch guess, 30+ git calls) until the refs it reads change,
// or BRANCH_TTL_MS at most. At most 500 folders; the oldest goes first (CR-23).
const BRANCH_TTL_MS = 5 * 60 * 1000;
const branchCache = new Map();
const gitDirs = new Map(); // cwd -> { git, common }: where a folder's HEAD and refs live (a worktree's .git is a file)
/**
 * A signature of what defaultBranch reads: HEAD and the ref it points at, packed refs, branch and remote folders,
 * remote HEADs and the config. Null when the folder is not in a repository (then nothing is cached).
 */
async function refsSig(cwd) {
	if (!gitDirs.has(cwd)) {
		const out = await tryGit(cwd, ['rev-parse', '--git-dir', '--git-common-dir']);
		const [g, c] = out ? out.split('\n').map((x) => path.resolve(cwd, x)) : [];
		if (gitDirs.size > 500) gitDirs.delete(gitDirs.keys().next().value);
		gitDirs.set(cwd, g ? { git: g, common: c || g } : null);
	}
	const d = gitDirs.get(cwd);
	if (!d) return null;
	const mt = (p) => {
		try {
			return fs.statSync(p).mtimeMs;
		} catch {
			return 0;
		}
	};
	let head = '';
	try {
		head = fs.readFileSync(path.join(d.git, 'HEAD'), 'utf8').trim();
	} catch {}
	const ref = /^ref: (refs\/.+)$/.exec(head);
	const remotes = path.join(d.common, 'refs', 'remotes');
	const parts = [head, ref ? mt(path.join(d.common, ref[1])) : 0, ...['packed-refs', 'config', 'refs/heads', 'refs/remotes'].map((f) => mt(path.join(d.common, f)))];
	for (const r of safeList(remotes)) parts.push(r, mt(path.join(remotes, r, 'HEAD')));
	return parts.join('|');
}
function safeList(d) {
	try {
		return fs.readdirSync(d);
	} catch {
		return [];
	}
}

/** Local and remote branches, newest commit first (names as git shows them, e.g. `dev`, `origin/release/2.x`). */
async function branchList(cwd, count = 200) {
	// %(symref) is set on refs/remotes/<r>/HEAD, which the short form names just "<r>": a pointer, not a branch.
	// Name first: the output is trimmed, which would eat a leading empty field on the first line.
	const out = await tryGit(cwd, ['for-each-ref', '--sort=-committerdate', `--count=${count}`, '--format=%(refname:short)\t%(symref)', 'refs/heads', 'refs/remotes']);
	return (out || '')
		.split('\n')
		.map((l) => l.split('\t'))
		.filter(([b, sym]) => b && !sym)
		.map(([b]) => b);
}

/**
 * The branch HEAD most likely started from: among the 30 newest branches, the one with the fewest commits on HEAD
 * that it lacks; ties go to the one HEAD lacks fewest commits of. Skips the current branch, its upstream, and branches
 * that grew out of HEAD (HEAD lacks nothing of theirs but they have more): those are children, not the base.
 */
async function nearestBranch(cwd, current) {
	const upstream = await tryGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
	let best = null;
	for (const b of await branchList(cwd, 30)) {
		if (b === current || b === upstream) continue;
		const lr = await tryGit(cwd, ['rev-list', '--left-right', '--count', `HEAD...${b}`]);
		if (!lr) continue;
		const [mine, theirs] = lr.split(/\s+/).map(Number);
		if (mine === 0 && theirs > 0) continue; // a branch on top of HEAD
		if (!best || mine < best.mine || (mine === best.mine && theirs < best.theirs)) best = { name: b, mine, theirs };
	}
	return best && best.name;
}

// The user's choice of base per repository (P7): Settings key = git common dir, shared by all worktrees.
const commons = new Map();
async function commonDir(cwd) {
	if (!commons.has(cwd)) {
		const v = await tryGit(cwd, ['rev-parse', '--git-common-dir']);
		commons.set(cwd, v ? path.resolve(cwd, v) : null);
	}
	return commons.get(cwd);
}
async function chosenBase(cwd) {
	const cd = await commonDir(cwd);
	const bases = require('./store').load().settings.bases || {};
	return cd ? bases[cd] || null : null;
}

/**
 * Where a mode's diff starts: { from (commit), label, ahead, rule }. rule: 'chosen' (the user's pick), 'remote',
 * 'local', 'guess', 'none' (no base: compares with HEAD) or 'missing' (the pick no longer exists; auto used).
 * Throws 'not-git' outside a repository.
 */
async function baseOf(cwd, mode) {
	const head = await tryGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	if (head === null) {
		const inside = await tryGit(cwd, ['rev-parse', '--is-inside-work-tree']);
		throw Object.assign(new Error(inside === 'true' ? 'no commits yet' : 'not a git repository'), { code: 'not-git' });
	}
	if (mode === 'uncommitted') return { from: head, label: 'HEAD', ahead: 0, rule: 'head' };
	const chosen = await chosenBase(cwd);
	let pick = chosen && (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${chosen}^{commit}`])) ? { name: chosen, rule: 'chosen' } : null;
	if (!pick) pick = await defaultBranch(cwd);
	const rule = (r) => (chosen && (!pick || pick.rule !== 'chosen') ? 'missing' : r);
	const mb = pick && (await tryGit(cwd, ['merge-base', 'HEAD', pick.name]));
	if (!mb) return { from: head, label: 'HEAD', ahead: 0, rule: rule('none') };
	const ahead = Number(await tryGit(cwd, ['rev-list', '--count', `${mb}..HEAD`])) || 0;
	return { from: mb, label: pick.name, ahead, rule: rule(pick.rule) };
}

/** Forgets cached git answers after the user changes a base, so numbers and warnings follow at once. */
function invalidate() {
	cache.clear();
	recent.clear();
	branchCache.clear();
}

// `-z` output: numstat "A\tD\tpath\0" or, for a rename, "A\tD\t\0old\0new\0"; name-status "S\0path\0" or "R100\0old\0new\0".
function parseNumstat(out) {
	const map = new Map();
	const t = out.split('\0');
	for (let i = 0; i < t.length; i++) {
		const m = t[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
		if (!m) continue;
		let file = m[3];
		if (file === '') {
			file = t[i + 2];
			i += 2;
		}
		map.set(file, { add: m[1] === '-' ? null : +m[1], del: m[2] === '-' ? null : +m[2] });
	}
	return map;
}
function parseNameStatus(out) {
	const list = [];
	const t = out.split('\0');
	for (let i = 0; i < t.length; i++) {
		const s = t[i];
		if (!/^[ACDMRTUX]\d*$/.test(s)) continue;
		if (s[0] === 'R' || s[0] === 'C') {
			list.push({ status: s[0], oldPath: t[i + 1], path: t[i + 2] });
			i += 2;
		} else {
			list.push({ status: s[0], path: t[i + 1] });
			i += 1;
		}
	}
	return list;
}
async function countLines(file) {
	try {
		const st = await fs.promises.stat(file);
		if (!st.isFile() || st.size > MAX_COUNT_BYTES) return null;
		const buf = await fs.promises.readFile(file);
		if (buf.includes(0)) return null; // binary
		let n = 0;
		for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10, i + 1)) n++;
		return buf.length && buf[buf.length - 1] !== 10 ? n + 1 : n;
	} catch {
		return null;
	}
}

/**
 * "Last turn": the snapshot taken at the turn's prompt → the files now (decision S1). `turn` comes from lib/turns.js;
 * without one the board never saw the turn start (it was off, or the session is not live) and says so.
 */
async function turnFiles(cwd, turn) {
	if (!turn || !turn.tree) throw Object.assign(new Error('the board did not see this turn start'), { code: 'no-turn' });
	const { tree: now, skipped } = await snap.shared(cwd);
	const [num, names, top] = await Promise.all([
		snap.git(cwd, ['diff-tree', '-r', '--numstat', '-z', '-M', turn.tree, now]),
		snap.git(cwd, ['diff-tree', '-r', '--name-status', '-z', '-M', turn.tree, now]),
		git(cwd, ['rev-parse', '--show-toplevel']),
	]);
	const counts = parseNumstat(num);
	const edited = new Set((turn.edited || []).map((f) => path.relative(top.trim(), f).split(path.sep).join('/')));
	const list = parseNameStatus(names).map((f) => {
		const c = counts.get(f.path) || {};
		return { ...f, add: c.add ?? 0, del: c.del ?? 0, binary: c.add === null, byAgent: edited.has(f.path) };
	});
	list.sort((a, b) => a.path.localeCompare(b.path));
	const totals = list.reduce((s, f) => ({ add: s.add + f.add, del: s.del + f.del, files: s.files + 1 }), { add: 0, del: 0, files: 0 });
	return { mode: 'turn', base: 'turn', from: turn.tree, to: now, turnAt: turn.at, late: !!turn.late, ahead: 0, files: list, totals, untrackedCut: false, skipped: skipped.length };
}

/** Changed files of `cwd` for a mode, untracked files included. `turn` is needed for mode "turn". */
async function files(cwd, mode, turn) {
	if (!MODES.includes(mode)) throw Object.assign(new Error('bad mode'), { code: 'bad-mode' });
	if (mode === 'turn') return turnFiles(cwd, turn);
	const base = await baseOf(cwd, mode);
	const [num, names, untracked, top] = await Promise.all([
		git(cwd, ['diff', '--numstat', '-z', '-M', base.from]),
		git(cwd, ['diff', '--name-status', '-z', '-M', base.from]),
		git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name', '--', ':/']),
		git(cwd, ['rev-parse', '--show-toplevel']),
	]);
	const counts = parseNumstat(num);
	const list = parseNameStatus(names).map((f) => {
		const c = counts.get(f.path) || {};
		return { ...f, add: c.add ?? 0, del: c.del ?? 0, binary: c.add === null };
	});
	const extra = untracked.split('\0').filter(Boolean);
	// All paths are relative to the repository top, like diff's, wherever in the repo the session runs.
	const counts2 = await Promise.all(extra.slice(0, MAX_UNTRACKED).map((p) => countLines(path.join(top.trim(), p))));
	extra.slice(0, MAX_UNTRACKED).forEach((p, i) => list.push({ status: '?', path: p, add: counts2[i] ?? 0, del: 0, binary: counts2[i] === null }));
	list.sort((a, b) => a.path.localeCompare(b.path));
	const totals = list.reduce((s, f) => ({ add: s.add + f.add, del: s.del + f.del, files: s.files + 1 }), { add: 0, del: 0, files: 0 });
	return { mode, base: base.label, baseRule: base.rule, from: base.from, ahead: base.ahead, files: list, totals, untrackedCut: extra.length > MAX_UNTRACKED };
}

/**
 * Unified diff of one file for a mode. The file must be in that mode's list (the client names a listed file, never
 * a free path). Both sides are trees (commit or snapshot), so untracked files diff like any other.
 */
async function patch(cwd, mode, file, turn, all) {
	const list = await filesCached(cwd, mode, turn);
	const f = list.files.find((x) => x.path === file);
	if (!f) throw Object.assign(new Error('file is not in this list'), { code: 'not-listed' });
	const from = mode === 'turn' ? list.from : await snap.treeOf(cwd, list.from);
	const to = mode === 'turn' ? list.to : (await snap.shared(cwd)).tree;
	const paths = f.oldPath ? [f.oldPath, f.path] : [f.path];
	const out = await snap.git(cwd, ['diff-tree', '-p', '-M', '--no-color', '--no-ext-diff', from, to, '--', ...paths]);
	const lines = out.split('\n');
	const max = all ? PATCH_ALL_LINES : PATCH_LINES;
	// Drop git's header lines (diff --git / index / ---/+++): the pane shows the path itself.
	const body = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith('@@') || l.startsWith('Binary'))));
	return { file: f, lines: body.slice(0, max), cut: body.length > max ? body.length : 0 };
}

// ---------- repositories of a session (plan P2b) ----------
// folder -> repository top (null: not in a repository). Filled in the background; reposOf() reads what is known.
const tops = new Map();
let topsVersion = 0; // bumped when a folder's repository becomes known: reposOf answers may change (CR-21)
const setTop = (d, t) => (tops.set(d, t || null), topsVersion++);
const MAX_REPOS = 10;
// Job scratch clones and temp folders are not "repositories the session worked in". Real paths: git reports
// /private/var/… on macOS where os.tmpdir() says /var/…, and CLAUDE_CONFIG_DIR may move the Claude folder.
const SCRATCH = [CLAUDE_DIR, os.tmpdir()].map((d) => pathKey(d) + path.sep);
// folder -> { at, d }: d is the folder itself when it exists, else its nearest existing parent. Kept DIR_TTL_MS; least
// recently used out above DIR_MAX (CR-21). Only folders above a missing path go in, so many paths share few entries.
const DIR_TTL_MS = 30000;
const DIR_MAX = 20000;
const dirs = new Map();
const isDirNow = (p) => {
	try {
		const st = fs.statSync(p, { throwIfNoEntry: false });
		return st ? (st.isDirectory() ? 'dir' : 'file') : null;
	} catch {
		return null;
	}
};
/** The nearest existing folder at or above p: one stat for a path that exists, cached folders for one that does not. */
function existingDir(p) {
	// The file system root is never a session's folder: the walk stops below it, as before CR-21.
	if (!p || p === path.dirname(p)) return null;
	const kind = isDirNow(p);
	if (kind) return kind === 'dir' ? p : path.dirname(p);
	const up = [];
	for (let d = path.dirname(p); up.length < 40 && d !== path.dirname(d); d = path.dirname(d)) up.unshift(d);
	// Top down: the first missing folder ends the walk; its parent is the answer for every path below it.
	let found = null;
	for (const a of up) {
		let e = dirs.get(a);
		if (e) dirs.delete(a); // re-inserted below: the map's order is recency
		if (!e || Date.now() - e.at >= DIR_TTL_MS) e = { at: Date.now(), d: isDirNow(a) === 'dir' ? a : found };
		dirs.set(a, e);
		if (dirs.size > DIR_MAX) dirs.delete(dirs.keys().next().value);
		if (e.d !== a) return e.d;
		found = a;
	}
	return found;
}
function topOf(p) {
	const d = existingDir(p);
	if (!d) return undefined;
	if (tops.has(d)) return tops.get(d);
	tops.set(d, undefined); // pending
	background(() => tryGit(d, ['rev-parse', '--show-toplevel'])).then((t) => setTop(d, t));
	return undefined;
}

/** topOf that waits for git when the folder's repository is not known yet. */
async function topOfReady(p) {
	const d = existingDir(p);
	if (!d) return undefined;
	if (tops.get(d) !== undefined) return tops.get(d);
	const t = await tryGit(d, ['rev-parse', '--show-toplevel']);
	setTop(d, t);
	return t || null;
}

/** reposOf after every folder's repository is known. For a request that arrives before the poll resolved them (start). */
async function reposReady(card) {
	await Promise.all([card.cwd, ...(card.touchedPaths || []).map((t) => t.path)].filter(Boolean).map(topOfReady));
	return reposOf(card);
}

/**
 * Repositories a card works in: its own folder's repository ("home") plus those its tool calls wrote to ("edited")
 * or ran commands in ("visited"). Scratch folders are left out. Newest first, home first, at most 10.
 */
// card key -> { sig, until, pending, version, repos }: reposOf answers again while the card's folder and touched paths
// are the same (CR-21). An answer that met a folder whose repository was still unknown is redone once one becomes
// known. Every answer is redone after 2.5 to 5 minutes, spread out, so deleted or new folders show without a spike.
// At most REPOS_MEMO_MAX cards; the oldest goes first.
const REPOS_MEMO_MAX = 2000;
const REPOS_MEMO_MS = 5 * 60 * 1000;
const reposMemo = new Map();
function reposOf(card) {
	const t = card.touchedPaths || [];
	const last = t[t.length - 1] || {};
	const sig = [card.cwd, t.length, last.path, last.edited, last.at].join('\0');
	const hit = card.key && reposMemo.get(card.key);
	if (hit && hit.sig === sig && Date.now() < hit.until && !(hit.pending && hit.version !== topsVersion)) return hit.repos;
	const version = topsVersion;
	const { repos, pending } = reposFor(card);
	if (card.key) {
		reposMemo.delete(card.key);
		reposMemo.set(card.key, { sig, until: Date.now() + REPOS_MEMO_MS * (0.5 + Math.random() / 2), pending, version, repos });
		if (reposMemo.size > REPOS_MEMO_MAX) reposMemo.delete(reposMemo.keys().next().value);
	}
	return repos;
}
function reposFor(card) {
	const by = new Map();
	let pending = false;
	const add = (top, v) => {
		if (top === undefined) pending = true;
		// Scratch clones are skipped, except the session's own folder: that is where it works.
		const k = top && pathKey(top);
		if (!top || (!v.home && SCRATCH.some((s) => (k + path.sep).startsWith(s)))) return;
		const cur = by.get(k) || { top, name: path.basename(top), home: false, edited: false, at: null };
		by.set(k, { ...cur, home: cur.home || !!v.home, edited: cur.edited || !!v.edited, at: v.at && (!cur.at || v.at > cur.at) ? v.at : cur.at });
	};
	if (card.cwd) add(topOf(card.cwd), { home: true });
	for (const t of card.touchedPaths || []) add(topOf(t.path), t);
	return { repos: [...by.values()].sort((a, b) => b.home - a.home || String(b.at).localeCompare(String(a.at))).slice(0, MAX_REPOS), pending };
}
/** The repository a view opens on: home, else the latest edited, else the latest visited. */
function defaultRepo(repos) {
	return (repos.find((r) => r.home) || repos.find((r) => r.edited) || repos[0] || {}).top || null;
}

// (top, mode, turn tree) -> files() result for a few seconds: the tabs, the list and the diff of one view request share
// one git read and one snapshot (CR-18). At most 200 entries; the oldest goes first.
const recent = new Map();
async function filesCached(top, mode, turn) {
	const k = `${top}\0${mode}\0${(turn && turn.tree) || ''}`;
	const e = recent.get(k);
	if (e && Date.now() - e.at < 3000) return e.p;
	const p = files(top, mode, turn);
	recent.set(k, { at: Date.now(), p });
	if (recent.size > 200) recent.delete(recent.keys().next().value);
	p.catch(() => recent.delete(k));
	return p;
}

// cwd -> { at, totals, pending }. peek() answers from here and refreshes stale entries in the background.
const cache = new Map();
function peek(cwd) {
	if (!cwd) return null;
	let e = cache.get(cwd);
	if (!e) cache.set(cwd, (e = { at: 0, totals: null, pending: false }));
	if (!e.pending && Date.now() - e.at > TTL_MS) {
		e.pending = true;
		background(() => files(cwd, 'branch'))
			.then((r) => (e.totals = { ...r.totals, base: r.base, ahead: r.ahead }))
			.catch(() => (e.totals = null))
			.finally(() => {
				e.at = Date.now();
				e.pending = false;
			});
	}
	return e.totals;
}

module.exports = { MODES, files, filesCached, patch, peek, reposOf, reposReady, defaultRepo, topOf, git, tryGit, background, baseOf, branchList, commonDir, invalidate, _queue: queue };
