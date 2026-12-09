'use strict';
// Phase G / G2 / G3: the office view ships with the page, and its pure parts (floor plan, pathfinding, bubbles) work.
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
		if (c.column === 'needs' && W.presents(c)) assert.equal(tgt.zone, 'present', `${c.key}: a result presents in the meeting room (G3)`);
		else if (c.column === 'needs') {
			assert.ok(spots.has(`${tgt.x},${tgt.y}`), `${c.key} waits at the user desk`);
			assert.notDeepEqual(w.homes.get(c.key), tgt, 'and keeps its own desk to go back to');
		} else if (c.column === 'done') assert.equal(tgt.zone, 'lounge');
		else if (c.column === 'backlog') assert.ok(!w.targets.has(c.key), 'backlog cards are notes, not people');
		else assert.equal(tgt.zone, 'desk');
	}
	assert.equal(w.waiting, 1, 'only the question waits at the desk');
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

// ---------- G3: meeting room, cast, pets ----------
const result = (repo, extra = {}) => card('needs', repo, { needs: [{ kind: 'result', text: 'shipped' }], reviewRank: 1, ...extra });
const question = (repo) => card('needs', repo, { needs: [{ kind: 'question', text: 'which port?' }], reviewRank: 0 });

test('office world: the meeting room never overlaps pods, the lounge or the reception, and keeps them in place (G3)', () => {
	for (const n of [1, 4, 9]) {
		const repos = Array.from({ length: n }, (_, i) => `repo${i}`);
		const base = repos.flatMap((r) => [card('working', r), card('idle', r)]);
		const rs = repos.flatMap((r) => [result(r), result(r)]);
		// The same sessions, before they report: the floor plan must not change when the room fills.
		const empty = W.buildWorld([...base, ...rs.map((c) => ({ ...c, column: 'idle', needs: [] }))]);
		const full = W.buildWorld([...base, ...rs]);
		const room = full.zones.find((z) => z.kind === 'meeting');
		assert.ok(room, `${n} repositories: a meeting room`);
		for (const z of full.zones.filter((q) => q !== room)) assert.ok(!W.overlaps(room, z), `${n} repositories: the room does not overlap the ${z.kind}`);
		// A full room moves nothing: the same floor plan as with no result.
		assert.deepEqual(
			full.pods.map((p) => [p.x, p.y]),
			empty.pods.map((p) => [p.x, p.y]),
		);
		assert.deepEqual([full.lounge.x, full.lounge.y, full.cols, full.rows], [empty.lounge.x, empty.lounge.y, empty.cols, empty.rows]);
		assert.ok(W.isSolid(full, full.meeting.screen.x, full.meeting.screen.y), 'the screen is on a wall');
		for (const s of [full.meeting.spot, ...full.meeting.seats]) assert.ok(!W.isSolid(full, s.x, s.y), 'the presenter spot and the seats are open');
		assert.equal(full.meeting.seats.length, W.MEET_SEATS);
	}
});

