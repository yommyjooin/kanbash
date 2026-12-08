'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, jsonl, iso } = require('./helpers');
const usage = require('../lib/usage');

const DAY = 24 * 3600 * 1000;

test('claude: one response repeated on several lines counts once; cache reads count as input', async () => {
	const dir = tmp();
	const u = (id, msAgo, extra = {}) => ({ type: 'assistant', timestamp: iso(msAgo), message: { id, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, ...extra } } });
	fs.mkdirSync(path.join(dir, 'p'));
	fs.writeFileSync(path.join(dir, 'p', 's.jsonl'), jsonl([u('m1', 1000), u('m1', 1000), u('m2', 2 * DAY), { type: 'user', timestamp: iso(), message: { usage: { input_tokens: 999 } } }]));
	await usage.claude.refresh(dir);
	const s = usage.claude.summary();
	assert.equal(s.ready, true);
	assert.deepEqual(s.day, { in: 110, out: 5 });
	assert.deepEqual(s.week, { in: 220, out: 10 });
});

test('claude: appended lines are read on the next refresh, not counted twice', async () => {
	const dir = tmp();
	const f = path.join(dir, 's.jsonl');
	const line = (id) => ({ type: 'assistant', timestamp: iso(), message: { id, usage: { input_tokens: 1, output_tokens: 1 } } });
	fs.writeFileSync(f, jsonl([line('a')]));
	await usage.claude.refresh(dir);
	fs.appendFileSync(f, jsonl([line('b')]));
	await usage.claude.refresh(dir);
	assert.deepEqual(usage.claude.summary().day, { in: 2, out: 2 });
});

test('codex: usage is the growth of the running total; newest rate limits win', async () => {
	const dir = tmp();
	const tc = (msAgo, inp, out, pct) => ({
		timestamp: iso(msAgo),
		type: 'event_msg',
		payload: { type: 'token_count', info: { total_token_usage: { input_tokens: inp, output_tokens: out } }, rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_at: 2000000000 }, secondary: null } },
	});
	fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), jsonl([tc(3 * DAY, 100, 10, 5), tc(1000, 150, 30, 40)]));
	await usage.codex.refresh(dir);
	const s = usage.codex.summary();
	assert.deepEqual(s.day, { in: 50, out: 20 });
	assert.deepEqual(s.week, { in: 150, out: 30 });
	const l = usage.codexLimits();
	assert.equal(l.primary.usedPercent, 40);
	assert.equal(l.primary.windowMinutes, 300);
	assert.equal(l.primary.resetsAt, new Date(2000000000 * 1000).toISOString());
});
