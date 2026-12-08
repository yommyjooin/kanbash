'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { repo, git, tmp } = require('./helpers');
const changes = require('../lib/changes');

test('branchList: local and remote branches; the remote HEAD pointer is not a branch', async () => {
	const origin = repo({ 'a.txt': 'a\n' });
	git(origin, 'branch', 'feature');
	const clone = tmp();
	git(clone, 'clone', '-q', origin, '.');
	const list = await changes.branchList(clone);
	assert.ok(list.includes('main'));
	assert.ok(list.includes('origin/main'));
	assert.ok(list.includes('origin/feature'));
	assert.ok(!list.includes('origin'), 'refs/remotes/origin/HEAD must not show as "origin"');
	assert.ok(!list.includes('origin/HEAD'));
});

// topOf answers from a cache that git fills in the background: undefined until then.
async function settled(p) {
	for (let i = 0; i < 50; i++) {
		const v = changes.topOf(p);
		if (v !== undefined) return v;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error('topOf never settled');
}

test('topOf: the top folder of a repository from a subfolder; null outside git', async () => {
	const r = repo({ 'src/x.txt': 'x\n' });
	assert.equal(await settled(`${r}/src`), r);
	assert.equal(await settled(tmp()), null);
});

test('branchList: the newest branch is listed too (regression: a trimmed first line lost it)', async () => {
	const r = repo({ 'a.txt': 'a\n' });
	git(r, 'checkout', '-q', '-b', 'newest');
	git(r, 'commit', '-q', '--allow-empty', '-m', 'newer');
	// Both commits can share one second, so the order is open; the old code dropped whichever came first.
	const list = await changes.branchList(r);
	assert.deepEqual([...list].sort(), ['main', 'newest']);
});
