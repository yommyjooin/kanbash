// Worktrees of a repository (plan multi-agent Phase 2a, rules W1–W10): list with a safety state, add, remove.
// Used by the board and by `npm run worktrees`, which runs with the board stopped. Nothing here runs by itself (W9).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { ENV } = require('./platform');

const DATA = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const BIG = 1024 * 1024; // W7: ignored files over 1 MB are listed before removal
const SYNCED = /[\\/](Library[\\/]Mobile Documents|Library[\\/]CloudStorage|OneDrive[^\\/]*|Dropbox|Google Drive|iCloud Drive)([\\/]|$)/i;

/** Runs git; resolves stdout, rejects with git's own message. Writes take the index lock, as git itself does. */
function run(cwd, args, timeout = 120000) {
	return new Promise((resolve, reject) =>
		execFile('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { env: ENV, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out, errOut) =>
			err ? reject(new Error(String(errOut || err.message).trim())) : resolve(out),
		),
	);
}
const tryRun = (cwd, args) => run(cwd, args, 20000).then((s) => s.trim(), () => null);

/** `git worktree list --porcelain` → [{ path, head, branch, bare, detached, locked, prunable, main }]. */
function parseList(out) {
	const list = [];
	for (const block of out.trim().split(/\n\n+/)) {
		const w = {};
		for (const line of block.split('\n')) {
			const [k, ...rest] = line.split(' ');
			const v = rest.join(' ');
			if (k === 'worktree') w.path = v;
			else if (k === 'HEAD') w.head = v;
			else if (k === 'branch') w.branch = v.replace(/^refs\/heads\//, '');
			else if (k === 'bare' || k === 'detached') w[k] = true;
			else if (k === 'locked' || k === 'prunable') w[k] = v || true;
		}
		if (w.path) list.push(w);
	}
	if (list[0]) list[0].main = true; // git lists the main worktree first
	return list;
}

/** Who made it (W3, W10): Claude's folder pattern, the board's branch prefix and folder suffix, else the user. */
function kindOf(w, repoName) {
	if (w.main) return 'main';
	if (/[\\/]\.claude[\\/]worktrees[\\/]/.test(w.path)) return 'claude';
	if (/^agents?\//.test(w.branch || '') && path.basename(w.path).startsWith(repoName + '--')) return 'board';
	return 'user';
}

/** The branch a merged worktree is measured against (W5): the remote's default branch, else main/master. */
async function defaultBase(cwd) {
	const remote = await tryRun(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
	if (remote) return remote;
	for (const b of ['main', 'master', 'trunk', 'develop']) if (await tryRun(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return b;
	return null;
}

/** W7: ignored files over 1 MB and ignored folders (their size is not measured: node_modules alone can take seconds). */
async function ignoredBig(wt) {
	const out = await tryRun(wt, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']);
	const found = [];
	for (const rel of (out || '').split('\n').filter(Boolean)) {
		if (rel.endsWith('/')) found.push({ path: rel, folder: true });
		else {
			try {
				const size = fs.statSync(path.join(wt, rel)).size;
				if (size > BIG) found.push({ path: rel, size });
			} catch {}
		}
	}
	return found.slice(0, 20);
}

/**
 * Safety of one worktree (W6). state: 'merged' (safe), 'pushed' (upstream has every commit, not merged: a squash
 * merge looks like this; safe after a confirm), 'unpushed', 'dirty', 'locked', 'missing', 'main', 'claude'.
 * safe: removable without a confirm.
 */
async function safety(w, base) {
	if (w.main) return { state: 'main', safe: false };
	if (w.prunable || !fs.existsSync(w.path)) return { state: 'missing', safe: true, reason: 'folder is gone; git keeps a record' };
	if (w.locked) return { state: 'locked', safe: false, reason: typeof w.locked === 'string' ? w.locked : 'locked' };
	const dirty = await tryRun(w.path, ['status', '--porcelain', '--untracked-files=normal']);
	if (dirty) return { state: 'dirty', safe: false, reason: `${dirty.split('\n').length} uncommitted or untracked files` };
	if (base && (await run(w.path, ['merge-base', '--is-ancestor', 'HEAD', base], 20000).then(() => true, () => false))) return { state: 'merged', safe: true, reason: `in ${base}` };
	const ahead = await tryRun(w.path, ['rev-list', '--count', '@{upstream}..HEAD']);
	if (ahead === '0') return { state: 'pushed', safe: false, confirm: true, reason: 'pushed, not merged (a squash merge looks like this)' };
	return { state: 'unpushed', safe: false, reason: ahead ? `${ahead} commits not pushed` : 'no upstream; not in the base branch' };
}

/** Every worktree of the repository that holds cwd, with kind and safety. */
async function list(cwd) {
	const out = await run(cwd, ['worktree', 'list', '--porcelain'], 20000);
	const all = parseList(out);
	const main = all.find((w) => w.main);
	const repoName = path.basename(main.path);
	const base = await defaultBase(main.path);
	return Promise.all(
		all.map(async (w) => {
			const kind = kindOf(w, repoName);
			const s = kind === 'claude' && !w.main ? { ...(await safety(w, base)), via: 'claude rm' } : await safety(w, base);
			return { ...w, kind, base, ...s };
		}),
	);
}

/** W2: lower case, [a-z0-9-], at most 40 characters. */
function slug(name) {
	return String(name || '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
		.replace(/-+$/, '');
}

/** W1: next to the main worktree, unless that folder is synced or not writable; then under the data folder. */
function placeFor(main, name) {
	const repoName = path.basename(main);
	const parent = path.dirname(main);
	let writable = true;
	try {
		fs.accessSync(parent, fs.constants.W_OK);
	} catch {
		writable = false;
	}
	if (writable && !SYNCED.test(parent)) return { path: path.join(parent, `${repoName}--${name}`), fallback: null };
	return { path: path.join(DATA, 'worktrees', repoName, name), fallback: writable ? 'synced' : 'not-writable' };
}

/**
 * Adds a worktree (W1, W2, W4, W5). opts: { base (default: the remote's default branch, else HEAD), submodules
 * (default true) }. Returns { path, branch, base, fallback, submodules }.
 */
async function add(cwd, name, opts = {}) {
	const n = slug(name);
	if (!n) throw Object.assign(new Error('name needs a letter or digit'), { code: 'bad-name' });
	const all = parseList(await run(cwd, ['worktree', 'list', '--porcelain'], 20000));
	const main = all.find((w) => w.main).path;
	const place = placeFor(main, n);
	if (fs.existsSync(place.path)) throw Object.assign(new Error(`folder exists: ${place.path}`), { code: 'exists' });
	// An existing branch named "agent" blocks refs under agent/ (W2).
	const prefix = (await tryRun(main, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent'])) ? 'agents/' : 'agent/';
	const branch = `${prefix}${n}-${crypto.randomBytes(3).toString('hex')}`;
	await run(main, ['check-ref-format', '--branch', branch], 20000);
	const base = opts.base || (await defaultBase(main)) || 'HEAD';
	fs.mkdirSync(path.dirname(place.path), { recursive: true });
	await run(main, ['worktree', 'add', '-b', branch, place.path, base]);
	let submodules = false;
	if (opts.submodules !== false && fs.existsSync(path.join(place.path, '.gitmodules'))) {
		await run(place.path, ['submodule', 'update', '--init', '--recursive'], 600000);
		submodules = true;
	}
	return { path: place.path, branch, base, fallback: place.fallback, submodules };
}

/**
 * Removes one worktree when its safety allows (W6, W7, W10). opts.confirm allows 'pushed'. Large ignored files or
 * ignored folders stop it (git deletes them with the worktree) unless opts.ignoredOk. The branch is kept: it may
 * hold the only record of the work. Returns { removed, ignored }.
 */
async function remove(cwd, wtPath, opts = {}) {
	const w = (await list(cwd)).find((x) => path.resolve(x.path) === path.resolve(wtPath));
	if (!w) throw Object.assign(new Error('not a worktree of this repository'), { code: 'unknown' });
	if (w.kind === 'main') throw Object.assign(new Error('the main worktree is never removed'), { code: 'main' });
	if (w.kind === 'claude') throw Object.assign(new Error('a Claude worktree: remove it with `claude rm`'), { code: 'claude' });
	if (!w.safe && !(opts.confirm && w.confirm)) throw Object.assign(new Error(`not safe to remove: ${w.reason || w.state}`), { code: 'unsafe', state: w.state });
	if (w.state === 'missing') {
		await run(cwd, ['worktree', 'prune'], 20000);
		return { removed: w.path, ignored: [] };
	}
	const ignored = await ignoredBig(w.path);
	if (ignored.length && !opts.ignoredOk) throw Object.assign(new Error('ignored files would be deleted with it'), { code: 'ignored', ignored });
	await run(cwd, ['worktree', 'remove', w.path]); // no --force: git refuses again if something changed meanwhile
	return { removed: w.path, ignored };
}

module.exports = { list, add, remove, slug, placeFor, parseList, kindOf, ignoredBig, SYNCED };
