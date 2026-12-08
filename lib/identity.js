// Repository identity (plan multi-agent Phase 2a): a folder belongs to the repository of its git common dir, so
// worktrees made by the board, by Claude (`.claude/worktrees/`) or by the user (`git worktree add`) group as one.
// Answers come from a cache that git fills in the background; undefined means "not known yet".
'use strict';
const path = require('path');
const { tryGit } = require('./changes');

const known = new Map(); // folder -> { main, top, worktree } | null (not in git) | undefined (pending)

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
	if (!cwd) return null;
	if (known.has(cwd)) return known.get(cwd);
	known.set(cwd, undefined);
	tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']).then((out) => known.set(cwd, out ? resolve(out) : null));
	return undefined;
}

/** Applies identity to a card in place: repo = main worktree; a linked worktree gets its chip if the agent gave none. */
function applyIdentity(card) {
	const id = identityOf(card.cwd);
	if (!id) return card;
	card.repo = id.main;
	if (id.worktree && !card.worktree) card.worktree = { name: id.worktree.name, path: id.worktree.path, originalCwd: null };
	return card;
}

module.exports = { identityOf, applyIdentity, resolve };
