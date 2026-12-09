// Git trees of a folder's files on disk, untracked files included, without touching the repository (plan
// changes-view rule 1, decision S1): a copy of the index in a temp file, and new objects in the board's own object
// folder with the repository's objects as an alternate. The repository gets no objects, index or refs.
// The board's folder is managed in generations (P6, see below).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { ENV } = require('./platform');
const { DIR } = require('./store');

const ROOT = path.join(DIR, 'snapshots');
const MAX_BUFFER = 32 * 1024 * 1024;

const READ_ENV = { ...ENV, GIT_OPTIONAL_LOCKS: '0' }; // never take the repository's locks
function run(cwd, args, env) {
	return new Promise((resolve, reject) =>
		execFile('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { env: env || READ_ENV, timeout: 30000, maxBuffer: MAX_BUFFER, windowsHide: true }, (err, out) =>
			err ? reject(err) : resolve(out),
		),
	);
}

// Storage (plan P6): <ROOT>/<repo hash>/gen-<ms>/objects. Snapshots write into the newest generation, which borrows
// only the repository's own objects, never an older generation's: each generation is self-contained, so deleting
// one never breaks a turn stored in another. Reads see every generation. sweep() deletes generations no turn uses.
const GEN_MAX_AGE_MS = 24 * 3600 * 1000;
const GEN_MAX_BYTES = 200 * 1024 * 1024;
const GRACE_MS = 3600 * 1000; // a generation written in the last hour is never deleted (a turn may not be saved yet)
const BIG_UNTRACKED = 5 * 1024 * 1024; // untracked files above this are left out of snapshots
const MAX_EXCLUDES = 200;
const LEGACY = 'objects'; // before P6: one folder per repository

// cwd -> { top, index, objects, store } (the git paths of a folder do not change while the board runs).
const repos = new Map();
async function repoOf(cwd) {
	if (repos.has(cwd)) return repos.get(cwd);
	// --git-path answers relative to cwd; resolved here instead of --path-format=absolute (git 2.31+), so older git works.
	const out = await run(cwd, ['rev-parse', '--show-toplevel', '--git-path', 'objects', '--git-path', 'index']);
	const [top, objects, index] = out.trim().split('\n').map((x) => path.resolve(cwd, x));
	const r = { top, index, objects, store: crypto.createHash('sha1').update(objects).digest('hex').slice(0, 16) };
	repos.set(cwd, r);
	return r;
}

/** Generations of a store, newest first: [{ name, ts }]. The pre-P6 folder counts as the oldest. */
function gensOf(store) {
	let names = [];
	try {
		names = fs.readdirSync(path.join(ROOT, store));
	} catch {}
	return names
		.map((n) => (n === LEGACY ? { name: n, ts: 0 } : /^gen-(\d+)$/.test(n) ? { name: n, ts: +n.slice(4) } : null))
		.filter(Boolean)
		.sort((a, b) => b.ts - a.ts);
}
const rotate = new Set(); // stores whose newest generation grew past GEN_MAX_BYTES (set by sweep)
/** The generation new objects go to; starts a new one when the newest is old or full. */
function currentGen(r) {
	const dir = path.join(ROOT, r.store);
	const newest = gensOf(r.store).find((g) => g.ts > 0);
	let name = newest && newest.name;
	if (!newest || Date.now() - newest.ts > GEN_MAX_AGE_MS || rotate.has(r.store)) {
		name = `gen-${Date.now()}`;
		rotate.delete(r.store);
	}
	fs.mkdirSync(path.join(dir, name, 'objects'), { recursive: true, mode: 0o700 });
	const meta = path.join(dir, 'meta.json');
	if (!fs.existsSync(meta)) fs.writeFileSync(meta, JSON.stringify({ objects: r.objects }), { mode: 0o600 });
	return name;
}
const genDir = (r, name) => path.join(ROOT, r.store, name, 'objects');
function writeEnv(r, gen) {
	return { ...READ_ENV, GIT_OBJECT_DIRECTORY: genDir(r, gen), GIT_ALTERNATE_OBJECT_DIRECTORIES: r.objects };
}
function readEnv(r) {
	const gen = currentGen(r);
	const others = gensOf(r.store).filter((g) => g.name !== gen).map((g) => genDir(r, g.name));
	// path.delimiter is what git expects here: ':' on POSIX, ';' on Windows.
	return { ...READ_ENV, GIT_OBJECT_DIRECTORY: genDir(r, gen), GIT_ALTERNATE_OBJECT_DIRECTORIES: [r.objects, ...others].join(path.delimiter) };
}

