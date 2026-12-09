'use strict';
// CR-15: transcripts are read in chunks; a line split across chunks (or inside a multi-byte character) stays whole.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp } = require('./helpers');
const { readLines } = require('../lib/lines');

test('readLines: chunk edges inside lines and characters; a line still being written waits', () => {
	const file = path.join(tmp(), 't.jsonl');
	const lines = ['{"a":"한글 텍스트"}', '', '{"b":"' + 'x'.repeat(40) + '"}', '{"c":"끝"}'];
	fs.writeFileSync(file, lines.join('\n') + '\n{"partial":');
	const got = [];
	const size = fs.statSync(file).size;
	const off = readLines(file, 0, size, (l) => got.push(l), 5);
	assert.deepEqual(got, lines);
	assert.equal(off, Buffer.byteLength(lines.join('\n') + '\n'), 'the offset stops before the unfinished line');
	fs.appendFileSync(file, '1}\n');
	const more = [];
	const end = readLines(file, off, fs.statSync(file).size, (l) => more.push(l), 3);
	assert.deepEqual(more, ['{"partial":1}']);
	assert.equal(end, fs.statSync(file).size);
	assert.equal(readLines(path.join(tmp(), 'missing'), 7, 100, () => assert.fail('no lines')), 7, 'a missing file keeps the offset');
});
