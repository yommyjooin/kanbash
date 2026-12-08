'use strict';
// Settings after the rename from Claude Board: KANBASH_* first, the old CLAUDE_BOARD_* names and data folder still work.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ENV_JS = path.join(__dirname, '..', 'lib', 'env.js');

/** Runs env.js in a child with only the given variables, so this process's environment never leaks in. */
function probe(vars, expr) {
	const home = vars.HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'kanbash-env-'));
	const code = `const e = require(${JSON.stringify(ENV_JS)}); process.stdout.write(JSON.stringify(${expr}));`;
	const out = execFileSync(process.execPath, ['-e', code], { env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...vars }, encoding: 'utf8' });
	return { value: JSON.parse(out === '' ? 'null' : out), home };
}

test('KANBASH_ wins over CLAUDE_BOARD_', () => {
	assert.equal(probe({ KANBASH_PORT: '5000', CLAUDE_BOARD_PORT: '6000' }, "e.env('PORT')").value, '5000');
});

test('the old CLAUDE_BOARD_ name is used when the new one is not set', () => {
	assert.equal(probe({ CLAUDE_BOARD_PORT: '6000' }, "e.env('PORT')").value, '6000');
});

test('an empty value counts as set (KANBASH_TMUX = "" turns tmux off)', () => {
	assert.equal(probe({ KANBASH_TMUX: '', CLAUDE_BOARD_TMUX: '/usr/bin/tmux' }, "e.env('TMUX')").value, '');
	assert.equal(probe({ CLAUDE_BOARD_TMUX: '' }, "e.env('TMUX')").value, '');
	assert.equal(probe({}, "e.env('TMUX') === undefined").value, true);
});

test('data folder: ~/.kanbash on a new install', () => {
	const { value, home } = probe({}, 'e.dataDir()');
	assert.equal(value, path.join(home, '.kanbash'));
});

test('data folder: an existing ~/.claude-board is kept while ~/.kanbash does not exist', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kanbash-env-'));
	fs.mkdirSync(path.join(home, '.claude-board'));
	assert.equal(probe({ HOME: home }, 'e.dataDir()').value, path.join(home, '.claude-board'));
	fs.mkdirSync(path.join(home, '.kanbash'));
	assert.equal(probe({ HOME: home }, 'e.dataDir()').value, path.join(home, '.kanbash'));
});

test('data folder: KANBASH_DIR, then CLAUDE_BOARD_DIR, win over the default', () => {
	assert.equal(probe({ KANBASH_DIR: '/tmp/a', CLAUDE_BOARD_DIR: '/tmp/b' }, 'e.dataDir()').value, '/tmp/a');
	assert.equal(probe({ CLAUDE_BOARD_DIR: '/tmp/b' }, 'e.dataDir()').value, '/tmp/b');
});

test('defaultDataDir ignores the variables (what an MCP shim with a bare environment finds)', () => {
	const { value, home } = probe({ KANBASH_DIR: '/tmp/a' }, '[e.dataDir(), e.defaultDataDir()]');
	assert.deepEqual(value, ['/tmp/a', path.join(home, '.kanbash')]);
});
