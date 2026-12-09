'use strict';
// CR-19: GET /api/board serves the last build for up to 2 s, but never one from before a change a request made.
// CR-20: the board view leaves out card fields that only the server reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const { repo, iso, claudeTranscript, startBoard } = require('./helpers');

const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';
const SID = '44444444-2222-4333-8444-555555555555';

test('board cache and view: fresh builds are reused; a POST shows at once; server-only fields stay on the server (CR-19, CR-20)', { skip }, async (t) => {
	const dir = repo({ 'a.txt': 'a\n' });
	const b = await startBoard({ FAKE_CLAUDE_AGENTS: JSON.stringify([{ sessionId: SID, cwd: dir, state: 'idle', status: 'idle', name: 'cached', startedAt: Date.now() - 60000 }]) });
	t.after(() => b.stop());
	claudeTranscript(b.claudeDir, SID, dir, [
		{ type: 'user', cwd: dir, timestamp: iso(5000), message: { content: 'edit' } },
		{ type: 'assistant', cwd: dir, timestamp: iso(4000), message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: `${dir}/a.txt` } }] } },
	]);
	await b.req('GET', '/api/board'); // the first build stores reviewSince, a change
	const first = (await b.req('GET', '/api/board')).body;
	const card = first.cards.find((c) => c.key === SID);
	assert.ok(card, 'the session is on the board');
	assert.ok(!('touchedPaths' in card) && !('messagingSocket' in card), 'server-only fields are not sent');
	assert.equal((await b.req('GET', '/api/board')).body.at, first.at, 'a poll within 2 s gets the same build');
	assert.equal((await b.req('POST', `/api/cards/${SID}/archive`)).status, 200);
	const after = (await b.req('GET', '/api/board')).body;
	assert.notEqual(after.at, first.at, 'a change made by a request is never served from the cache');
	assert.equal(after.cards.find((c) => c.key === SID).archived, true);
});
