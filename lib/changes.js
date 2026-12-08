// Code changes of a session folder, from git (plan docs/plans/changes-view.md). Read-only: never touches the index,
// the stash or the working tree. Board polls read cached totals and never wait for git (rule 3).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { ENV } = require('./platform');
const snap = require('./snapshot');
const os = require('os');

const MODES = ['turn', 'uncommitted', 'branch'];
const PATCH_LINES = 3000; // a longer patch is cut unless the client asks for all
const PATCH_ALL_LINES = 50000;
const TTL_MS = 15000;
const MAX_PARALLEL = 3;
const MAX_UNTRACKED = 200; // a folder full of build output is not "changes"
const MAX_COUNT_BYTES = 1024 * 1024; // count lines of untracked files up to this size

let running = 0;
const queue = [];
function git(cwd, args) {
	return new Promise((resolve, reject) => {
		const go = () => {
			running++;
			execFile('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { env: GIT_ENV, timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
				running--;
				if (queue.length) queue.shift()();
				if (err) reject(err);
				else resolve(out);
			});
		};
		if (running < MAX_PARALLEL) go();
		else queue.push(go);
	});
}
// Reads must not take the repository's index.lock (a plain `git diff` may refresh the index and collide with the
// user's own commit). Only the board's git calls get this; terminals keep the user's environment.
const GIT_ENV = { ...ENV, GIT_OPTIONAL_LOCKS: '0' };
const tryGit = (cwd, args) => git(cwd, args).then((s) => s.trim(), () => null);

/**
 * The branch the work will merge into. Any git host works: only local refs are read, never a host API.
 * 1. HEAD of the remote the current branch tracks; 2. HEAD of `origin`, then of any other remote;
 * 3. a local main/master/trunk/develop. Null when none exists.
 */
