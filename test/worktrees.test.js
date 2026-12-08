'use strict';
// Phase 2a worktree rules W1–W10 against temporary repositories. Never touches a real repository.
// Local submodules need protocol.file.allow (git ≥ 2.38); set for this process only, before the modules load.
Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' });
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const helpers = require('./helpers');
const { git, tmp, ROOT } = helpers;
// Worktrees land beside each temporary repository (W1): remove this file's own `<repo>--*` folders afterwards.
const made = [];
const repo = (...a) => (made.push(helpers.repo(...a)), made[made.length - 1]);
test.after(() => {
	for (const m of made)
		for (const n of fs.readdirSync(path.dirname(m)).filter((x) => x.startsWith(path.basename(m) + '--'))) fs.rmSync(path.join(path.dirname(m), n), { recursive: true, force: true });
});
const wt = require('../lib/worktrees');

const byPath = (list, p) => list.find((w) => fs.realpathSync(w.path) === fs.realpathSync(p));

test('add: next to the main checkout as <repo>--<name>, branch agent/<name>-<6 hex>; a branch "agent" switches to agents/', async () => {
	const main = repo({ 'a.txt': 'a\n' });
	const a = await wt.add(main, 'Fix Login!');
	assert.equal(a.path, path.join(path.dirname(main), `${path.basename(main)}--fix-login`));
	assert.match(a.branch, /^agent\/fix-login-[0-9a-f]{6}$/);
	assert.equal(a.fallback, null);
	await assert.rejects(wt.add(main, 'fix login'), { code: 'exists' });
	const other = repo({ 'a.txt': 'a\n' });
	git(other, 'branch', 'agent');
	assert.match((await wt.add(other, 'x')).branch, /^agents\/x-[0-9a-f]{6}$/);
	await assert.rejects(wt.add(main, '!!!'), { code: 'bad-name' });
});

test('add: a repository with a submodule gets it checked out (W4)', async () => {
	const sub = repo({ 's.txt': 's\n' });
	const main = repo({ 'a.txt': 'a\n' });
	git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib/sub');
	git(main, 'commit', '-q', '-m', 'sub');
	const a = await wt.add(main, 'with-sub');
	assert.equal(a.submodules, true);
	assert.ok(fs.existsSync(path.join(a.path, 'lib', 'sub', 's.txt')));
});

test('placeFor: a synced parent falls back to the data folder (W1)', () => {
	assert.ok(wt.SYNCED.test('/Users/x/Library/Mobile Documents/com~apple~CloudDocs/code'));
	assert.ok(wt.SYNCED.test('C:\\Users\\x\\OneDrive - Org\\code'));
	assert.ok(!wt.SYNCED.test('/Users/x/Development'));
});

test('list: kinds and safety states (W3, W6, W10)', async () => {
	const remote = tmp();
	git(remote, 'init', '-q', '--bare', '-b', 'main');
	const main = repo({ 'a.txt': 'a\n', '.gitignore': 'big.bin\n' });
	git(main, 'remote', 'add', 'origin', remote);
	git(main, 'push', '-q', '-u', 'origin', 'main');
	git(main, 'remote', 'set-head', 'origin', 'main');

	const merged = await wt.add(main, 'merged'); // no commits: already in the base
	const unpushed = await wt.add(main, 'unpushed');
	git(unpushed.path, 'commit', '-q', '--allow-empty', '-m', 'work');
	const pushed = await wt.add(main, 'pushed');
	git(pushed.path, 'commit', '-q', '--allow-empty', '-m', 'work');
	git(pushed.path, 'push', '-q', '-u', 'origin', pushed.branch);
	const dirty = await wt.add(main, 'dirty');
	fs.writeFileSync(path.join(dirty.path, 'new.txt'), 'x');
	const user = path.join(tmp(), 'mine');
	git(main, 'worktree', 'add', '-q', '-b', 'mine', user);
	const claude = path.join(main, '.claude', 'worktrees', 'c1');
	git(main, 'worktree', 'add', '-q', '-b', 'claude/c1', claude);

	const list = await wt.list(main);
	assert.equal(list[0].kind, 'main');
	const s = (p) => byPath(list, p);
	assert.deepEqual([s(merged.path).kind, s(merged.path).state, s(merged.path).safe], ['board', 'merged', true]);
	assert.equal(s(unpushed.path).state, 'unpushed');
	assert.deepEqual([s(pushed.path).state, s(pushed.path).safe, s(pushed.path).confirm], ['pushed', false, true]);
	assert.equal(s(dirty.path).state, 'dirty');
	assert.equal(s(user).kind, 'user');
	assert.equal(s(claude).kind, 'claude');
	assert.equal(list[0].base, 'origin/main');

	// remove: refusals, confirm, the ignored-files stop, and the branch survives.
	await assert.rejects(wt.remove(main, main), { code: 'main' });
	await assert.rejects(wt.remove(main, claude), { code: 'claude' });
	await assert.rejects(wt.remove(main, dirty.path), { code: 'unsafe' });
	await assert.rejects(wt.remove(main, pushed.path), { code: 'unsafe' });
	assert.ok((await wt.remove(main, pushed.path, { confirm: true })).removed);
	fs.writeFileSync(path.join(merged.path, 'big.bin'), Buffer.alloc(2 * 1024 * 1024));
	await assert.rejects(wt.remove(main, merged.path), (e) => e.code === 'ignored' && e.ignored[0].path === 'big.bin');
	await wt.remove(main, merged.path, { ignoredOk: true });
	assert.ok(!fs.existsSync(merged.path));
	assert.ok(git(main, 'branch', '--list', merged.branch).includes(merged.branch), 'the branch is kept');
});

test('npm run worktrees -- --clean: removes only the safe one', async () => {
	const main = repo({ 'a.txt': 'a\n' });
	const safe = await wt.add(main, 'safe');
	const kept = await wt.add(main, 'kept');
	git(kept.path, 'commit', '-q', '--allow-empty', '-m', 'work');
	const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'worktrees.js'), '--repo', main, '--clean'], { encoding: 'utf8', env: process.env });
	assert.match(out, /Removed 1\./);
	assert.ok(!fs.existsSync(safe.path));
	assert.ok(fs.existsSync(kept.path));
});
