'use strict';
// Phase G / G2 / G3: the office view ships with the page, and its pure parts (floor plan, pathfinding, bubbles) work.
// The drawing itself is checked in a browser (plan, Phase G2).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard } = require('./helpers');
const fs = require('fs');
const path = require('path');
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

// ---------- G3-7: giving a pet to another session ----------
test('office gifts: who can receive a pet and where a given pet sits (G3-7)', () => {
	const cards = Array.from({ length: 24 }, (_, i) => card(i % 6 === 5 ? 'done' : 'working', `g${i % 3}`));
	const w = W.buildWorld([...cards, card('backlog', 'g0')]);
	const desk = [...w.homes].filter(([, h]) => h.zone === 'desk').map(([k]) => k);
	const free = desk.filter((k) => !W.petOf(k));
	const owners = desk.filter((k) => W.petOf(k));
	assert.ok(free.length >= 2 && owners.length >= 1, 'the sample has sessions with and without a pet');
	for (const k of free) {
		assert.equal(W.canReceive(w, k), true, 'a session at a desk with no pet can receive one');
		const at = W.giftSpot(w, k);
		assert.ok(!W.isSolid(w, at.x, at.y), 'a given pet sits on an open tile');
		assert.equal(Math.abs(at.x - w.homes.get(k).x), 1, 'beside the receiver');
		assert.equal(at.y, w.homes.get(k).y);
	}
	// Own pets sit on the same spot a given pet would.
	for (const p of w.pets) assert.deepEqual(W.giftSpot(w, p.owner), { x: p.x, y: p.y, face: p.face });
	for (const k of owners) assert.equal(W.canReceive(w, k), false, 'one pet per session: its own pet counts');
	assert.equal(W.canReceive(w, free[0], [free[0]]), false, 'one pet per session: a given pet counts');
	assert.equal(W.canReceive(w, free[1], [free[0]]), true);
	for (const c of cards.filter((x) => x.column === 'done')) assert.equal(W.canReceive(w, c.key), false, 'a session in the lounge has left');
	assert.equal(W.canReceive(w, 'nobody'), false);
	assert.equal(W.giftSpot(w, 'nobody'), null);
});

test('office gifts: the nearest session that can receive, by its desk or its character (G3-7)', () => {
	const cards = Array.from({ length: 24 }, (_, i) => card(i % 2 ? 'needs' : 'working', `n${i % 2}`, { needs: i % 2 ? [{ kind: 'question', text: 'q' }] : [] }));
	const w = W.buildWorld(cards);
	const desk = [...w.petSpots.keys()];
	const free = desk.filter((k) => !W.petOf(k));
	const owner = desk.find((k) => W.petOf(k));
	const k = free[0];
	const seat = w.homes.get(k);
	const pos = { x: seat.x + 0.5, y: seat.y + 0.5 };
	assert.equal(W.receiverNear(w, pos, new Map()), k, 'at the desk');
	assert.notEqual(W.receiverNear(w, pos, new Map(), { taken: [k] }), k, 'a session with a given pet is not offered');
	assert.notEqual(W.receiverNear(w, pos, new Map(), { except: k }), k, 'the borrowed pet\'s owner gets it back, not as a gift');
	if (owner) {
		const o = w.homes.get(owner);
		const r = W.receiverNear(w, { x: o.x + 0.5, y: o.y + 0.5 }, new Map());
		assert.notEqual(r, owner, 'a session with its own pet is not offered');
	}
	// Away from its desk (at the user's desk with a question), the character itself counts.
	const far = { x: 1.5, y: 1.5 };
	assert.equal(W.receiverNear(w, far, new Map()), null, 'nobody near');
	assert.equal(W.receiverNear(w, far, new Map([[k, { x: 2.2, y: 1.5 }]])), k, 'next to the character');
	assert.equal(W.receiverNear(w, far, new Map([[owner || 'none', { x: 2.2, y: 1.5 }]])), null);
});

test('office gifts: when a receiver leaves, a borrowed pet goes home and my pet comes back; old stored values work (G3-7)', () => {
	const gone = (set) => (key) => set.has(key);
	const borrow = { owner: 'a', kind: 'cat', at: null, to: 'b' };
	// Nobody left: nothing changes, and the same objects come back.
	const same = W.settleGifts({ borrow, given: 'c' }, gone(new Set()));
	assert.equal(same.borrow, borrow);
	assert.equal(same.given, 'c');
	assert.deepEqual(same.back, []);
	// The receiver of the borrowed pet left: the pet goes home to its owner, the borrow ends.
	assert.deepEqual(W.settleGifts({ borrow, given: 'c' }, gone(new Set(['b']))), { borrow: null, given: 'c', back: ['borrowed'] });
	// The receiver of my pet left: it comes back to me.
	assert.deepEqual(W.settleGifts({ borrow, given: 'c' }, gone(new Set(['c']))), { borrow, given: null, back: ['mine'] });
	// The owner left: the borrow ends as before (G3-4), with nothing to announce.
	assert.deepEqual(W.settleGifts({ borrow, given: null }, gone(new Set(['a', 'b']))), { borrow: null, given: null, back: [] });
	// Old stored values: a borrow with no receiver, following or put down; no given pet at all.
	const old = { owner: 'a', kind: 'dog', at: { x: 3, y: 4 } };
	assert.equal(W.settleGifts({ borrow: old }, gone(new Set(['b']))).borrow, old);
	assert.deepEqual(W.settleGifts({}, gone(new Set())), { borrow: null, given: null, back: [] });
	assert.deepEqual(W.settleGifts(undefined, gone(new Set())), { borrow: null, given: null, back: [] });
});

test('office: the first view fits the floor; bubbles slide sideways before they stack; whiteboard text is 11 px (UX21)', () => {
	const z = [0.75, 1, 1.25];
	assert.equal(W.fitZoom(40, 20, 1440, 900, z), 1, '1280 x 640 fits at 100%');
	assert.equal(W.fitZoom(58, 26, 1440, 803, z), 0, 'too wide at 100%: 75%');
	assert.equal(W.fitZoom(30, 15, 1440, 900, z), 2);
	assert.equal(W.fitZoom(90, 30, 1024, 700, z), 0, 'never below the smallest step');
	const [a, b] = W.placeBubbles([
		{ id: 'a', ax: 100, ay: 200, w: 120, h: 20, d: 1 },
		{ id: 'b', ax: 200, ay: 200, w: 120, h: 20, d: 2 },
	]);
	assert.equal(b.y, a.y, 'side by side, not stacked');
	assert.ok(!W.overlaps(a, b));
	assert.ok(b.ax >= b.x + 8 && b.ax <= b.x + b.w - 8, 'the tail stays under the bubble');
	const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'office.js'), 'utf8');
	const wb = src.slice(src.indexOf('function drawWhiteboard('), src.indexOf('const name = p.more'));
	for (const m of wb.matchAll(/size: (\d+)/g)) assert.ok(+m[1] >= 11, `whiteboard text ${m[1]} px`);
});