/** Untracked files too big to snapshot (paths relative to the top). */
async function bigUntracked(r) {
	const out = await run(r.top, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']).catch(() => '');
	const big = [];
	for (const p of out.split('\0').filter(Boolean)) {
		try {
			if (fs.statSync(path.join(r.top, p)).size > BIG_UNTRACKED) big.push(p);
		} catch {}
	}
	return big;
}

/**
 * The folder's files as they are now (tracked and untracked, .gitignore respected), as a tree.
 * Returns { tree, gen: '<store>/<generation>', skipped: [untracked files over 5 MB, left out] }.
 */
async function snapshot(cwd) {
	const r = await repoOf(cwd);
	const gen = currentGen(r);
	const skipped = await bigUntracked(r);
	const spec = ['.', ...skipped.slice(0, MAX_EXCLUDES).map((p) => `:(exclude,literal)${p}`)];
	const tmp = path.join(os.tmpdir(), `cb-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
	try {
		// Start from the real index so `add` re-hashes only changed files; a missing index (no commits) starts empty.
		try {
			fs.copyFileSync(r.index, tmp);
		} catch {}
		const env = { ...writeEnv(r, gen), GIT_INDEX_FILE: tmp };
		try {
			await run(r.top, ['add', '-A', '--', ...spec], env);
		} catch {
			// A copied split index cannot find its shared part: start from an empty index instead (slower, same tree).
			fs.rmSync(tmp, { force: true });
			await run(r.top, ['add', '-A', '--', ...spec], env);
		}
		const tree = (await run(r.top, ['write-tree'], env)).trim();
		return { tree, gen: `${r.store}/${gen}`, skipped };
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

// cwd -> { at, p }: one snapshot serves every view request of a repository for SHARE_MS (CR-18). Entries older than
// that are deleted on the next call, so the map holds only repositories read in the last few seconds.
const SHARE_MS = 3000;
const sharedSnaps = new Map();
/** snapshot() for the Changes views: a snapshot taken in the last SHARE_MS is reused. Turn baselines never use this. */
function shared(cwd) {
	const now = Date.now();
	for (const [k, e] of sharedSnaps) if (now - e.at >= SHARE_MS) sharedSnaps.delete(k);
	const hit = sharedSnaps.get(cwd);
	if (hit) return hit.p;
	const p = snapshot(cwd);
	sharedSnaps.set(cwd, { at: now, p });
	p.catch(() => sharedSnaps.delete(cwd));
	return p;
}

/** Runs git with every generation of the board's objects, so trees from snapshot() can be read. */
async function git(cwd, args) {
	const r = await repoOf(cwd);
	return run(r.top, args, readEnv(r));
}

/** Commit id → its tree id, so commits and snapshots compare with one diff-tree. */
async function treeOf(cwd, rev) {
	return (await git(cwd, ['rev-parse', `${rev}^{tree}`])).trim();
}

function sizeOf(p) {
	let n = 0;
	let st;
	try {
		st = fs.statSync(p);
	} catch {
		return 0;
	}
	if (!st.isDirectory()) return st.size;
	for (const e of fs.readdirSync(p)) n += sizeOf(path.join(p, e));
	return n;
}
const newestMtime = (p) => {
	try {
		return fs.statSync(p).mtimeMs;
	} catch {
		return 0;
	}
};

/**
 * Deletes what no turn needs. live: Set of '<store>/<generation>' ids that turns use; keepLegacy: a turn from before
 * P6 still exists (its generation is unknown). Never deletes a store's newest generation or one written in the last
 * hour. Returns { removed: [ids] }.
 */
function sweep(live, keepLegacy) {
	const removed = [];
	let stores = [];
	try {
		stores = fs.readdirSync(ROOT);
	} catch {
		return { removed };
	}
	for (const store of stores) {
		const dir = path.join(ROOT, store);
		let meta = null;
		try {
			meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
		} catch {}
		// The repository is gone: nothing can read these objects any more.
		if (meta && meta.objects && !fs.existsSync(meta.objects)) {
			fs.rmSync(dir, { recursive: true, force: true });
			removed.push(store);
			continue;
		}
		const gens = gensOf(store);
		const newest = gens.find((g) => g.ts > 0);
		for (const g of gens) {
			const id = `${store}/${g.name}`;
			if (live.has(id) || (newest && g.name === newest.name)) continue;
			if (g.name === LEGACY && keepLegacy) continue;
			if (Date.now() - newestMtime(path.join(dir, g.name, 'objects')) < GRACE_MS) continue;
			fs.rmSync(path.join(dir, g.name), { recursive: true, force: true });
			removed.push(id);
		}
		if (newest && sizeOf(path.join(dir, newest.name)) > GEN_MAX_BYTES) rotate.add(store);
	}
	return { removed };
}

/** Size of the snapshot folder and the number of repositories in it. */
function stats() {
	let stores = [];
	try {
		stores = fs.readdirSync(ROOT).filter((n) => fs.statSync(path.join(ROOT, n)).isDirectory());
	} catch {}
	return { bytes: sizeOf(ROOT), repos: stores.length };
}
/** Deletes every snapshot (the caller also forgets the turns that pointed at them). */
function clear() {
	fs.rmSync(ROOT, { recursive: true, force: true });
}

module.exports = { snapshot, shared, git, treeOf, sweep, stats, clear, ROOT };
