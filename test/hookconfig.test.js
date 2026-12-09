'use strict';
// Phase 3 "Connect status" (D1): the board adds and removes only its own hook entries, keeps the user's, backs up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp } = require('./helpers');

const home = tmp();
process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
process.env.CODEX_HOME = path.join(home, '.codex');
const hc = require('../lib/hookconfig');

test('install keeps the user\'s settings and hooks; remove puts the file back; a backup is made', () => {
	const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const mine = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
	fs.writeFileSync(file, JSON.stringify(mine, null, 2) + '\n');
	const before = hc.plan('claude');
	assert.equal(before.installed, false);
	assert.ok(before.install.diff.some((d) => d.op === '+' && d.line.includes('notify.js')));
	assert.ok(!/[a-f0-9]{48}/.test(before.command), 'no token in the command (S4)');
	const after = hc.apply('claude', 'install');
	assert.equal(after.installed, true);
	const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.equal(cfg.model, 'opus');
	assert.equal(cfg.hooks.Stop.length, 2, 'the user\'s Stop hook stays');
	for (const ev of hc.EVENTS) assert.ok(cfg.hooks[ev].some((g) => g.hooks.some((h) => h.command === hc.commandFor('claude'))), ev);
	assert.deepEqual(JSON.parse(fs.readFileSync(file + '.kanbash-bak', 'utf8')), mine);
	assert.equal(hc.apply('claude', 'install').installed, true, 'a second install changes nothing');
	assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop.length, 2);
	hc.apply('claude', 'remove');
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), mine);
});

test('codex: a new hooks.json; remove leaves an empty JSON object; a file that is not JSON is never touched', () => {
	const file = path.join(process.env.CODEX_HOME, 'hooks.json');
	assert.equal(hc.plan('codex').exists, false);
	hc.apply('codex', 'install');
	assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PermissionRequest);
	assert.ok(hc.commandFor('codex').endsWith(' codex'));
	hc.apply('codex', 'remove');
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
	fs.writeFileSync(file, '{ // comment\n}');
	assert.equal(hc.plan('codex').error, 'parse');
	assert.throws(() => hc.apply('codex', 'install'), { code: 'parse' });
	assert.equal(fs.readFileSync(file, 'utf8'), '{ // comment\n}');
});

test('a symlinked settings.json stays a link; the file it points to gets the change (CR-11)', { skip: process.platform === 'win32' && 'symlinks need extra rights on Windows' }, () => {
	const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
	const real = path.join(home, 'dotfiles', 'claude-settings.json');
	fs.mkdirSync(path.dirname(real), { recursive: true });
	fs.writeFileSync(real, JSON.stringify({ model: 'opus' }, null, 2) + '\n');
	fs.rmSync(file, { force: true });
	fs.symlinkSync(path.join('..', 'dotfiles', 'claude-settings.json'), file);
	assert.equal(hc.apply('claude', 'install').installed, true);
	assert.ok(fs.lstatSync(file).isSymbolicLink(), 'install keeps the link');
	assert.equal(fs.realpathSync(file), fs.realpathSync(real));
	const cfg = JSON.parse(fs.readFileSync(real, 'utf8'));
	assert.equal(cfg.model, 'opus');
	assert.ok(cfg.hooks.Stop, 'the change is in the real file');
	assert.equal(hc.apply('claude', 'remove').installed, false);
	assert.ok(fs.lstatSync(file).isSymbolicLink(), 'remove keeps the link');
	assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { model: 'opus' });
	assert.deepEqual(fs.readdirSync(path.dirname(real)), ['claude-settings.json'], 'no temp file is left');
});
