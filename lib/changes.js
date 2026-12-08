// Code changes of a session folder, from git (plan docs/plans/changes-view.md). Read-only: never touches the index,
// the stash or the working tree. Board polls read cached totals and never wait for git (rule 3).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { ENV } = require('./platform');

const MODES = ['uncommitted', 'branch'];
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
			execFile('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { env: ENV, timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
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
const tryGit = (cwd, args) => git(cwd, args).then((s) => s.trim(), () => null);

/** The branch the work will merge into: origin's HEAD, else a local main/master. Null when none exists. */
async function defaultBranch(cwd) {
	const remote = await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
	if (remote) return remote;
	for (const b of ['main', 'master', 'trunk', 'develop']) if (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return b;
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

/** Changed files of `cwd` for a mode, untracked files included. */
async function files(cwd, mode) {
	if (!MODES.includes(mode)) throw Object.assign(new Error('bad mode'), { code: 'bad-mode' });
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

module.exports = { MODES, files, peek };
