'use strict';
// Phase 6b (ADR 0002): the service a desktop app installs runs the app's own binary as Node, and the board tells
// its version to the app. Only pure text is checked here: no test installs or restarts a real service.
const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../lib/service');
const { request, startBoard } = require('./helpers');

test('service units: the app binary runs server.js with ELECTRON_RUN_AS_NODE; a checkout install does not', () => {
	const app = service.envFor('/Applications/Kanbash.app/Contents/MacOS/Kanbash', true);
	assert.equal(app.ELECTRON_RUN_AS_NODE, '1');
	const plist = service.plistText('/Applications/Kanbash.app/Contents/MacOS/Kanbash', '/Applications/Kanbash.app/Contents/Resources/app', app);
	assert.match(plist, /<array><string>\/Applications\/Kanbash\.app\/Contents\/MacOS\/Kanbash<\/string><string>\/Applications\/Kanbash\.app\/Contents\/Resources\/app\/server\.js<\/string><\/array>/);
	assert.match(plist, /<key>ELECTRON_RUN_AS_NODE<\/key><string>1<\/string>/);
	assert.match(plist, /<key>Label<\/key><string>local\.kanbash<\/string>/, 'the 0.2.0 name; install removes local.claude-board');
	assert.match(plist, /<key>KANBASH_DIR<\/key>/);
	const unit = service.unitText('/opt/Kanbash/kanbash', '/opt/Kanbash/resources/app', app);
	assert.match(unit, /^ExecStart="\/opt\/Kanbash\/kanbash" "\/opt\/Kanbash\/resources\/app\/server\.js"$/m);
	assert.match(unit, /^Environment="ELECTRON_RUN_AS_NODE=1"$/m);
	const plain = service.envFor('/opt/homebrew/bin/node', false);
	assert.equal(plain.ELECTRON_RUN_AS_NODE, undefined);
	assert.doesNotMatch(service.plistText('/opt/homebrew/bin/node', '/src/kanbash', plain), /ELECTRON_RUN_AS_NODE/);
});

test('the board sends its version on /favicon.ico (only with the cookie)', { skip: process.platform === 'win32' && 'the stand-in CLIs are #! scripts' }, async (t) => {
	const b = await startBoard();
	t.after(() => b.stop());
	const r = await b.req('GET', '/favicon.ico');
	assert.equal(r.status, 204);
	assert.equal(r.headers['x-kanbash-version'], require('../package.json').version);
	const anon = await request(b.port, 'GET', '/favicon.ico');
	assert.notEqual(anon.status, 204);
	assert.equal(anon.headers['x-kanbash-version'], undefined);
});
