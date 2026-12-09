'use strict';
// Phase G / G2: the office view ships with the page, and its pure parts (floor plan, pathfinding, bubbles) work.
// The drawing itself is checked in a browser (plan, Phase G2).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard } = require('./helpers');
const W = require('../public/office-world.js');

test('office view: the page loads office-world.js and office.js and has the Board / Office switch (Phase G)', async (t) => {
	const b = await startBoard({ CLAUDE_BOARD_TMUX: '' });
	t.after(() => b.stop());
	const page = await b.req('GET', '/');
	assert.equal(page.status, 200);
	assert.match(page.body, /<section class="office" id="office" tabindex="0" hidden/);
	assert.match(page.body, /data-view="office"/);
	const at = (s) => page.body.indexOf(`<script src="${s}">`);
	assert.ok(at('/app.js') > 0 && at('/app.js') < at('/office-world.js') && at('/office-world.js') < at('/office.js'), 'app.js, then office-world.js, then office.js (it uses both)');
	for (const [file, mark] of [
		['/office.js', /const Office = /],
		['/office-world.js', /const OfficeWorld = /],
	]) {
		const js = await b.req('GET', file);
		assert.equal(js.status, 200);
		assert.match(js.headers['content-type'], /javascript/);
		assert.match(js.body, mark);
		assert.doesNotMatch(js.body, /https?:\/\/(?!www\.w3\.org)/, `no network: no outside URLs in ${file}`);
		assert.doesNotMatch(js.body, /\.(png|jpe?g|gif|webp|svg)['"]/i, `no image files in ${file}`);
	}
});

// Cards shaped like /api/board's, only the fields the office reads.
let seq = 0;
const card = (column, repoName, extra = {}) => {
	seq++;
	return { key: `k${seq}`, column, repoName, cwd: `/r/${repoName}`, title: `card ${seq}`, needs: [], startedAt: new Date(1e12 + seq * 1000).toISOString(), updatedAt: new Date(1e12 + seq * 2000).toISOString(), ...extra };
};
const sample = () => [
	card('working', 'alpha'),
	card('idle', 'alpha'),
	card('needs', 'alpha', { needs: [{ kind: 'question', text: 'which port?' }] }),
	card('working', 'beta'),
	card('needs', 'beta', { needs: [{ kind: 'result', text: 'done' }] }),
	card('backlog', 'beta'),
	card('idle', 'gamma'),
	card('done', 'gamma'),
	card('done', 'alpha'),
	card('working', '', { cwd: '' }),
];

test('office world: one pod per repository with a desk per session; backlog on the whiteboard (G2)', () => {
	const cards = sample();
	const w = W.buildWorld(cards, { otherName: 'Other' });
	assert.deepEqual(
		w.pods.map((p) => p.name),
		['alpha', 'beta', 'gamma', 'Other'],
		'name order, "Other" last',
	);
	const desks = (name) => w.pods.find((p) => p.name === name).desks.map((d) => d.key);
	for (const name of ['alpha', 'beta', 'gamma']) {
		const people = cards.filter((c) => ['working', 'needs', 'idle'].includes(c.column) && c.repoName === name);
		assert.deepEqual(desks(name).sort(), people.map((c) => c.key).sort(), `${name}: a desk per session`);
	}
	assert.equal(desks('Other').length, 1);
	assert.deepEqual(
		w.pods.find((p) => p.name === 'beta').backlog.map((c) => c.column),
		['backlog'],
	);
	// Desks are obstacles; seats are not.
	for (const p of w.pods)
		for (const d of p.desks) {
			assert.ok(W.isSolid(w, d.desk.x, d.desk.y), 'a desk blocks');
			assert.ok(!W.isSolid(w, d.seat.x, d.seat.y), 'its chair does not');
		}
	// More than 8 sessions: 8 desks and "+N".
	const many = Array.from({ length: 11 }, () => card('working', 'big'));
	const big = W.buildWorld(many).pods[0];
	assert.equal(big.desks.length, W.DESKS_MAX);
	assert.equal(big.more, 3);
	const notes = Array.from({ length: 9 }, () => card('backlog', 'big'));
	const nb = W.buildWorld(notes).pods[0];
	assert.equal(nb.backlog.length, W.NOTES_MAX);
	assert.equal(nb.backlogMore, 3);
});

test('office world: the user desk, In Review at the visitor queue, Done in the lounge (G2)', () => {
	const cards = sample();
	const w = W.buildWorld(cards);
	assert.ok(w.userDesk && W.isSolid(w, w.userDesk.x, w.userDesk.y), 'the user desk exists and blocks');
	assert.ok(!W.isSolid(w, w.start.x, w.start.y), 'the player starts on an open tile');
	assert.ok(w.objects.some((o) => o.kind === 'desk') && w.objects.some((o) => o.kind === 'kiosk'));
	assert.equal(w.objects.filter((o) => o.kind === 'board').length, w.pods.length, 'one whiteboard per pod');
	const spots = new Set(w.visitorSpots.map((s) => `${s.x},${s.y}`));
	for (const c of cards) {
		const tgt = w.targets.get(c.key);
		if (c.column === 'needs') {
			assert.ok(spots.has(`${tgt.x},${tgt.y}`), `${c.key} waits at the user desk`);
			assert.notDeepEqual(w.homes.get(c.key), tgt, 'and keeps its own desk to go back to');
		} else if (c.column === 'done') assert.equal(tgt.zone, 'lounge');
		else if (c.column === 'backlog') assert.ok(!w.targets.has(c.key), 'backlog cards are notes, not people');
		else assert.equal(tgt.zone, 'desk');
	}
	assert.equal(w.waiting, 2);
	// Questions come before result checks in the queue (the board's reviewRank).
	const q = W.buildWorld([card('needs', 'a', { reviewRank: 1 }), card('needs', 'a', { reviewRank: 0 })]);
	const order = [...q.targets.entries()].sort((x, y) => q.visitorSpots.indexOf(x[1]) - q.visitorSpots.indexOf(y[1])).map(([k]) => k);
	assert.equal(order[0], `k${seq}`);
	// The lounge holds 16, newest first; the rest are counted.
	const done = W.buildWorld(Array.from({ length: 20 }, () => card('done', 'z')));
	assert.equal([...done.targets.values()].filter((t) => t.zone === 'lounge').length, W.LOUNGE_MAX);
	assert.equal(done.lounge.more, 4);
	// An empty board is still a floor with the user's desk.
	const empty = W.buildWorld([]);
	assert.ok(empty.empty && empty.userDesk && !W.isSolid(empty, empty.start.x, empty.start.y));
});

test('office world: paths avoid obstacles and reach every seat, spot and object (G2)', () => {
	const w = W.buildWorld(sample());
	const check = (from, to) => {
		const path = W.findPath(w, from, to);
		assert.ok(path, `a way from ${from.x},${from.y} to ${to.x},${to.y}`);
		let p = from;
		for (const s of path) {
			assert.equal(Math.abs(s.x - p.x) + Math.abs(s.y - p.y), 1, 'one step at a time');
			const goal = s.x === to.x && s.y === to.y;
			assert.ok(goal || !W.isSolid(w, s.x, s.y), `step ${s.x},${s.y} is not inside furniture`);
			p = s;
		}
		assert.deepEqual({ x: p.x, y: p.y }, { x: to.x, y: to.y });
	};
	for (const t of w.targets.values()) check(w.start, t);
	for (const s of [...w.visitorSpots, ...w.loungeSeats, ...w.coffeeSpots]) check(w.start, s);
	for (const o of w.objects) check(w.start, W.nearestOpen(w, o.x, o.y + 1));
	// From a sofa seat (a solid tile) back out to the coffee corner.
	check(w.loungeSeats[0], w.coffeeSpots[0]);
	assert.deepEqual(W.findPath(w, w.start, w.start), []);
	// A walled-in tile has no way in.
	const box = { ...w, solid: new Uint8Array(w.solid) };
	const g = { x: 3, y: 10 };
	for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) box.solid[(g.y + dy) * w.cols + g.x + dx] = 1;
	assert.equal(W.findPath(box, w.start, g), null);
	// Clicking a wall walks to the nearest open tile.
	const near = W.nearestOpen(w, 0, 0);
	assert.ok(near && !W.isSolid(w, near.x, near.y));
});

test('office bubbles: never overlap, at most 6, nearest to the player first (G2)', () => {
	const many = Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, ax: 100 + (i % 3) * 20, ay: 200, w: 120, h: 20, d: 10 - i }));
	const out = W.placeBubbles(many, { max: 6, gap: 4 });
	assert.equal(out.length, 6);
	assert.deepEqual(
		out.map((b) => b.id),
		['b9', 'b8', 'b7', 'b6', 'b5', 'b4'],
	);
	for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) assert.ok(!W.overlaps(out[i], out[j]), `${out[i].id} and ${out[j].id} do not overlap`);
	for (const b of out) assert.ok(b.y + b.h <= b.ay, 'a bubble never moves below its head');
	// Bubbles far apart stay where they are.
	const apart = W.placeBubbles([{ id: 'a', ax: 0, ay: 100, w: 50, h: 20, d: 1 }, { id: 'b', ax: 300, ay: 100, w: 50, h: 20, d: 2 }]);
	assert.deepEqual(
		apart.map((b) => b.y),
		[80, 80],
	);
});

