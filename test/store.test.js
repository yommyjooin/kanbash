'use strict';
// CR-01, CR-02: board.json is never lost. A file that does not parse is set aside, never saved over; a read error
// other than "missing" refuses every write; saves go through a per-process temp file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, startBoard } = require('./helpers');

const DATA = tmp('kanbash-store-');
process.env.CLAUDE_BOARD_DIR = DATA;
const store = require('../lib/store');
const FILE = path.join(DATA, 'board.json');
const asides = () => fs.readdirSync(DATA).filter((f) => f.startsWith('board.json.corrupt-'));
const skip = process.platform === 'win32' && 'the stand-in CLIs are #! scripts';

test('a truncated board.json is set aside with its bytes, logged, and never saved over (CR-01)', (t) => {
	const truncated = '{"cards":[{"id":"a1","title":"keep me"}],"templ';
	fs.writeFileSync(FILE, truncated);
	const errors = [];
	t.mock.method(console, 'error', (m) => errors.push(m));
	const s = store.load();
	assert.deepEqual(s.cards, [], 'the board starts empty');
	assert.equal(asides().length, 1);
	assert.equal(fs.readFileSync(path.join(DATA, asides()[0]), 'utf8'), truncated, 'the bytes are kept');
	assert.equal(errors.length, 1);
	assert.match(errors[0], /board\.json could not be read .*kept as .*board\.json\.corrupt-\d+/);

	store.addCard({ title: 'new' });
	assert.equal(store.load().cards.length, 1, 'the board writes a new board.json');
	assert.equal(fs.readFileSync(path.join(DATA, asides()[0]), 'utf8'), truncated, 'the save did not touch the old bytes');
	assert.deepEqual(fs.readdirSync(DATA).filter((f) => f.endsWith('.tmp')), [], 'no temp file is left');
	for (const f of asides()) fs.rmSync(path.join(DATA, f));
});

test('JSON that is not an object is set aside too (CR-01)', (t) => {
	t.mock.method(console, 'error', () => {});
	fs.writeFileSync(FILE, 'null');
	assert.deepEqual(store.load().cards, []);
	assert.equal(asides().length, 1);
	for (const f of asides()) fs.rmSync(path.join(DATA, f));
});

test('a read error other than ENOENT refuses reads and writes and keeps the file (CR-01)', () => {
	fs.rmSync(FILE, { force: true });
	fs.mkdirSync(FILE); // EISDIR stands in for EACCES, EMFILE and the like
	try {
		assert.throws(() => store.load(), { code: 'store-unreadable' });
		assert.throws(() => store.addCard({ title: 'x' }), { code: 'store-unreadable' });
		assert.ok(fs.statSync(FILE).isDirectory(), 'nothing replaced it');
		assert.deepEqual(asides(), []);
	} finally {
		fs.rmSync(FILE, { recursive: true });
	}
});

test('save writes through a temp file named for this process (CR-02)', (t) => {
	const renames = [];
	const rename = fs.renameSync;
	t.mock.method(fs, 'renameSync', (a, b) => (renames.push([a, b]), rename(a, b)));
	store.setSettings({ editor: 'x' });
	assert.deepEqual(renames, [[`${FILE}.${process.pid}.tmp`, FILE]]);
	if (process.platform !== 'win32') assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);
});

test('board: a truncated board.json at start is kept aside while the board writes a new one (CR-01)', { skip }, async (t) => {
	const home = tmp('kanbash-home-');
	const data = path.join(home, '.claude-board');
	fs.mkdirSync(data, { recursive: true, mode: 0o700 });
	const truncated = '{"cards":[{"id":"a1","title":"keep me"}],"settings":{"edi';
	fs.writeFileSync(path.join(data, 'board.json'), truncated);
	const b = await startBoard({}, { home });
	t.after(() => b.stop());
	assert.equal((await b.req('PUT', '/api/settings', { body: { editor: 'vi' } })).status, 200);
	const kept = fs.readdirSync(data).filter((f) => f.startsWith('board.json.corrupt-'));
	assert.equal(kept.length, 1);
	assert.equal(fs.readFileSync(path.join(data, kept[0]), 'utf8'), truncated);
	assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'board.json'), 'utf8')).settings.editor, 'vi');
	assert.match(b.log(), /board\.json could not be read/);
});

test('prune: per-card entries of a card off the board for 30 days go; board keys and backlog cards stay (CR-14)', () => {
	const day = 86400000;
	const ago = (d) => new Date(Date.now() - d * day).toISOString();
	fs.writeFileSync(
		FILE,
		JSON.stringify({
			cards: [{ id: 'bc1', title: 'backlog' }],
			specs: { live1: { goal: 'a' }, gone1: { goal: 'b' }, gone2: { goal: 'c' } },
			labels: { gone1: ['x'] },
			checks: { gone1: { done: true }, 'card:bc1': { y: true } },
			archived: { gone1: ago(40), 'codex:live2': ago(40) },
			dismissed: { 'live1:result:aa': ago(40), 'codex:live2:approval:2026-01-01T00:00:00Z': ago(40), 'gone1:result:bb': ago(40), 'gone1:result:cc': ago(2) },
			autoSeen: { bc1: 'h1', bc9: 'h2' },
			goneSince: { gone1: ago(31) },
		}),
	);
	const alive = new Set(['live1', 'codex:live2', 'card:bc1']);
	assert.equal(store.prune(alive, true), 6);
	const s = store.load();
	assert.deepEqual(Object.keys(s.specs).sort(), ['gone2', 'live1'], 'gone2 only starts its clock');
	assert.ok(s.goneSince.gone2 && !s.goneSince.gone1);
	assert.deepEqual(s.labels, {});
	assert.deepEqual(Object.keys(s.checks), ['card:bc1']);
	assert.deepEqual(Object.keys(s.archived), ['codex:live2']);
	assert.deepEqual(Object.keys(s.dismissed).sort(), ['codex:live2:approval:2026-01-01T00:00:00Z', 'gone1:result:cc', 'live1:result:aa'], 'old items of board keys stay');
	assert.deepEqual(s.autoSeen, { bc1: 'h1' });
	assert.equal(store.prune(alive), null, 'once a day');
	assert.deepEqual([...store.prefixes('codex:a:result:h')], ['codex', 'codex:a', 'codex:a:result']);

	store.removeCard('bc1');
	const after = store.load();
	assert.deepEqual([after.cards, after.checks, after.autoSeen], [[], {}, {}], "removeCard takes the card's own entries");
});
