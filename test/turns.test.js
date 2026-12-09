'use strict';
// CR-13: turns.json is written whole (temp file and rename). A turns.json that does not parse is set aside, and no
// sweep deletes snapshots until the next start, because the lost turns may still use them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp } = require('./helpers');

const DATA = tmp('kanbash-turns-');
process.env.CLAUDE_BOARD_DIR = DATA;
const snap = require('../lib/snapshot');
const turns = require('../lib/turns');
const FILE = path.join(DATA, 'turns.json');

test('a cut turns.json is set aside; sweeps keep snapshots until the next start; saves use temp and rename (CR-13)', (t) => {
	const cut = '{"card:a":{"at":"2026-12-09T00:00:00Z","trees":{"/r":{"tree":"abc","gen":"s1/g';
	fs.writeFileSync(FILE, cut);
	const errors = [];
	t.mock.method(console, 'error', (m) => errors.push(m));
	const sweeps = t.mock.method(snap, 'sweep', () => ({ removed: [] }));
	t.mock.method(snap, 'clear', () => {});
	turns.start(() => []);
	const kept = fs.readdirSync(DATA).filter((f) => f.startsWith('turns.json.corrupt-'));
	assert.equal(kept.length, 1);
	assert.equal(fs.readFileSync(path.join(DATA, kept[0]), 'utf8'), cut, 'the bytes are kept');
	assert.match(errors.join('\n'), /turns\.json could not be read .*kept as/);
	assert.equal(fs.existsSync(FILE), false);

	assert.deepEqual(turns.sweep([{ key: 'card:b' }]), { removed: [] });
	assert.equal(sweeps.mock.callCount(), 0, 'no snapshot generation is deleted');

	const renames = [];
	const rename = fs.renameSync;
	t.mock.method(fs, 'renameSync', (a, b) => (renames.push([a, b]), rename(a, b)));
	turns.clear(); // the user's "Clear last-turn baselines": nothing is left to keep
	assert.deepEqual(renames, [[`${FILE}.${process.pid}.tmp`, FILE]]);
	assert.deepEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')), {});
	if (process.platform !== 'win32') assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);
	turns.sweep([{ key: 'card:b' }]);
	assert.equal(sweeps.mock.callCount(), 1, 'sweeps run again after a clear');
});