test('office world: looks and clipping are stable (G2)', () => {
	assert.equal(W.hash('codex:abc'), W.hash('codex:abc'));
	assert.notEqual(W.hash('a'), W.hash('b'));
	assert.equal(W.clip('x'.repeat(50), 40).length, 40);
	assert.ok(W.clip('x'.repeat(50), 40).endsWith('…'));
	assert.equal(W.clip(' a \n b ', 40), 'a b');
});

test('office world: backlog cards with only a folder join their repository pod (G2)', () => {
	const w = W.buildWorld([card('working', 'web', { cwd: '/r/web' }), card('backlog', undefined, { cwd: '/r/web' })], { repoKey: (c) => c.repoName || c.cwd });
	assert.equal(w.pods.length, 1);
	assert.equal(w.pods[0].key, 'web', 'the filter value comes from the session card');
	assert.equal(w.pods[0].backlog.length, 1);
});

test('office bubbles: name tags are fixed; bubbles move above them (G2)', () => {
	const tag = { x: 40, y: 170, w: 120, h: 16 };
	const [b] = W.placeBubbles([{ id: 'a', ax: 100, ay: 190, w: 80, h: 20, d: 1 }], { fixed: [tag] });
	assert.ok(!W.overlaps(b, tag), 'the bubble clears the tag');
});
