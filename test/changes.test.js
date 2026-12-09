'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { repo, git, tmp } = require('./helpers');
process.env.CLAUDE_BOARD_DIR = tmp('kanbash-changes-'); // baseOf reads the board's settings: never the real ones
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

test('reposOf: the same card answers from memory; a new touched path is seen; missing folders walk up (CR-21)', async () => {
	const path = require('path');
	const a = repo({ 'a.txt': 'a\n' });
	const b = repo({ 'b.txt': 'b\n' });
	const card = { key: 'cr21', cwd: path.join(a, 'missing', 'deep'), touchedPaths: [{ path: path.join(a, 'gone', 'x', 'f.js'), edited: true, at: 't1' }] };
	await changes.reposReady(card);
	const first = changes.reposOf(card);
	assert.deepEqual(first.map((r) => [r.top, r.home]), [[a, true]], 'a missing folder resolves to its nearest existing parent');
	assert.equal(changes.reposOf({ ...card }), first, 'same folder and paths: the answer is reused');
	card.touchedPaths = [...card.touchedPaths, { path: path.join(b, 'b.txt'), edited: true, at: 't2' }];
	const second = await changes.reposReady(card);
	assert.notEqual(second, first);
	assert.equal(second.length, 1, 'scratch folders (temp) count only as home');
	assert.equal(second[0].home, true);
});

test('defaultBranch: cached per folder, and follows a branch change at once (CR-23)', async () => {
	const dir = repo({ 'a.txt': 'a\n' });
	git(dir, 'checkout', '-q', '-b', 'feat');
	git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
	let base = await changes.baseOf(dir, 'branch');
	assert.deepEqual([base.label, base.rule, base.ahead], ['main', 'local', 1]);
	assert.equal((await changes.baseOf(dir, 'branch')).label, 'main', 'the second answer is the same');
	git(dir, 'branch', '-m', 'main', 'release');
	base = await changes.baseOf(dir, 'branch');
	assert.deepEqual([base.label, base.rule], ['release', 'guess'], 'a renamed branch shows without waiting');
});
