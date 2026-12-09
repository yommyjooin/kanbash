// Office world (plan multi-agent Phase G2, G3): the floor plan, the pathfinding and the bubble placement of the walkable
// office. Pure functions, no DOM: public/office.js draws and drives them, and test/office.test.js runs them in node.
// Coordinates are tiles: (x, y) is a tile's top-left corner; x + 0.5, y + 0.5 is its centre.
'use strict';

const OfficeWorld = (() => {
	const TILE = 32;
	const POD_W = 8; // carpet margin, chair, two desks of two tiles, chair, carpet margin
	const POD_GAP = 2; // aisle between pods
	const DESKS_MAX = 8;
	const NOTES_MAX = 6;
	const LOUNGE_MAX = 16;
	const VISIT_MAX = 10;
	const MEET_SEATS = 6;
	const LEFT_W = 7; // coffee corner column
	const LOUNGE_W = 10;
	const CENTRE_MIN = 22; // room for the reception, the kiosk and the visitor queue

	/** FNV-1a: a stable small number per card key (hair, skin, carpet tint). */
	function hash(s) {
		let h = 2166136261;
		for (const ch of String(s)) {
			h ^= ch.codePointAt(0);
			h = Math.imul(h, 16777619);
		}
		return h >>> 0;
	}
	const clip = (s, n) => {
		const str = String(s || '').replace(/\s+/g, ' ').trim();
		return str.length > n ? str.slice(0, n - 1) + '…' : str;
	};
	const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
	const byStart = (a, b) => String(a.startedAt || a.updatedAt || '').localeCompare(String(b.startedAt || b.updatedAt || '')) || String(a.key).localeCompare(String(b.key));
	const newest = (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || String(a.key).localeCompare(String(b.key));
	const PEOPLE = new Set(['working', 'needs', 'idle']);
	const PETS = ['cat', 'dog', 'parrot'];
	/** A person or a dinosaur, fixed per card key (G3): about half each. A salt keeps it apart from the looks. */
	const castOf = (key) => (hash('cast:' + key) % 2 ? 'dino' : 'person');
	/** About one session in three keeps a pet at its desk (G3): a cat, a dog or a parrot, fixed per card key. */
	function petOf(key) {
		const h = hash('pet:' + key);
		return h % 3 === 0 ? PETS[Math.floor(h / 3) % 3] : null;
	}
	/** An In Review card whose every item is a result presents in the meeting room; a question visits the user's desk. */
	const presents = (c) => c.column === 'needs' && !!(c.needs && c.needs.length) && c.needs.every((n) => n.kind === 'result');
	const oldest = (a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')) || String(a.key).localeCompare(String(b.key));

	/**
	 * The floor plan for a list of board cards. `opts.repoKey(card)` names the repository the way the board's
	 * repository filter does; `opts.otherName` labels the pod of cards with no repository.
	 */
	function buildWorld(cards, opts = {}) {
		const repoKey = opts.repoKey || ((c) => c.repoName || baseName(c.cwd));
		const other = opts.otherName || 'Other';
		const groups = new Map();
		for (const c of cards) {
			if (!PEOPLE.has(c.column) && c.column !== 'backlog') continue;
			// Backlog cards carry no repoName, only the folder: the pod is found by the folder's name.
			const name = c.repoName || baseName(c.cwd) || baseName(repoKey(c)) || '';
			if (!groups.has(name)) groups.set(name, { key: '', name: name || other, people: [], backlog: [] });
			const g = groups.get(name);
			// The board's repository filter value; a session's wins over a backlog card's folder path.
			if (!g.key || (c.column !== 'backlog' && !g.fromPeople)) {
				g.key = repoKey(c) || '';
				g.fromPeople = c.column !== 'backlog';
			}
			g[c.column === 'backlog' ? 'backlog' : 'people'].push(c);
		}
		// Name order, "Other" last: pods keep their place when sessions start and stop.
		const podList = [...groups.entries()].sort(([a, x], [b, y]) => (a === '') - (b === '') || x.name.localeCompare(y.name)).map(([, g]) => g);
		const P = podList.length;
		const perRow = P <= 3 ? Math.max(1, P) : P <= 4 ? 2 : P <= 6 ? 3 : 4;
		const podRows = P ? Math.ceil(P / perRow) : 0;
		// One desk-row count for every pod: a pod that gains a session does not move the others.
		const deskRows = Math.min(4, Math.max(1, ...podList.map((g) => Math.ceil(Math.min(DESKS_MAX, g.people.length) / 2))));
		const PH = 3 + 2 * deskRows;
		const podsW = perRow * POD_W + (perRow - 1) * POD_GAP;
		const CW = Math.max(podsW, CENTRE_MIN);
		const X0 = 1 + LEFT_W + 2;
		const LX = X0 + CW + 2;
		const cols = LX + LOUNGE_W + 1;
		const podsTop = 3;
		const podsBottom = P ? podsTop + podRows * (PH + 1) - 1 : podsTop + 4;
		const loungeBottom = 14;
		const RY = Math.max(podsBottom, loungeBottom) + 2;
		const rows = RY + 7;

		const solid = new Uint8Array(cols * rows);
		const items = [];
		const block = (x, y, w, h) => {
			for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (i >= 0 && j >= 0 && i < cols && j < rows) solid[j * cols + i] = 1;
		};
		const put = (kind, x, y, w = 1, h = 1, extra = {}, isSolid = true) => {
			const it = { kind, x, y, w, h, ...extra };
			items.push(it);
			if (isSolid) block(x, y, w, h);
			return it;
		};

		// Walls: the top wall has windows; the bottom wall has the entrance.
		put('wall', 0, 0, cols, 2, { top: true });
		put('wall', 0, 2, 1, rows - 2);
		put('wall', cols - 1, 2, 1, rows - 2);
		put('wall', 1, rows - 1, cols - 2, 1, { bottom: true });

		const zones = [];
		// Coffee corner (top left).
		zones.push({ kind: 'coffee', x: 1, y: 2, w: LEFT_W, h: 6 });
		put('counter', 1, 2, 5, 1, { machine: 2 });
		put('fridge', 6, 2);
		put('plant', 7, 2);
		put('table', 4, 5, 1, 1, { round: true });
		put('plant', 1, 7);
		const coffeeSpots = [2, 3, 4].map((x) => ({ x, y: 3, face: 'n' }));

		// Meeting room (left, under the coffee corner): a fixed size, so a full room moves no pod and no lounge.
		// The screen wall on top, the presenter's spot beside the screen, a table with 3 + 3 seats, a glass side wall.
		const meeting = { kind: 'meeting', x: 1, y: 9, w: LEFT_W, h: 7 };
		zones.push(meeting);
		const screen = put('screen', 1, 9, LEFT_W, 2);
		put('glass', LEFT_W, 11, 1, 3);
		put('meettable', 3, 12, 3, 3);
		const presenterSpot = { x: 6, y: 11, face: 's', zone: 'present' };
		const meetSeats = [];
		for (const y of [12, 13, 14])
			for (const [x, face] of [[2, 'e'], [6, 'w']]) {
				meetSeats.push({ x, y, face, zone: 'meet', chair: true });
				put('chair', x, y, 1, 1, { face }, false);
			}

		// Lounge (top right): two sofa groups of 4 + 4 seats, a bookshelf, a lamp, plants.
		const lounge = { kind: 'lounge', x: LX, y: 2, w: LOUNGE_W, h: 12 };
		zones.push(lounge);
		put('shelf', LX + 1, 2, 4, 1);
		put('plant', LX + 8, 2);
		put('lamp', LX + 1, 5);
		put('lamp', LX + 8, 8);
		put('plant', LX + 8, 13);
		const loungeSeats = [];
		for (const top of [4, 9]) {
			put('sofa', LX + 3, top, 4, 1, { face: 's' });
			put('table', LX + 3, top + 1, 4, 1, { low: true });
			put('sofa', LX + 3, top + 2, 4, 1, { face: 'n' });
			for (let i = 0; i < 4; i++) loungeSeats.push({ x: LX + 3 + i, y: top, face: 's' });
			for (let i = 0; i < 4; i++) loungeSeats.push({ x: LX + 3 + i, y: top + 2, face: 'n' });
		}

		// Pods: one per repository.
		const homes = new Map(); // card key -> { x, y, face, zone }
		const targets = new Map(); // card key -> where it should be now
		const cardsByKey = new Map();
		const pods = [];
		podList.forEach((g, i) => {
			const row = Math.floor(i / perRow);
			const inRow = Math.min(perRow, P - row * perRow);
			const rowW = inRow * POD_W + (inRow - 1) * POD_GAP;
			const px = X0 + Math.floor((CW - rowW) / 2) + (i % perRow) * (POD_W + POD_GAP);
			const py = podsTop + row * (PH + 1);
			// Working and waiting sessions get a desk first; seats keep start order so nobody swaps desks.
			const pick = [...g.people].sort((a, b) => (a.column === 'idle') - (b.column === 'idle') || byStart(a, b)).slice(0, DESKS_MAX).sort(byStart);
			const pod = {
				key: g.key,
				name: g.name,
				x: px,
				y: py,
				w: POD_W,
				h: PH,
				tint: hash(g.name) % 4,
				desks: [],
				more: g.people.length - pick.length,
				counts: { working: g.people.filter((c) => c.column === 'working').length, waiting: g.people.filter((c) => c.column === 'needs').length, idle: g.people.filter((c) => c.column === 'idle').length },
				backlog: [...g.backlog].sort(newest).slice(0, NOTES_MAX),
				backlogMore: Math.max(0, g.backlog.length - NOTES_MAX),
				board: { x: px + 1, y: py, w: 6, h: 2 },
				at: { x: px + 4, y: py + 2 }, // the floor tile in front of the whiteboard
				people: g.people,
			};
			zones.push({ kind: 'pod', x: px, y: py, w: POD_W, h: PH, tint: pod.tint });
			put('whiteboard', px + 1, py, 6, 2, { pod });
			pick.forEach((c, k) => {
				const r = Math.floor(k / 2);
				const right = k % 2 === 1;
				const y = py + 3 + 2 * r;
				const seat = { x: px + (right ? 6 : 1), y, face: right ? 'w' : 'e', zone: 'desk' };
				const desk = put('desk', px + (right ? 4 : 2), y, 2, 1, { key: c.key, side: right ? 'right' : 'left' });
				put('chair', seat.x, y, 1, 1, { face: seat.face }, false);
				pod.desks.push({ key: c.key, desk, seat });
				homes.set(c.key, seat);
				cardsByKey.set(c.key, c);
			});
			pods.push(pod);
		});

		// Reception at the bottom centre: the user's desk, the visitor queue beside it, the New task kiosk.
		const dcx = X0 + Math.floor(CW / 2);
		const deskX = dcx - 1;
		const reception = { kind: 'reception', x: dcx - 6, y: RY, w: 17, h: 6 };
		zones.push(reception);
		const userDesk = put('userdesk', deskX, RY + 3, 3, 1);
		put('chair', dcx, RY + 4, 1, 1, { face: 'n', user: true }, false);
		const kiosk = put('kiosk', deskX - 3, RY + 3);
		put('plant', dcx - 6, RY + 5);
		put('plant', dcx + 10, RY + 5);
		put('lamp', dcx - 6, RY + 3);
		put('plant', 1, rows - 2);
		put('plant', cols - 2, rows - 2);
		put('lamp', 2, RY + 2);
		put('lamp', cols - 3, RY + 2);
		put('door', dcx - 1, rows - 1, 3, 1, {}, false);
		const visitorSpots = [];
		for (const y of [RY + 2, RY]) for (let k = 0; k < 5; k++) {
			visitorSpots.push({ x: dcx + 2 * k, y, face: 's', zone: 'visit', chair: y === RY });
			if (y === RY) put('chair', dcx + 2 * k, y, 1, 1, { face: 's', visitor: true }, false);
		}

		// A session with no desk (pod full) leaves from the front of its pod's whiteboard.
		const homeOf = (c) => {
			if (homes.has(c.key)) return true;
			const pod = pods.find((p) => p.people.includes(c));
			if (!pod) return false;
			homes.set(c.key, { ...pod.at, face: 's', zone: 'board' });
			cardsByKey.set(c.key, c);
			return true;
		};
		// In Review questions and approvals visit the user's desk: the board's reviewRank, then newest.
		const visitors = cards
			.filter((c) => c.column === 'needs' && !presents(c))
			.sort((a, b) => (a.reviewRank || 0) - (b.reviewRank || 0) || newest(a, b))
			.slice(0, VISIT_MAX);
		visitors.forEach((c, k) => homeOf(c) && targets.set(c.key, visitorSpots[k]));
		// Results present in the meeting room, oldest first: one at the screen, the next six seated, the rest at home.
		const results = cards.filter(presents).sort(oldest);
		const queue = [];
		for (const c of results) {
			if (queue.length > MEET_SEATS || !homeOf(c)) continue;
			targets.set(c.key, queue.length ? meetSeats[queue.length - 1] : presenterSpot);
			queue.push(c.key);
		}

		const done = cards.filter((c) => c.column === 'done').sort(newest);
		done.slice(0, LOUNGE_MAX).forEach((c, k) => {
			homes.set(c.key, { ...loungeSeats[k], zone: 'lounge' });
			cardsByKey.set(c.key, c);
		});
		for (const [k, h] of homes) if (!targets.has(k)) targets.set(k, h);
		for (const p of pods) delete p.people;
		// Agent pets live beside their owner's desk, on the pod's outer margin; an owner in the lounge has left.
		// Every desk has that spot: a pet given to a session sits there too.
		const pets = [];
		const petSpots = new Map();
		for (const p of pods)
			for (const d of p.desks) {
				const spot = { x: d.seat.face === 'e' ? p.x : p.x + POD_W - 1, y: d.seat.y, face: d.seat.face === 'e' ? 'e' : 'w' };
				petSpots.set(d.key, spot);
				const kind = petOf(d.key);
				if (kind) pets.push({ owner: d.key, kind, ...spot });
			}

		const objects = [
			{ kind: 'desk', x: dcx + 0.5, y: RY + 3.5, item: userDesk },
			{ kind: 'kiosk', x: kiosk.x + 0.5, y: kiosk.y + 0.5, item: kiosk },
			...pods.map((p) => ({ kind: 'board', x: p.at.x, y: p.at.y, pod: p })),
			{ kind: 'screen', x: 4.5, y: 10.5, item: screen },
		];
		return {
			tile: TILE,
			cols,
			rows,
			solid,
			items,
			zones,
			pods,
			lounge: { ...lounge, more: Math.max(0, done.length - LOUNGE_MAX) },
			reception,
			userDesk,
			kiosk,
			visitorSpots,
			loungeSeats,
			coffeeSpots,
			homes,
			targets,
			cards: cardsByKey,
			waiting: visitors.length,
			meeting: { ...meeting, screen, spot: presenterSpot, seats: meetSeats, presenter: queue[0] || null, queue, count: results.length, more: Math.max(0, results.length - queue.length) },
			pets,
			petSpots,
			petSpot: { x: dcx + 1, y: RY + 4, face: 'w' }, // beside the user's chair
			objects,
			start: { x: dcx, y: RY + 4, face: 'n' },
			empty: !P,
			podsArea: { x: X0, y: podsTop, w: CW, h: podsBottom - podsTop },
		};
	}

	const isSolid = (w, x, y) => x < 0 || y < 0 || x >= w.cols || y >= w.rows || w.solid[y * w.cols + x] === 1;

	/** The open tile nearest to (x, y), by steps; (x, y) itself when it is open. */
	function nearestOpen(w, x, y) {
		x = Math.max(0, Math.min(w.cols - 1, Math.floor(x)));
		y = Math.max(0, Math.min(w.rows - 1, Math.floor(y)));
		if (!isSolid(w, x, y)) return { x, y };
		const seen = new Uint8Array(w.cols * w.rows);
		const queue = [[x, y]];
		seen[y * w.cols + x] = 1;
		for (let i = 0; i < queue.length; i++) {
			const [cx, cy] = queue[i];
			for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
				const nx = cx + dx;
				const ny = cy + dy;
				if (nx < 0 || ny < 0 || nx >= w.cols || ny >= w.rows || seen[ny * w.cols + nx]) continue;
				if (!isSolid(w, nx, ny)) return { x: nx, y: ny };
				seen[ny * w.cols + nx] = 1;
				queue.push([nx, ny]);
			}
		}
		return null;
	}

	/**
	 * A* on the tile grid, 4 directions. The start and goal tiles count as open, so a character can leave and reach
	 * a sofa or a chair. Returns the tiles after the start, ending at the goal; [] when already there; null if no way.
	 */
	function findPath(w, from, to) {
		const fx = Math.floor(from.x);
		const fy = Math.floor(from.y);
		const gx = Math.floor(to.x);
		const gy = Math.floor(to.y);
		if (fx === gx && fy === gy) return [];
		if (gx < 0 || gy < 0 || gx >= w.cols || gy >= w.rows) return null;
		const N = w.cols * w.rows;
		const g = new Float64Array(N).fill(Infinity);
		const prev = new Int32Array(N).fill(-1);
		const closed = new Uint8Array(N);
		const heap = []; // [f, index], a binary min-heap
		const push = (f, i) => {
			heap.push([f, i]);
			let k = heap.length - 1;
			while (k > 0) {
				const p = (k - 1) >> 1;
				if (heap[p][0] <= heap[k][0]) break;
				[heap[p], heap[k]] = [heap[k], heap[p]];
				k = p;
			}
		};
		const pop = () => {
			const top = heap[0];
			const end = heap.pop();
			if (heap.length) {
				heap[0] = end;
				let k = 0;
				for (;;) {
					const l = 2 * k + 1;
					const r = l + 1;
					let m = k;
					if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
					if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
					if (m === k) break;
					[heap[m], heap[k]] = [heap[k], heap[m]];
					k = m;
				}
			}
			return top;
		};
		const start = fy * w.cols + fx;
		const goal = gy * w.cols + gx;
		g[start] = 0;
		push(Math.abs(gx - fx) + Math.abs(gy - fy), start);
		while (heap.length) {
			const [, i] = pop();
			if (closed[i]) continue;
			if (i === goal) break;
			closed[i] = 1;
			const cx = i % w.cols;
			const cy = (i - cx) / w.cols;
			for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
				const nx = cx + dx;
				const ny = cy + dy;
				if (nx < 0 || ny < 0 || nx >= w.cols || ny >= w.rows) continue;
				const j = ny * w.cols + nx;
				if (closed[j] || (j !== goal && w.solid[j])) continue;
				const ng = g[i] + 1;
				if (ng < g[j]) {
					g[j] = ng;
					prev[j] = i;
					push(ng + Math.abs(gx - nx) + Math.abs(gy - ny), j);
				}
			}
		}
		if (prev[goal] < 0) return null;
		const out = [];
		for (let i = goal; i !== start; i = prev[i]) out.push({ x: i % w.cols, y: Math.floor(i / w.cols) });
		return out.reverse();
	}

	/** An open tile beside (x, y), nearest to `near`: where a visitor stands to talk to someone. */
	function besideTile(w, x, y, near) {
		const opts = [[0, 1], [1, 0], [-1, 0], [0, -1]]
			.map(([dx, dy]) => ({ x: Math.floor(x) + dx, y: Math.floor(y) + dy }))
			.filter((p) => !isSolid(w, p.x, p.y));
		if (!opts.length) return nearestOpen(w, x, y);
		if (!near) return opts[0];
		return opts.sort((a, b) => Math.hypot(a.x - near.x, a.y - near.y) - Math.hypot(b.x - near.x, b.y - near.y))[0];
	}

	// ---------- given pets (G3-7) ----------
	/** A session can receive a pet when it has a desk, no pet of its own and no given pet. `taken` lists the receivers in use. */
	const canReceive = (w, key, taken = []) => !!key && w.petSpots.has(key) && !petOf(key) && !taken.includes(key);
	/** A given pet sits where the receiver's own pet would: beside its desk. Null while the desk is not on the floor. */
	const giftSpot = (w, key) => w.petSpots.get(key) || null;
	/**
	 * The nearest session that can receive a pet: its character or its desk is within `near` tiles of `pos`.
	 * `where` maps a card key to its character's place (tile centres); `except` is the borrowed pet's owner.
	 */
	function receiverNear(w, pos, where, { taken = [], except = null, near = 1.6 } = {}) {
		let best = null;
		for (const [key, seat] of w.petSpots) {
			if (key === except || !canReceive(w, key, taken)) continue;
			const home = w.homes.get(key);
			const ds = [home ? Math.hypot(pos.x - home.x - 0.5, pos.y - home.y - 0.5) : Infinity, Math.hypot(pos.x - seat.x - 0.5, pos.y - seat.y - 0.5)];
			const at = where && where.get(key);
			if (at) ds.push(Math.hypot(pos.x - at.x, pos.y - at.y));
			const d = Math.min(...ds);
			if (d <= near && (!best || d < best.d)) best = { key, d };
		}
		return best && best.key;
	}
	/**
	 * Gifts when sessions leave. `borrow` is { owner, kind, at, to? } (to: the receiver), `given` the receiver of the
	 * user's own pet; `gone(key)` says a card is off the board or done. A borrowed pet goes home to its owner's desk
	 * (the borrow ends); the user's own pet comes back. `back` names what came back, for the announcement.
	 */
	function settleGifts({ borrow = null, given = null } = {}, gone) {
		const back = [];
		if (borrow && gone(borrow.owner)) borrow = null;
		else if (borrow && borrow.to && gone(borrow.to)) {
			borrow = null;
			back.push('borrowed');
		}
		if (given && gone(given)) {
			given = null;
			back.push('mine');
		}
		return { borrow, given, back };
	}

	const overlaps = (a, b, gap = 0) => a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

	/**
	 * Speech bubbles without overlap. Each item: { id, ax, ay (the point above the head), w, h, d (distance to the
	 * player) }. The nearest `max` are kept; a bubble that hits one already placed, or a `fixed` rectangle (name tags),
	 * moves up above it.
	 */
	function placeBubbles(list, { max = 6, gap = 4, fixed = [] } = {}) {
		const placed = [];
		const all = [...fixed];
		for (const b of [...list].sort((p, q) => p.d - q.d).slice(0, max)) {
			const r = { id: b.id, x: b.ax - b.w / 2, y: b.ay - b.h, w: b.w, h: b.h, ax: b.ax, ay: b.ay };
			const mid = r.x;
			for (let k = 0; k < 4 * (max + all.length); k++) {
				const hit = all.find((p) => overlaps(r, p, gap));
				if (!hit) break;
				// UX21: first slide sideways at the same height (the tail stays under the bubble), then move up.
				const side = [b.ax - 8, b.ax - b.w + 8].find((x) => !all.some((p) => overlaps({ ...r, x }, p, gap)));
				if (side !== undefined) {
					r.x = side;
					break;
				}
				r.x = mid;
				r.y = hit.y - r.h - gap;
			}
			placed.push(r);
			all.push(r);
		}
		return placed;
	}

	/** UX21: the largest zoom step at which the whole floor fits the view; else the smallest step. */
	function fitZoom(cols, rows, vw, vh, zooms) {
		for (let i = zooms.length - 1; i > 0; i--) if (cols * TILE * zooms[i] <= vw && rows * TILE * zooms[i] <= vh) return i;
		return 0;
	}

	return { TILE, DESKS_MAX, NOTES_MAX, LOUNGE_MAX, VISIT_MAX, MEET_SEATS, PETS, hash, clip, castOf, petOf, presents, buildWorld, isSolid, nearestOpen, findPath, besideTile, placeBubbles, overlaps, canReceive, giftSpot, receiverNear, settleGifts, fitZoom };
})();

if (typeof module !== 'undefined') module.exports = OfficeWorld;
