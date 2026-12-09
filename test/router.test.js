'use strict';
// lib/router.js and the route table (CR-40): the first route in table order wins, params stay raw, `when` and 405.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmp } = require('./helpers');

process.env.CLAUDE_BOARD_DIR = tmp('kanbash-router-'); // the route modules load lib/store; no real data folder
const router = require('../lib/router');
const { inventory } = require('../lib/routes');

const req = (method, headers = {}) => ({ method, headers });
const url = (p) => new URL(p, 'http://127.0.0.1:1');

test('match: method, exact path, regex params (raw), any method, a list of methods; first route wins', () => {
	const seen = [];
	const table = [
		{ method: 'GET', path: '/a', handler: () => seen.push('a') },
		{ method: ['GET', 'PUT'], path: /^\/c\/(?<key>[^/]+)\/x$/, handler: () => {} },
		{ method: '*', path: /^\/c\/(?<key>[^/]+)\/x$/, handler: () => {} },
	];
	assert.equal(router.match(table, req('GET'), url('/a')).route, table[0]);
	assert.equal(router.match(table, req('POST'), url('/a')), null);
	const hit = router.match(table, req('PUT'), url('/c/card%3A1/x'));
	assert.equal(hit.route, table[1]);
	assert.deepEqual(hit.params, { key: 'card%3A1' }, 'the handler decodes a param itself');
	assert.equal(router.match(table, req('DELETE'), url('/c/k/x')).route, table[2]);
	assert.equal(router.match(table, req('GET'), url('/c/k/x/y')), null);
});

test('match: a route whose `when` is false is skipped; strictOn finds the 405 route of a path', () => {
	const table = [
		{ method: 'GET', path: '/f', when: (r) => !!r.headers.probe, handler: () => {} },
		{ method: '*', path: '/f', handler: () => {} },
		{ method: 'POST', path: '/s', notAllowed: { error: 'POST only' }, handler: () => {} },
	];
	assert.equal(router.match(table, req('GET', { probe: '1' }), url('/f')).route, table[0]);
	assert.equal(router.match(table, req('GET'), url('/f')).route, table[1]);
	assert.equal(router.strictOn(table, '/s'), table[2]);
	assert.equal(router.strictOn(table, '/f'), null);
});

test('the route table: each method and path once; the main routes are in it', () => {
	const list = inventory();
	const keys = list.map((r) => `${r.method} ${r.path}`);
	assert.equal(new Set(keys).size, keys.length, 'each method and path once');
	for (const k of ['GET /api/board', 'POST /api/cards', 'PUT /api/settings', 'GET /api/templates', 'GET /api/automations', 'POST /mcp', 'POST /api/signin', 'POST /api/events', 'GET /'])
		assert.ok(keys.includes(k), `${k} is in the table`);
	assert.ok(list.length >= 70, `found ${list.length} routes`);
});

test('HEAD takes a GET route, never a stream route (CR-59)', () => {
	const table = [
		{ method: 'GET', path: '/api/stream', keyInQuery: true, handler: 's' },
		{ method: 'GET', path: '/api/board', handler: 'b' },
	];
	assert.equal(router.match(table, req('HEAD'), url('/api/board')).route.handler, 'b');
	assert.equal(router.match(table, req('HEAD'), url('/api/stream')), null);
});

test('a path with a 405 answer has exactly one route, so a new route cannot remove the 405 silently (CR-40 review)', () => {
	const { table } = require('../lib/routes');
	const all = table(new Proxy({}, { get: () => () => {} }));
	for (const strict of all.filter((r) => r.notAllowed)) {
		const same = all.filter((r) => String(r.path) === String(strict.path));
		assert.equal(same.length, 1, `${strict.path} has one route`);
	}
});
