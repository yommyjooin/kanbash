// Git trees of a folder's files on disk, untracked files included, without touching the repository (plan
// changes-view rule 1, decision S1): a copy of the index in a temp file, and new objects in the board's own object
// folder with the repository's objects as an alternate. The repository gets no objects, index or refs.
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

// cwd -> { top, env } (the git paths of a folder do not change while the board runs).
const envs = new Map();
async function gitEnv(cwd) {
	if (envs.has(cwd)) return envs.get(cwd);
	// --git-path answers relative to cwd; resolved here instead of --path-format=absolute (git 2.31+), so older git works.
	const out = await run(cwd, ['rev-parse', '--show-toplevel', '--git-path', 'objects', '--git-path', 'index']);
	const [top, objects, index] = out.trim().split('\n').map((x) => path.resolve(cwd, x));
	const own = path.join(ROOT, crypto.createHash('sha1').update(objects).digest('hex').slice(0, 16), 'objects');
	fs.mkdirSync(own, { recursive: true, mode: 0o700 });
	const e = { top, index, env: { ...READ_ENV, GIT_OBJECT_DIRECTORY: own, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects } };
	envs.set(cwd, e);
	return e;
}

/** Tree id of the folder's files as they are now (tracked and untracked, .gitignore respected). */
async function snapshot(cwd) {
	const g = await gitEnv(cwd);
	const tmp = path.join(os.tmpdir(), `cb-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
	try {
		// Start from the real index so `add` re-hashes only changed files; a missing index (no commits) starts empty.
		try {
			fs.copyFileSync(g.index, tmp);
		} catch {}
		const env = { ...g.env, GIT_INDEX_FILE: tmp };
		try {
			await run(g.top, ['add', '-A', '--', '.'], env);
		} catch {
			// A copied split index cannot find its shared part: start from an empty index instead (slower, same tree).
			fs.rmSync(tmp, { force: true });
			await run(g.top, ['add', '-A', '--', '.'], env);
		}
		return (await run(g.top, ['write-tree'], env)).trim();
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

/** Runs git with the board's object folder, so trees from snapshot() can be read. */
async function git(cwd, args) {
	const g = await gitEnv(cwd);
	return run(g.top, args, g.env);
}

/** Commit id → its tree id, so commits and snapshots compare with one diff-tree. */
async function treeOf(cwd, rev) {
	return (await git(cwd, ['rev-parse', `${rev}^{tree}`])).trim();
}

module.exports = { snapshot, git, treeOf, ROOT };
