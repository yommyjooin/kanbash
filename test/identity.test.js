'use strict';
// Phase 2a: worktrees from the board, from Claude and from the user group under one repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { repo, git, tmp } = require('./helpers');
const { identityOf, applyIdentity } = require('../lib/identity');

async function settled(p) {
	for (let i = 0; i < 100; i++) {
		const v = identityOf(p);
		if (v !== undefined) return v;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error('identity never settled');
}

test('identity: main checkout, a sibling worktree and a Claude-style nested one share the main folder', async () => {
	const main = repo({ 'a.txt': 'a\n', 'src/x.txt': 'x\n' });
	const sibling = path.join(tmp(), 'repo--feature');
	git(main, 'worktree', 'add', '-q', '-b', 'agent/feature-abc123', sibling);
	const nested = path.join(main, '.claude', 'worktrees', 'fix');
	git(main, 'worktree', 'add', '-q', '-b', 'claude/fix', nested);

	const m = await settled(path.join(main, 'src'));
	assert.equal(m.main, main);
	assert.equal(m.worktree, null);
	for (const [dir, name] of [[sibling, 'repo--feature'], [nested, 'fix']]) {
		const w = await settled(dir);
		assert.equal(fs.realpathSync(w.main), main, dir);
		assert.equal(w.worktree.name, name);
	}
	const card = applyIdentity({ cwd: sibling, repo: sibling, worktree: null });
	assert.equal(fs.realpathSync(card.repo), main);
	assert.equal(card.worktree.name, 'repo--feature');
	const claude = applyIdentity({ cwd: nested, worktree: { name: 'fix', path: nested, originalCwd: main } });
	assert.equal(claude.worktree.originalCwd, main, 'an agent-given worktree record is kept');
});

test('identity: null outside git; a submodule is its own repository', async () => {
	assert.equal(await settled(tmp()), null);
	const sub = repo({ 's.txt': 's\n' });
	const sup = repo({ 'r.txt': 'r\n' });
	git(sup, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib/sub');
	const id = await settled(path.join(sup, 'lib', 'sub'));
	assert.equal(fs.realpathSync(id.main), path.join(sup, 'lib', 'sub'));
	assert.equal(id.worktree, null);
});
