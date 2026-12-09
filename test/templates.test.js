'use strict';
// Task templates (decision U18): seeding in the caller's language, validation, edit, reset and delete.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard } = require('./helpers');
const templates = require('../lib/templates');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';

test('templates: defaults and validation', () => {
	assert.deepEqual(templates.seed('en').map((x) => x.id), ['bug', 'feature', 'refactor', 'investigate', 'docs']);
	assert.equal(templates.seed('ko')[0].name, '버그 수정');
	assert.equal(templates.seed('xx')[0].name, 'Bug fix', 'an unknown language seeds English');
	assert.equal(templates.builtIn('investigate', 'en').readOnly, true);
	assert.ok(templates.seed('en').every((x) => x.builtIn && x.automation === null));
	assert.ok(templates.clean({ name: 'x' }).value);
	assert.ok(templates.clean({}).error);
	assert.ok(templates.clean({ name: 'x'.repeat(41) }).error);
	assert.ok(templates.clean({ name: 'x', dos: Array.from({ length: 31 }, () => 'a') }).error);
	assert.ok(templates.clean({ name: 'x', done: ['a'.repeat(301)] }).error);
	assert.ok(templates.clean({ name: 'x', labels: ['a,b'] }).error);
	assert.ok(templates.clean({ name: 'x', agent: 'vim' }).error);
	assert.ok(templates.clean({ name: 'x', base: '--evil' }).error);
	assert.deepEqual(templates.clean({ name: 'x', dos: 'a\n\n b ' }).value.dos, ['a', 'b'], 'text splits into trimmed lines');
});

test('templates API', { skip }, async (t) => {
	const board = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => board.stop());
	const get = (p, o) => board.req('GET', p, o);

	await t.test('the first read seeds the built-ins; an unedited built-in is shown in the language asked', async () => {
		const r = await get('/api/templates?lang=ko');
		assert.equal(r.status, 200);
		assert.equal(r.body.templates.length, 5);
		assert.equal(r.body.templates[0].name, '버그 수정');
		assert.equal((await get('/api/templates?lang=en')).body.templates[0].name, 'Bug fix');
	});

	let made;
	await t.test('create: 201; bad input 400 bad-template', async () => {
		made = await board.req('POST', '/api/templates', { body: { name: 'Mine', purpose: 'p', labels: ['ui'], goal: 'g', dos: ['a', 'b'], agent: 'codex', readOnly: false, worktree: true, base: 'main' } });
		assert.equal(made.status, 201);
		assert.equal(made.body.builtIn, false);
		assert.equal(made.body.automation, null);
		assert.deepEqual(made.body.dos, ['a', 'b']);
		for (const body of [{}, { name: '  ' }, { name: 'x'.repeat(41) }, { name: 'x', verify: Array.from({ length: 31 }, () => 'l') }, { name: 'x', donts: ['y'.repeat(301)] }, { name: 'x', labels: ['a,b'] }]) {
			const r = await board.req('POST', '/api/templates', { body });
			assert.equal(r.status, 400);
			assert.equal(r.body.code, 'bad-template');
		}
		assert.equal((await get('/api/templates')).body.templates.length, 6);
	});

	await t.test('update: replaces the fields; 404 unknown; 400 bad input', async () => {
		const r = await board.req('PUT', `/api/templates/${made.body.id}`, { body: { name: 'Mine 2', done: 'x\ny' } });
		assert.equal(r.status, 200);
		assert.equal(r.body.name, 'Mine 2');
		assert.deepEqual(r.body.done, ['x', 'y']);
		assert.equal(r.body.agent, null, 'a field left out is cleared');
		assert.equal((await board.req('PUT', '/api/templates/nope', { body: { name: 'x' } })).status, 404);
		assert.equal((await board.req('PUT', `/api/templates/${made.body.id}`, { body: { name: '' } })).status, 400);
	});

	await t.test('built-ins: editable, reset to the default, never deleted', async () => {
		const e = await board.req('PUT', '/api/templates/bug', { body: { name: 'Fix', dos: ['one'] } });
		assert.equal(e.status, 200);
		assert.equal(e.body.builtIn, true);
		const del = await board.req('DELETE', '/api/templates/bug');
		assert.equal(del.status, 400);
		assert.equal(del.body.code, 'built-in');
		const r = await board.req('POST', '/api/templates/bug/reset?lang=en');
		assert.equal(r.status, 200);
		assert.equal(r.body.name, 'Bug fix');
		assert.equal(r.body.dos.length, 2);
		assert.equal((await board.req('POST', '/api/templates/nope/reset')).status, 404);
		assert.equal((await board.req('POST', `/api/templates/${made.body.id}/reset`)).body.code, 'not-built-in');
	});

	await t.test('delete: a user template goes; unknown is 404', async () => {
		assert.equal((await board.req('DELETE', `/api/templates/${made.body.id}`)).status, 200);
		assert.equal((await board.req('DELETE', `/api/templates/${made.body.id}`)).status, 404);
		assert.equal((await get('/api/templates')).body.templates.length, 5);
	});
});

test('templates: an unedited built-in follows the UI language; an edited one keeps its text', { skip }, async (t) => {
	const board = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => board.stop());
	const names = async (lang) => (await board.req('GET', `/api/templates?lang=${lang}`)).body.templates.map((x) => x.name);
	assert.equal((await names('ko'))[0], '버그 수정', 'seeded in Korean');
	assert.equal((await names('en'))[0], 'Bug fix', 'shown in English when the UI is English');
	assert.equal((await board.req('PUT', '/api/templates/bug?lang=en', { body: { name: 'My bug flow' } })).status, 200);
	assert.equal((await names('ko'))[0], 'My bug flow', 'the edited text stays in any language');
	assert.equal((await board.req('POST', '/api/templates/bug/reset?lang=ko', {})).status, 200);
	assert.equal((await names('en'))[0], 'Bug fix', 'after a reset it follows the language again');
});
