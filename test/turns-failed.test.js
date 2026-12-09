'use strict';
// CR-28: the turn sweep keeps the baselines of an agent whose source failed in the last build.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp } = require('./helpers');

// Before the module loads: its data folder is a temporary one with two saved turns.
process.env.CLAUDE_BOARD_DIR = tmp('kanbash-data-');
const at = new Date().toISOString();
const entry = (agent) => ({ at, ...(agent ? { agent } : {}), trees: { '/repo': { tree: 'abc', late: false, takenAt: at } }, edited: [] });
fs.writeFileSync(path.join(process.env.CLAUDE_BOARD_DIR, 'turns.json'), JSON.stringify({ 'claude-session': entry('claude'), 'codex:old-format': entry(null) }));
const turns = require('../lib/turns');

test('expire: a failed source keeps its turns; a gone session of a working source loses them', () => {
	turns.start(() => []); // reads turns.json: the board does this only after it holds the lock (CR-02)
	const others = [{ key: 'opencode:ses_x' }];
	turns.expire(others, ['claude', 'codex']);
	assert.ok(turns.forRepo('claude-session', '/repo'), 'claude failed: kept');
	assert.ok(turns.forRepo('codex:old-format', '/repo'), 'codex failed: kept (agent from the key prefix)');
	turns.expire(others, ['claude']);
	assert.equal(turns.forRepo('codex:old-format', '/repo'), null, 'codex answered and the session is gone');
	assert.ok(turns.forRepo('claude-session', '/repo'));
	turns.expire(others, []);
	assert.equal(turns.forRepo('claude-session', '/repo'), null);
});
