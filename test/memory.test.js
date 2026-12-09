'use strict';
// CR-17: parse caches and per-session lists stay bounded. collect.js keeps parse state only for transcripts on the
// board, keeps parsed subagent tails (never raw text), and caps a session's messages and links.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, iso, claudeTranscript } = require('./helpers');

const HOME = tmp('kanbash-memory-');
const CLAUDE = path.join(HOME, '.claude');
const AGENTS = path.join(HOME, 'agents.json');
Object.assign(process.env, {
	HOME,
	CLAUDE_CONFIG_DIR: CLAUDE,
	CLAUDE_BOARD_DIR: path.join(HOME, '.claude-board'),
	CLAUDE_BOARD_CLAUDE: path.join(__dirname, 'fixtures', 'fake-claude.js'),
	FAKE_CLAUDE_AGENTS_FILE: AGENTS,
});
const collect = require('../lib/collect');
const skip = process.platform === 'win32' && 'the stand-in CLI is a #! script';

test('collect: bounded messages and links, parse state only for listed transcripts, parsed tails only (CR-17)', { skip }, async () => {
	const S1 = '11111111-aaaa-4aaa-8aaa-111111111111';
	const S2 = '22222222-bbbb-4bbb-8bbb-222222222222';
	const cwd = tmp();
	const recs = [{ type: 'user', message: { content: 'start' }, timestamp: iso(9000), cwd }];
	for (let i = 0; i < 250; i++) recs.push({ type: 'user', message: { content: `<cross-session-message from="peer" from-name="peer">hi ${i}</cross-session-message>` }, timestamp: iso(8000) });
	for (let i = 0; i < 80; i++) recs.push({ type: 'assistant', message: { content: [{ type: 'text', text: `see https://github.com/o/r/pull/${i}` }] }, timestamp: iso(7000) });
	const f1 = claudeTranscript(CLAUDE, S1, cwd, recs);
	claudeTranscript(CLAUDE, S2, cwd, [{ type: 'user', message: { content: 'other' }, timestamp: iso(5000), cwd }]);
	// One subagent with a long transcript: the cache keeps its parsed tail, not the 48 KB of text.
	const sub = path.join(f1.slice(0, -6), 'subagents');
	fs.mkdirSync(sub, { recursive: true });
	fs.writeFileSync(path.join(sub, 'agent-a0000000000000001.meta.json'), JSON.stringify({ toolUseId: 'toolu_1', description: 'd' }));
	const subRecs = Array.from({ length: 400 }, (_, i) => JSON.stringify({ type: 'assistant', cwd, gitBranch: 'main', message: { content: [{ type: 'text', text: `step ${i} `.repeat(30) }] } }));
	fs.writeFileSync(path.join(sub, 'agent-a0000000000000001.jsonl'), subRecs.join('\n') + '\n');

	fs.writeFileSync(AGENTS, JSON.stringify([{ sessionId: S1, cwd, name: 'one' }, { sessionId: S2, cwd, name: 'two' }]));
	const b1 = await collect.collectBoard();
	const c1 = b1.cards.find((c) => c.key === S1);
	assert.deepEqual(c1.messages, { subagent: 0, session: 250 }, 'counts include trimmed messages');
	assert.equal(c1.links.length, 5);
	const st = collect._state.parsed.get(f1);
	assert.equal(st.messages.length, collect._state.MAX_MESSAGES);
	assert.equal(st.links.size, collect._state.MAX_LINKS);
	assert.equal(st.messages.at(-1).text, 'hi 249', 'the newest stay');

	const detail = collect.sessionDetail(c1);
	assert.equal(detail.subagentList.length, 1);
	assert.match(detail.subagentList[0].lastText, /step 399/);
	const tail = [...collect._state.tails.values()][0];
	assert.ok(tail.out && !('text' in tail), 'only the parsed tail is cached');
	assert.ok(tail.out.lastText.length <= 1500);

	fs.writeFileSync(AGENTS, JSON.stringify([{ sessionId: S2, cwd, name: 'two' }]));
	await collect.collectBoard();
	assert.ok(!collect._state.parsed.has(f1), 'parse state of a transcript no card shows is dropped');
	assert.equal(collect._state.parsed.size, 1);
});

test('collect: a missing transcript rescans the project folders only after one changed, once a build (CR-22)', { skip }, async (t) => {
	const S3 = '33333333-cccc-4ccc-8ccc-333333333333';
	const cwd = tmp();
	fs.writeFileSync(AGENTS, JSON.stringify([{ sessionId: S3, cwd, name: 'three' }]));
	const projects = path.join(CLAUDE, 'projects');
	let scans = 0;
	const real = fs.readdirSync;
	t.mock.method(fs, 'readdirSync', (d, ...rest) => (path.dirname(String(d)) === projects && scans++, real(d, ...rest)));
	await collect.collectBoard();
	const first = scans; // the folders did not change since the test above indexed them
	await collect.collectBoard();
	await collect.collectBoard();
	assert.equal(scans, first, 'nothing changed: no rescan');
	const file = claudeTranscript(CLAUDE, S3, cwd, [{ type: 'user', message: { content: 'late start' }, timestamp: iso(1000), cwd }]);
	const b = await collect.collectBoard();
	assert.ok(scans > first, 'a new transcript file: one rescan');
	assert.equal(b.cards.find((c) => c.key === S3).transcript, file);
});
