// Repository identity (plan multi-agent Phase 2a): a folder belongs to the repository of its git common dir, so
// worktrees made by the board, by Claude (`.claude/worktrees/`) or by the user (`git worktree add`) group as one.
// Answers come from a cache that git fills in the background; undefined means "not known yet".
'use strict';
const path = require('path');
const { git, background } = require('./changes');

// CR-35: only git's own "not a git repository" is final. A timeout or a missing folder is asked again later.
let retryMs = 60000;
/** git's output (trimmed), null when the folder is not in a git repository, or undefined when git failed otherwise. */
const gitAnswer = (cwd, args) =>
	git(cwd, args).then(
		(out) => out.trim(),
		(err) => (/not a git repository/i.test(String((err && err.message) || '')) ? null : undefined),
	);

/**
 * A cache of answers that git fills in the background: get(key) is the value, undefined while pending. A failed
 * answer reads as null and is asked again after retryMs.
 */
function gitCache(ask) {
	const known = new Map(); // key -> { value, retryAt }
	return (key) => {
		const k = known.get(key);
		if (k && !(k.retryAt && Date.now() >= k.retryAt)) return k.value;
		const value = k ? k.value : undefined;
		known.set(key, { value });
		background(() => ask(key)).then((v) => known.set(key, v === undefined ? { value: null, retryAt: Date.now() + retryMs } : { value: v }));
		return value;
	};
}

// folder -> { main, top, worktree } | null (not in git) | undefined (pending)
const lookup = gitCache((cwd) => gitAnswer(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']).then((out) => (out ? resolve(out) : out === undefined ? undefined : null)));

/**
 * main: the main worktree (bare repository: the folder holding `<name>.git`); top: this checkout's top folder;
 * worktree: { name, path } when top is a linked worktree, else null.
 */
function resolve(out) {
	const [common, top] = out.split('\n').map((s) => s.trim());
	if (!common || !top) return null;
	// `<repo>/.git` → the repo; a bare `<name>.git` → the folder holding it; anything else (a submodule's
	// `.git/modules/<name>`, a GIT_DIR elsewhere) → the checkout itself.
	const base = path.basename(common);
	const main = base === '.git' || base.endsWith('.git') ? path.dirname(common) : top;
	const isMain = path.resolve(top) === path.resolve(main);
	return { main, top, worktree: isMain ? null : { name: path.basename(top), path: top } };
}

function identityOf(cwd) {
	return cwd ? lookup(cwd) : null;
}

/** Applies identity to a card in place: repo = main worktree; a linked worktree gets its chip if the agent gave none. */
function applyIdentity(card) {
	const id = identityOf(card.cwd);
	if (!id) return card;
	card.repo = id.main;
	if (id.worktree && !card.worktree) card.worktree = { name: id.worktree.name, path: id.worktree.path, originalCwd: null };
	return card;
}

module.exports = { identityOf, applyIdentity, resolve, gitAnswer, gitCache, _setRetryMs: (ms) => (retryMs = ms) };
