'use strict';
// CR-31: one marker parser for every provider; markers inside code fences and quotes do not count.
const test = require('node:test');
const assert = require('node:assert/strict');
const { lastLine } = require('../lib/markers');
const observed = require('../lib/providers/observed');

test('lastLine: the last marker outside fences and quotes wins', () => {
	assert.equal(lastLine('Done.\nresult: tests pass', 'result:'), 'tests pass');
	assert.equal(lastLine('result: one\ntext\n  RESULT:  two ', 'result:'), 'two', 'case and spaces as before');
	assert.equal(lastLine('Use this format:\n```\nneeds input: <question>\n```\nAll done.', 'needs input:'), null, 'inside a fence');
	assert.equal(lastLine('~~~md\nresult: example\n~~~\nresult: real', 'result:'), 'real');
	assert.equal(lastLine('```\n~~~\nresult: still fenced\n```', 'result:'), null, 'only the same fence character closes');
	assert.equal(lastLine('You wrote:\n> needs input: which port?\nI used 8080.', 'needs input:'), null, 'a quote');
	assert.equal(lastLine('needs input: which port?\n```js\nconst x = 1;\n```', 'needs input:'), 'which port?', 'a fence after the marker');
	assert.equal(lastLine(null, 'result:'), null);
	assert.equal(observed.lastLine, lastLine, 'the observed providers use the same parser');
});
