'use strict';
// Plan rule 9: paths are keys only after normalising (real path, one separator, case-folded where the volume ignores case).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp } = require('./helpers');
const { pathKey } = require('../lib/platform');

test('pathKey: a symlink and its target share one key', () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, 'real'));
	fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
	assert.equal(pathKey(path.join(dir, 'link')), pathKey(path.join(dir, 'real')));
});

test('pathKey: a missing path keeps its tail under the real path of its nearest parent', () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, 'real'));
	fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
	assert.equal(pathKey(path.join(dir, 'link', 'gone', 'x')), path.join(pathKey(path.join(dir, 'real')), 'gone', 'x'));
	assert.equal(pathKey(''), '');
});

test('pathKey: other letter case gives the same key on a case-insensitive volume', { skip: process.platform === 'linux' && 'Linux volumes are case-sensitive' }, () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, 'Repo'));
	if (!fs.existsSync(path.join(dir, 'repo'))) return; // a case-sensitive volume on macOS/Windows: nothing to fold
	assert.equal(pathKey(path.join(dir, 'repo')), pathKey(path.join(dir, 'Repo')));
});
