'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanLabels } = require('../lib/labels');

test('cleanLabels: a list or a comma string; trimmed, spaces collapsed, duplicates dropped with case ignored', () => {
	assert.deepEqual(cleanLabels(' bug ,  client  A, Bug,,'), ['bug', 'client A']);
	assert.deepEqual(cleanLabels(['ops', 'OPS', ' ']), ['ops']);
	assert.deepEqual(cleanLabels(''), []);
	assert.deepEqual(cleanLabels(undefined), []);
});

test('cleanLabels: null past a limit or for a wrong type', () => {
	assert.equal(cleanLabels(['x'.repeat(33)]), null);
	assert.equal(cleanLabels(['a,b']), null);
	assert.equal(cleanLabels(['a\u0001b']), null);
	assert.deepEqual(cleanLabels(['a\nb']), ['a b'], 'white space, newlines included, becomes one space');
	assert.equal(cleanLabels(Array.from({ length: 9 }, (_, i) => `l${i}`)), null);
	assert.equal(cleanLabels([1]), null);
	assert.equal(cleanLabels({ a: 1 }), null);
});
