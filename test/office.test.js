'use strict';
// Phase G: the office view ships with the page. The drawing itself is checked in a browser (plan, Phase G).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard } = require('./helpers');

test('office view: the page loads office.js and has the Board / Office switch (Phase G)', async (t) => {
	const b = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => b.stop());
	const page = await b.req('GET', '/');
	assert.equal(page.status, 200);
	assert.match(page.body, /<section class="office" id="office" hidden>/);
	assert.match(page.body, /data-view="office"/);
	assert.ok(page.body.indexOf('<script src="/app.js">') < page.body.indexOf('<script src="/office.js">'), 'office.js loads after app.js (it uses its globals)');
	const js = await b.req('GET', '/office.js');
	assert.equal(js.status, 200);
	assert.match(js.headers['content-type'], /javascript/);
	assert.match(js.body, /const Office = /);
	assert.doesNotMatch(js.body, /https?:\/\/(?!www\.w3\.org)/, 'no network: no outside URLs');
});
