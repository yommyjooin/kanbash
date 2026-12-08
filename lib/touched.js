// Paths a session worked in, from its own tool calls (plan changes-view P2b). "edited": the agent wrote the file
// (Edit/Write, a Codex patch). "visited": the agent ran commands there (`cd`, `git -C`, a Codex workdir); it may
// only have read. Repositories are resolved from these paths in lib/changes.js.
'use strict';
const os = require('os');

const MAX_PATHS = 300;
const HOME = os.homedir();
// `cd /abs/path`, `cd ~/path`, `git -C /abs/path` at a command start (after ^, &&, ;, || or a newline).
const BASH_DIRS = /(?:^|&&|;|\|\||\n)\s*cd\s+("[^"]+"|'[^']+'|[~/][^\s;&|)]*)|\bgit\s+-C\s+("[^"]+"|'[^']+'|[~/][^\s;&|)]*)/g;

function clean(p) {
	const s = String(p || '').replace(/^["']|["']$/g, '');
	return s.startsWith('~') ? HOME + s.slice(1) : s;
}

/** Absolute folders a shell command moves into or points git at. Relative paths are ignored: no base to resolve. */
function bashDirs(cmd) {
	const out = [];
	for (const m of String(cmd || '').matchAll(BASH_DIRS)) {
		const p = clean(m[1] || m[2]);
		if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) out.push(p);
	}
	return out;
}

/** Records one path in a session's map (path -> { edited, at }); an edit wins over a visit. */
function note(map, p, edited, at) {
	if (!p) return;
	const cur = map.get(p);
	map.delete(p); // re-insert: the map's order is recency
	map.set(p, { edited: !!(edited || (cur && cur.edited)), at: at || (cur && cur.at) || null });
	if (map.size > MAX_PATHS) map.delete(map.keys().next().value);
}

/** The map as a card field: newest last. */
function list(map) {
	return [...map].map(([path, v]) => ({ path, edited: v.edited, at: v.at }));
}

module.exports = { bashDirs, note, list };
