// Repository candidates for the new-task folder picker, on any machine.
// Sources: the folders Claude Code has run in (~/.claude.json `projects`), plus git repos found under the repo folders
// (env KANBASH_ROOTS > board settings > auto-detected). Newest git activity first.
'use strict';
const fs = require('fs');
const path = require('path');
const { HOME, CLAUDE_JSON, expandHome, pathKey } = require('./platform');
const store = require('./store');
const { env } = require('./env');

const SKIP = new Set(['node_modules', '.git', '.claude', 'dist', 'build', '.venv', 'venv', '__pycache__', '.svelte-kit', 'Library', 'AppData']);
const COMMON = ['Development', 'dev', 'code', 'Code', 'src', 'projects', 'Projects', 'workspace', 'repos', 'git', 'github', 'GitHub', 'Documents/GitHub', 'source/repos'];
const TTL_MS = 60000;
let cache = { at: 0, value: null };

function isDir(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}
// A main checkout has a `.git` folder; linked worktrees and submodules have a `.git` file and are not task targets.
function isRepo(p) {
	try {
		return fs.statSync(path.join(p, '.git')).isDirectory();
	} catch {
		return false;
	}
}
// HOME, the filesystem root and anything above HOME are too broad to scan.
function tooBroad(p) {
	return p === HOME || p === path.parse(p).root || HOME.startsWith(p + path.sep);
}

function activity(dir) {
	// HEAD/FETCH_HEAD/index change on checkout, fetch and commit: a cheap "last touched" signal.
	let t = 0;
	for (const f of ['HEAD', 'FETCH_HEAD', 'index']) {
		try {
			t = Math.max(t, fs.statSync(path.join(dir, '.git', f)).mtimeMs);
		} catch {}
	}
	return t;
}

/** Folders Claude Code has been started in, from ~/.claude.json (keys only; nothing else is read). */
function claudeFolders() {
	try {
		const j = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'));
		return Object.keys(j.projects || {}).filter(isDir);
	} catch {
		return [];
	}
}

/** Whether Claude Code recorded "trust this folder" for one of the folders. Read only: the board never writes it. */
function claudeTrusts(dirs) {
	try {
		const j = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'));
		const want = new Set(dirs.filter(Boolean).map(pathKey));
		return Object.entries(j.projects || {}).some(([k, v]) => v && v.hasTrustDialogAccepted === true && want.has(pathKey(k)));
	} catch {
		return false;
	}
}

/** Repo folders worth scanning, when the user set none: common names, plus the parents of known repos. */
function autoRoots(known) {
	const count = new Map();
	for (const name of COMMON) {
		const p = path.join(HOME, name);
		if (isDir(p)) count.set(p, 0);
	}
	for (const r of known) {
		const parent = path.dirname(r);
		if (!tooBroad(parent)) count.set(parent, (count.get(parent) || 0) + 1);
	}
	// Drop a folder inside another candidate: the outer scan already covers it.
	const list = [...count.keys()].filter((p) => ![...count.keys()].some((q) => q !== p && p.startsWith(q + path.sep)));
	return list.sort((a, b) => (count.get(b) || 0) - (count.get(a) || 0));
}

function envRoots() {
	const v = env('ROOTS');
	return v ? v.split(path.delimiter).filter(Boolean).map(expandHome) : null;
}

function scan(dir, depth, out) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	if (entries.some((e) => e.name === '.git')) {
		out.push(dir);
		return; // nested repos (submodules) are not task targets
	}
	if (depth === 0) return;
	for (const e of entries) {
		if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) scan(path.join(dir, e.name), depth - 1, out);
	}
}

/** { roots, source, auto, repos } — source says where the roots came from: env | settings | auto. */
function repoInfo() {
	if (cache.value && Date.now() - cache.at < TTL_MS) return cache.value;
	const known = claudeFolders().filter(isRepo);
	const auto = autoRoots(known);
	const env = envRoots();
	const saved = (store.load().settings.roots || []).filter(isDir);
	const [roots, source] = env ? [env, 'env'] : saved.length ? [saved, 'settings'] : [auto, 'auto'];
	// One entry per folder: ~/.claude.json and the scan can name it in other letter case or through a symlink.
	const found = new Map();
	const add = (p) => found.has(pathKey(p)) || found.set(pathKey(p), p);
	known.forEach(add);
	for (const r of roots) {
		const out = [];
		scan(r, 2, out);
		out.forEach(add);
	}
	const repos = [...found.values()]
		.filter(isRepo)
		.map((p) => ({ path: p, name: path.basename(p), at: activity(p) }))
		.sort((a, b) => b.at - a.at);
	cache = { at: Date.now(), value: { roots, source, auto, repos } };
	return cache.value;
}

/** Where a "repository unknown" session starts: the first repo folder, else home. */
function startDir() {
	return repoInfo().roots[0] || HOME;
}

function invalidate() {
	cache = { at: 0, value: null };
}

module.exports = { repoInfo, startDir, invalidate, isDir, claudeTrusts };
