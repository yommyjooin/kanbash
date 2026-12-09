'use strict';
// CR-18: one snapshot per repository serves the tabs, the list and the diff of a Changes view for a few seconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, repo } = require('./helpers');

process.env.CLAUDE_BOARD_DIR = tmp('kanbash-share-');
const snap = require('../lib/snapshot');
const changes = require('../lib/changes');

test('shared snapshot: one per repository for SHARE_MS; files and patch of one view reuse it (CR-18)', async () => {
	const dir = repo({ 'a.txt': 'a\n' });
	const turn = { tree: (await snap.snapshot(dir)).tree, at: new Date().toISOString(), edited: [] };
	fs.writeFileSync(path.join(dir, 'a.txt'), 'a\nb\n');
	assert.equal(snap.shared(dir), snap.shared(dir), 'one snapshot in flight per repository');
	const list = await changes.filesCached(dir, 'turn', turn);
	assert.deepEqual(list.files.map((f) => [f.path, f.add]), [['a.txt', 1]]);
	fs.writeFileSync(path.join(dir, 'b.txt'), 'new\n');
	const d = await changes.patch(dir, 'turn', 'a.txt', turn);
	assert.ok(d.lines.includes('+b'));
	const again = await changes.filesCached(dir, 'turn', turn);
	assert.equal(again, list, 'the list is shared too: b.txt shows at the next view after a few seconds');
	assert.equal((await snap.shared(dir)).tree, list.to);
});