test('office world: results present oldest first, six sit, the rest are "+N"; questions still visit (G3)', () => {
	const rs = Array.from({ length: 9 }, () => result('alpha'));
	const q = question('alpha');
	const w = W.buildWorld([card('working', 'alpha'), ...[...rs].reverse(), q]);
	const m = w.meeting;
	assert.equal(m.count, 9);
	assert.equal(m.presenter, rs[0].key, 'the oldest result is at the screen');
	assert.deepEqual(m.queue, rs.slice(0, 1 + W.MEET_SEATS).map((c) => c.key), 'the next six sit in order');
	assert.equal(m.more, 2, 'more than the seats: "+2"');
	assert.deepEqual(w.targets.get(rs[0].key), m.spot);
	rs.slice(1, 7).forEach((c, i) => assert.deepEqual(w.targets.get(c.key), m.seats[i]));
	const inRoom = new Set([m.spot, ...m.seats].map((s) => `${s.x},${s.y}`));
	for (const c of rs.slice(7)) {
		const tgt = w.targets.get(c.key);
		assert.ok(!tgt || !inRoom.has(`${tgt.x},${tgt.y}`), 'the rest stay at home (or, with no desk, are counted on the pod)');
	}
	assert.equal(w.waiting, 1);
	assert.ok(w.visitorSpots.some((s) => s.x === w.targets.get(q.key).x && s.y === w.targets.get(q.key).y), 'a question still visits the user desk');
	// A card with a question and a result is a question; an Ask review card presents like any result.
	assert.equal(W.presents(card('needs', 'a', { needs: [{ kind: 'result', text: 'r' }, { kind: 'question', text: 'q' }] })), false);
	assert.equal(W.presents(card('needs', 'a', { needs: [{ kind: 'approval', text: 'Bash' }] })), false);
	const ask = result('alpha', { askedFrom: 'claude:x' });
	assert.equal(W.buildWorld([ask]).meeting.presenter, ask.key);
	// Reviewed: the presenter leaves for its desk and the next one steps up.
	const three = [result('beta'), result('beta'), result('beta')];
	const before = W.buildWorld(three);
	assert.equal(before.meeting.presenter, three[0].key);
	const after = W.buildWorld([{ ...three[0], column: 'idle', needs: [] }, three[1], three[2]]);
	assert.equal(after.meeting.presenter, three[1].key);
	assert.deepEqual(after.targets.get(three[2].key), after.meeting.seats[0]);
	assert.equal(after.targets.get(three[0].key).zone, 'desk');
	// No result: an empty room.
	assert.equal(W.buildWorld(sample().filter((c) => !W.presents(c))).meeting.presenter, null);
});

test('office world: a walkable way from the user desk to the room, its seats and its screen (G3)', () => {
	const w = W.buildWorld([...sample(), result('beta'), result('gamma')]);
	for (const to of [w.meeting.spot, ...w.meeting.seats, W.nearestOpen(w, 4, 11)]) {
		const path = W.findPath(w, w.start, to);
		assert.ok(path && path.length, `a way to ${to.x},${to.y}`);
		for (const s of path.slice(0, -1)) assert.ok(!W.isSolid(w, s.x, s.y));
	}
	for (const k of w.meeting.queue) assert.ok(W.findPath(w, w.homes.get(k), w.targets.get(k)), 'a presenter walks from its desk to the room');
	assert.ok(w.objects.some((o) => o.kind === 'screen'), 'the screen answers E');
	assert.ok(!W.isSolid(w, w.petSpot.x, w.petSpot.y), 'my pet sits on an open tile beside my chair');
});

test('office cast and agent pets: fixed per key and roughly balanced over 200 keys (G3)', () => {
	const keys = Array.from({ length: 200 }, (_, i) => `codex:${i.toString(16)}-${i * 7919}`);
	for (const k of keys) {
		assert.equal(W.castOf(k), W.castOf(k));
		assert.equal(W.petOf(k), W.petOf(k));
	}
	const dinos = keys.filter((k) => W.castOf(k) === 'dino').length;
	assert.ok(dinos > 70 && dinos < 130, `about half are dinosaurs (${dinos}/200)`);
	const pets = keys.map(W.petOf).filter(Boolean);
	assert.ok(pets.length > 45 && pets.length < 90, `about one in three has a pet (${pets.length}/200)`);
	for (const kind of W.PETS) assert.ok(pets.filter((p) => p === kind).length >= 8, `some ${kind}s`);
	assert.ok(pets.every((p) => W.PETS.includes(p)), 'no dinosaur pet');
	// Pets sit beside their owner's desk on an open tile; owners without a desk (lounge) have none.
	const cards = Array.from({ length: 30 }, (_, i) => card(i % 5 === 4 ? 'done' : 'working', `r${i % 3}`));
	const w = W.buildWorld(cards);
	for (const p of w.pets) {
		assert.equal(w.homes.get(p.owner).zone, 'desk');
		assert.ok(!W.isSolid(w, p.x, p.y), 'a pet sits on an open tile');
		assert.equal(Math.abs(p.x - w.homes.get(p.owner).x), 1, 'beside its owner');
		assert.equal(p.kind, W.petOf(p.owner));
	}
	assert.equal(w.pets.length, [...w.homes].filter(([k, h]) => h.zone === 'desk' && W.petOf(k)).length);
});