async function defaultBranch(cwd) {
	// The tracked remote from config (a remote name may contain '/'); '.' means a local branch.
	const branch = await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
	const tracked = branch && (await tryGit(cwd, ['config', '--get', `branch.${branch}.remote`]));
	const remotes = [...new Set([tracked !== '.' && tracked, 'origin'].filter(Boolean))];
	for (const r of remotes) {
		const head = await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${r}/HEAD`]);
		if (head) return head;
	}
	const any = await tryGit(cwd, ['for-each-ref', '--format=%(symref:short)', 'refs/remotes/*/HEAD']);
	const first = any && any.split('\n').find(Boolean);
	if (first) return first;
	const configured = await tryGit(cwd, ['config', '--get', 'init.defaultBranch']);
	for (const b of [...new Set([configured, 'main', 'master', 'trunk', 'develop'].filter(Boolean))]) if (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return b;
	return null;
}

/** Where a mode's diff starts: a commit id plus a label for the UI. Throws 'not-git' outside a repository. */
async function baseOf(cwd, mode) {
	const head = await tryGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	if (head === null) {
		const inside = await tryGit(cwd, ['rev-parse', '--is-inside-work-tree']);
		throw Object.assign(new Error(inside === 'true' ? 'no commits yet' : 'not a git repository'), { code: 'not-git' });
	}
	if (mode === 'uncommitted') return { from: head, label: 'HEAD', ahead: 0 };
	const branch = await defaultBranch(cwd);
	const mb = branch && (await tryGit(cwd, ['merge-base', 'HEAD', branch]));
	if (!mb) return { from: head, label: 'HEAD', ahead: 0 };
	const ahead = Number(await tryGit(cwd, ['rev-list', '--count', `${mb}..HEAD`])) || 0;
	return { from: mb, label: branch, ahead };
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
function countLines(file) {
	try {
		const st = fs.statSync(file);
		if (!st.isFile() || st.size > MAX_COUNT_BYTES) return null;
		const buf = fs.readFileSync(file);
		if (buf.includes(0)) return null; // binary
		let n = 0;
		for (const b of buf) if (b === 10) n++;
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
	const { tree: now, skipped } = await snap.snapshot(cwd);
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
	for (const p of extra.slice(0, MAX_UNTRACKED)) {
		const n = countLines(path.join(top.trim(), p));
		list.push({ status: '?', path: p, add: n ?? 0, del: 0, binary: n === null });
	}
	list.sort((a, b) => a.path.localeCompare(b.path));
	const totals = list.reduce((s, f) => ({ add: s.add + f.add, del: s.del + f.del, files: s.files + 1 }), { add: 0, del: 0, files: 0 });
	return { mode, base: base.label, from: base.from, ahead: base.ahead, files: list, totals, untrackedCut: extra.length > MAX_UNTRACKED };
}

/**
 * Unified diff of one file for a mode. The file must be in that mode's list (the client names a listed file, never
 * a free path). Both sides are trees (commit or snapshot), so untracked files diff like any other.
 */
async function patch(cwd, mode, file, turn, all) {
	const list = await files(cwd, mode, turn);
	const f = list.files.find((x) => x.path === file);
	if (!f) throw Object.assign(new Error('file is not in this list'), { code: 'not-listed' });
	const from = mode === 'turn' ? list.from : await snap.treeOf(cwd, list.from);
	const to = mode === 'turn' ? list.to : (await snap.snapshot(cwd)).tree;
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
const MAX_REPOS = 10;
const SCRATCH = [path.join(os.homedir(), '.claude') + path.sep, os.tmpdir() + path.sep]; // job scratch clones, temp dirs
function existingDir(p) {
	let d = p;
	for (let i = 0; i < 40 && d && d !== path.dirname(d); i++) {
		try {
			if (fs.statSync(d).isDirectory()) return d;
		} catch {}
		d = path.dirname(d);
	}
	return null;
}
function topOf(p) {
	const d = existingDir(p);
	if (!d) return undefined;
	if (tops.has(d)) return tops.get(d);
	tops.set(d, undefined); // pending
	tryGit(d, ['rev-parse', '--show-toplevel']).then((t) => tops.set(d, t || null));
	return undefined;
}

/**
 * Repositories a card works in: its own folder's repository ("home") plus those its tool calls wrote to ("edited")
 * or ran commands in ("visited"). Scratch folders are left out. Newest first, home first, at most 10.
 */
function reposOf(card) {
	const by = new Map();
	const add = (top, v) => {
		// Scratch clones are skipped, except the session's own folder: that is where it works.
		if (!top || (!v.home && SCRATCH.some((s) => (top + path.sep).startsWith(s)))) return;
		const cur = by.get(top) || { top, name: path.basename(top), home: false, edited: false, at: null };
		by.set(top, { ...cur, home: cur.home || !!v.home, edited: cur.edited || !!v.edited, at: v.at && (!cur.at || v.at > cur.at) ? v.at : cur.at });
	};
	if (card.cwd) add(topOf(card.cwd), { home: true });
	for (const t of card.touchedPaths || []) add(topOf(t.path), t);
	return [...by.values()].sort((a, b) => b.home - a.home || String(b.at).localeCompare(String(a.at))).slice(0, MAX_REPOS);
}
/** The repository a view opens on: home, else the latest edited, else the latest visited. */
function defaultRepo(repos) {
	return (repos.find((r) => r.home) || repos.find((r) => r.edited) || repos[0] || {}).top || null;
}

// (top, mode, turn tree) -> files() result for a few seconds, so repository tabs can show counts cheaply.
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
		files(cwd, 'branch')
			.then((r) => (e.totals = { ...r.totals, base: r.base, ahead: r.ahead }))
			.catch(() => (e.totals = null))
			.finally(() => {
				e.at = Date.now();
				e.pending = false;
			});
	}
	return e.totals;
}

module.exports = { MODES, files, filesCached, patch, peek, reposOf, defaultRepo, topOf, git, tryGit, baseOf };
