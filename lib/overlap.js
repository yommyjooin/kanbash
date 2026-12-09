// Same-file warning (plan changes-view P5, design C): sessions in different worktrees of one repository that change
// the same files. Each worktree's changes = branch mode (merge base → files on disk, untracked included), as line
// ranges on the base side. Ranges that overlap or touch → "lines" (red); same file only → "file" (amber).
// All git work is cached and refreshed in the background (rule 3): the board poll reads the cache only.
'use strict';
const path = require('path');
const { git, baseOf, background } = require('./changes');
const { pathKey } = require('./platform');
const { gitAnswer, gitCache } = require('./identity');

const TTL_MS = 20000;
const MAX_UNTRACKED = 200;
const MAX_FILES_SHOWN = 20;
const WHOLE = [0, Infinity]; // binary or untracked: the whole file

// top -> git common dir (one per repository; worktrees share it). undefined while resolving, null outside git (or
// after a failed git call, asked again later: CR-35). Relative to top on older git; resolved here (no --path-format,
// which needs git 2.31+).
const commonOf = gitCache((top) => gitAnswer(top, ['rev-parse', '--git-common-dir']).then((v) => (v ? path.resolve(top, v) : v === undefined ? undefined : null)));

/** `git diff -U0` → Map(path → [[start, end], …]) in base-side line numbers. An insertion after line s is [s, s + 1]. */
function parseRanges(out) {
	const files = new Map();
	let cur = null;
	for (const l of out.split('\n')) {
		if (l.startsWith('diff --git ')) {
			const m = / b\/(.*)$/.exec(l);
			cur = m ? m[1] : null;
			if (cur) files.set(cur, []);
		} else if (cur && l.startsWith('+++ ') && l !== '+++ /dev/null') {
			// A rename names the new path here; keep it as the file's key.
			const p = l.slice(4).replace(/\t$/, '').replace(/^b\//, ''); // git adds a tab after names with spaces
			if (p !== cur) {
				files.set(p, files.get(cur));
				files.delete(cur);
				cur = p;
			}
		} else if (cur && l.startsWith('@@ ')) {
			const m = /^@@ -(\d+)(?:,(\d+))? /.exec(l);
			if (!m) continue;
			const s = +m[1];
			const c = m[2] === undefined ? 1 : +m[2];
			files.get(cur).push(c === 0 ? [s, s + 1] : [s, s + c - 1]);
		} else if (cur && l.startsWith('Binary files ')) files.get(cur).push(WHOLE);
	}
	return files;
}

async function changedOf(top) {
	const base = await baseOf(top, 'branch');
	const [diff, untracked] = await Promise.all([
		// Fixed prefixes and no textconv: the user's diff config (noprefix, mnemonicPrefix, textconv) must not change the parse.
		git(top, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-M', base.from, '--']),
		git(top, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name', '--', ':/']),
	]);
	const files = parseRanges(diff);
	for (const p of untracked.split('\0').filter(Boolean).slice(0, MAX_UNTRACKED)) files.set(p, [WHOLE]);
	return { base: base.label, files };
}

// top -> { at, pending, value }
const cache = new Map();
function changed(top) {
	let e = cache.get(top);
	if (!e) cache.set(top, (e = { at: 0, pending: false, value: null }));
	if (!e.pending && Date.now() - e.at > TTL_MS) {
		e.pending = true;
		background(() => changedOf(top))
			.then((v) => (e.value = v))
			.catch(() => (e.value = null))
			.finally(() => {
				e.at = Date.now();
				e.pending = false;
			});
	}
	return e.value;
}

const touches = (a, b) => a[0] <= b[1] + 1 && b[0] <= a[1] + 1; // git also conflicts on adjacent hunks
const rangesTouch = (as, bs) => as.some((a) => bs.some((b) => touches(a, b)));
const label = (rs) => (rs.some((r) => r[1] === Infinity) ? null : rs.map(([s, e]) => (s === e ? `${s}` : `${s}–${e}`)).join(', '));

/**
 * Overlaps between cards. entries: [{ key, name, top }] (one per card and repository it changes).
 * Returns Map(card key → { level, files, others: [{ key, name, repo, otherRepo, level, files: [{ path, level, mine, theirs }] }] }).
 */
function overlaps(entries) {
	const groups = new Map(); // common dir -> entries with data
	for (const e of entries) {
		const cd = commonOf(e.top);
		const data = cd && changed(e.top);
		if (!data || !data.files.size) continue;
		if (!groups.has(cd)) groups.set(cd, []);
		groups.get(cd).push({ ...e, data });
	}
	const out = new Map();
	const add = (a, b, files) => {
		let o = out.get(a.key);
		if (!o) out.set(a.key, (o = { level: 'file', files: 0, paths: new Set(), others: [] }));
		const level = files.some((f) => f.level === 'lines') ? 'lines' : 'file';
		o.others.push({ key: b.key, name: b.name, repo: a.top, otherRepo: b.top, base: a.data.base, level, count: files.length, files: files.slice(0, MAX_FILES_SHOWN) });
		if (level === 'lines') o.level = 'lines';
		for (const f of files) o.paths.add(f.path);
		o.files = o.paths.size; // two sessions in one worktree share their files: count each file once
	};
	for (const list of groups.values()) {
		for (let i = 0; i < list.length; i++)
			for (let j = i + 1; j < list.length; j++) {
				const a = list[i];
				const b = list[j];
				// Same worktree: the same files on disk, not a merge risk (the turn view's "mixed" note covers it).
				if (a.key === b.key || pathKey(a.top) === pathKey(b.top)) continue;
				const files = [];
				for (const [p, ra] of a.data.files) {
					const rb = b.data.files.get(p);
					if (!rb) continue;
					files.push({ path: p, level: rangesTouch(ra, rb) ? 'lines' : 'file', mine: label(ra), theirs: label(rb) });
				}
				if (!files.length) continue;
				files.sort((x, y) => (x.level === y.level ? x.path.localeCompare(y.path) : x.level === 'lines' ? -1 : 1));
				add(a, b, files);
				add(b, a, files.map((f) => ({ ...f, mine: f.theirs, theirs: f.mine })));
			}
	}
	for (const o of out.values()) delete o.paths;
	return out;
}

/** Forgets cached ranges (the base branch changed). */
function invalidate() {
	cache.clear();
}

module.exports = { overlaps, parseRanges, invalidate };
