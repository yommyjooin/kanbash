// Lists git repositories under the board's roots, newest activity first, for the new-task folder picker.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOTS = (process.env.CLAUDE_BOARD_ROOTS || path.join(os.homedir(), 'Development'))
	.split(':')
	.filter(Boolean)
	.map((r) => path.resolve(r.replace(/^~(?=$|\/)/, os.homedir())));
const SKIP = new Set(['node_modules', '.git', '.claude', 'dist', 'build', '.venv', 'venv', '__pycache__', '.svelte-kit']);
const TTL_MS = 60000;
let cache = { at: 0, repos: [] };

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

function scan(dir, depth, out) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	if (entries.some((e) => e.name === '.git' && e.isDirectory())) {
		out.push({ path: dir, name: path.basename(dir), at: activity(dir) });
		return; // nested repos (submodules) are not task targets
	}
	if (depth === 0) return;
	for (const e of entries) {
		if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) scan(path.join(dir, e.name), depth - 1, out);
	}
}

function listRepos() {
	if (Date.now() - cache.at < TTL_MS) return cache.repos;
	const out = [];
	for (const r of ROOTS) scan(r, 2, out);
	out.sort((a, b) => b.at - a.at);
	cache = { at: Date.now(), repos: out };
	return out;
}

module.exports = { listRepos, ROOTS };
