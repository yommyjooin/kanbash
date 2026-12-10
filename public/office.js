// Office view (plan multi-agent Phase G2, G3): the board's cards as a walkable shared office. The user steers a
// character; each session (a person or a dinosaur) sits at a desk in its repository's pod, comes to the user's desk
// with a question, presents a result in the meeting room and rests in the lounge when done. Pets: the user's own, and
// agents' pets the user can take along. Original flat art drawn in code: no image files, no network, no sound. "Reduce motion": nobody
// walks, bubbles stay still, the camera jumps. Loaded after app.js (board data, t, panes) and office-world.js.
'use strict';

const Office = (() => {
	const WD = OfficeWorld;
	const T = WD.TILE;
	const ZOOMS = [0.75, 1, 1.25];
	const NPC_SPEED = 3; // tiles per second
	const PLAYER_SPEED = 4.5;
	const RUN_SPEED = 8;
	const NEAR = 1.5; // tiles: the peek opens this close
	const BUBBLE_MS = 6000;
	const MSG_WINDOW_MS = 120000;
	const COFFEE_MIN_MS = 40000;
	const COFFEE_MAX_MS = 90000;
	const COFFEE_MAX = 2;
	const DIRS = { ArrowUp: 'n', ArrowDown: 's', ArrowLeft: 'w', ArrowRight: 'e', w: 'n', s: 's', a: 'w', d: 'e' };
	const STEP = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] };
	const PET_NEAR = 1.2; // tiles: E takes a pet this close
	const PERCH_MS = 3000; // the parrot lands after the user stands still this long
	const mm = (q) => (window.matchMedia ? window.matchMedia(q) : { matches: false, addEventListener() {} });
	const reduce = mm('(prefers-reduced-motion: reduce)');

	let wrap = null;
	let canvas = null;
	let ctx = null;
	let list = null; // keyboard and screen-reader list of the same sessions
	let el = {}; // HUD elements
	let mapCtx = null;
	let shown = false;
	let raf = 0;
	let last = 0;
	let slowTimer = 0;
	let vp = { w: 0, h: 0 }; // viewport, CSS px
	let colors = {};
	let font = 'system-ui, sans-serif';
	let world = null;
	let cards = [];
	// UX21: without a saved zoom, the first floor picks the zoom that shows it whole (update).
	let zoomPicked = store.get('cb_office_zoom', null) !== null;
	let lastFit = '';
	let zoomAt = Math.max(0, ZOOMS.indexOf(store.get('cb_office_zoom', 1)));
	let cam = { x: 0, y: 0 };
	let camJump = true;
	const player = { x: 0, y: 0, face: 'n', path: [], dist: 0, moving: false, touched: false };
	const actors = new Map(); // card key -> character
	const keys = new Set();
	let running = false;
	let peek = null; // { type: 'card', key } | { type: 'obj', obj }
	let peekSig = '';
	let dismissed = null;
	let tabList = null;
	let tabAt = -1;
	const seenMsgs = new Set();
	let lastMap = 0;
	let hits = []; // characters on screen, for clicks
	let pendingPeek = null;
	// Pets (G3): my own (picker, per browser) and at most one borrowed agent pet (per browser).
	let myPetKind = store.get('cb_office_pet', 'none');
	let borrow = store.get('cb_office_borrow', null); // { owner, kind, at: { x, y } | null (following or given), to?: receiver key }
	let given = store.get('cb_office_given', null); // the session my own pet stays with (G3-7), or null
	if (typeof given !== 'string') given = null;
	const followers = new Map(); // 'mine' | 'borrowed' -> moving pet
	let stillSince = 0;
	let eSig = '';

	// ---------- colours: the board's tokens ----------
	function readColors() {
		const cs = getComputedStyle(document.documentElement);
		const v = (n) => (cs.getPropertyValue(n) || '').trim();
		const o = (n) => v('--office-' + n);
		colors = {
			dark: isDark(), // read with the tokens, so the evening details switch with them (UX25)
			bg: v('--bg'),
			surface: v('--surface'),
			surface2: v('--surface-2'),
			border: v('--border'),
			fg: v('--fg'),
			fg2: v('--fg-2'),
			fg3: v('--fg-3'),
			working: v('--working'),
			workingBg: v('--working-bg'),
			needs: v('--needs'),
			needsBg: v('--needs-bg'),
			done: v('--done'),
			failed: v('--failed'),
			failedBg: v('--failed-bg'),
			agent: { claude: v('--agent-claude'), codex: v('--agent-codex'), opencode: v('--agent-opencode'), antigravity: v('--agent-antigravity') },
			skin: [0, 1, 2, 3].map((i) => o('skin-' + i)),
			hair: [0, 1, 2, 3].map((i) => o('hair-' + i)),
			carpet: [0, 1, 2, 3].map((i) => o('carpet-' + i)),
		};
		for (const n of ['floor', 'floor-line', 'wall', 'wall-top', 'window', 'lounge', 'coffee', 'reception', 'meeting', 'parrot', 'parrot-wing', 'beak', 'dino-belly', 'wood', 'wood-edge', 'desk', 'desk-edge', 'chair', 'sofa', 'sofa-edge', 'plant', 'plant-dark', 'pot', 'lamp', 'lamp-glow', 'screen', 'paper', 'note', 'whiteboard', 'shadow', 'pants', 'eye'])
			colors[n.replace(/-(\w)/g, (m, c) => c.toUpperCase())] = o(n);
		font = getComputedStyle(document.body).fontFamily || font;
	}
	const agentColor = (c) => colors.agent[c.agent || 'claude'] || colors.fg2;
	const statusColor = (c) => (c.failed ? colors.failed : c.column === 'working' ? colors.working : c.column === 'needs' ? colors.needs : c.column === 'done' ? colors.done : colors.fg3);
	const titleOf = (c) => c.title || c.name || '';

	// ---------- what the characters say ----------
	// lastText is the tail of the reply: its first line can be cut mid-sentence, its last real line is the latest news.
	const lastLine = (s) => String(s || '').split('\n').map((l) => l.trim()).filter((l) => l && !/^(needs input|result):/i.test(l) && !/^[`#>|-]+$/.test(l)).pop() || '';
	const activity = (c) => WD.clip(lastLine(c.lastText) || (c.spec && c.spec.doing) || c.lastPrompt || '', 40);
	function needsBubble(c, short) {
		const n = (c.needs && c.needs[0]) || {};
		const mark = { permission: '!', result: '✓' }[needType(n.kind)] || '?';
		return `${mark} ${WD.clip(n.text || c.result || '', short ? 16 : 38)}`;
	}

	// ---------- the world and its characters ----------
	const zoom = () => ZOOMS[zoomAt];
	const tileOf = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y) });
	const centre = (s) => ({ x: s.x + 0.5, y: s.y + 0.5 });
	const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
	const rand = (a, b) => a + Math.random() * (b - a);
	// Each board render builds a new world, so spots are compared by place, never by identity.
	const same = (p, q) => !!p && !!q && p.x === q.x && p.y === q.y;

	/** Sends a character (or the player) along a path to tile `to`; with reduced motion it is there at once. */
	function walk(a, to, speedUp) {
		a.goal = to;
		const path = reduce.matches ? null : WD.findPath(world, tileOf(a), to);
		if (!path) {
			Object.assign(a, centre(to), { path: [], moving: false });
			if (to.face) a.face = to.face;
			return;
		}
		a.path = path.map(centre);
		a.fast = !!speedUp;
	}

	function syncActors(now) {
		const seen = new Set();
		for (const [key, home] of world.homes) {
			const c = world.cards.get(key);
			const target = world.targets.get(key) || home;
			seen.add(key);
			let a = actors.get(key);
			if (!a) {
				a = { key, ...centre(target), face: target.face || 's', path: [], dist: 0, phase: Math.random() * 6, look: WD.hash(key), cast: WD.castOf(key) };
				a.act = activity(c);
				a.actUntil = c.column === 'working' && a.act ? now + BUBBLE_MS : 0;
				actors.set(key, a);
			}
			const was = a.card;
			a.card = c;
			a.home = home;
			const moved = !same(a.target, target);
			a.target = target;
			// Only idle sessions go for coffee; a state change ends the trip.
			if (a.trip && (a.trip.kind === 'coffee' ? c.column !== 'idle' : moved)) a.trip = null;
			if (moved && !a.trip) walk(a, target);
			else if (!a.trip && same(a.goal, target)) a.goal = target;
			if (c.column === 'idle' && !a.nextCoffee) a.nextCoffee = now + rand(COFFEE_MIN_MS, COFFEE_MAX_MS);
			const act = activity(c);
			if (was && act && act !== a.act && c.column === 'working') a.actUntil = now + BUBBLE_MS;
			a.act = act;
		}
		for (const k of [...actors.keys()]) if (!seen.has(k)) actors.delete(k);
	}

	/** Agent-to-agent messages of the last 2 minutes: the sender walks over and says it. */
	function syncMessages(now) {
		const all = [...(board.edges || []), ...(board.agentMessages || []).filter((m) => m.kind === 'message')];
		for (const m of all) {
			const id = m.id || `${m.from}|${m.to}|${m.at}`;
			if (seenMsgs.has(id)) continue;
			seenMsgs.add(id);
			const age = Date.now() - Date.parse(m.at);
			if (!(age >= 0 && age < MSG_WINDOW_MS)) continue;
			const from = actors.get(m.from);
			const to = actors.get(m.to);
			if (!from) continue;
			const text = WD.clip(m.text || m.summary || '', 40);
			const atHome = !from.trip && !from.path.length && same(from.target, from.home);
			if (!to || reduce.matches || !atHome) {
				from.say = { text, until: now + BUBBLE_MS };
				continue;
			}
			const spot = WD.besideTile(world, to.x, to.y, from);
			from.trip = { kind: 'msg', phase: 'go', text, stay: BUBBLE_MS };
			walk(from, spot);
		}
	}

	function stepActor(a, dt, speed) {
		if (!a.path.length) {
			a.moving = false;
			return;
		}
		let left = speed * dt;
		while (left > 0 && a.path.length) {
			const p = a.path[0];
			const dx = p.x - a.x;
			const dy = p.y - a.y;
			const d = Math.hypot(dx, dy);
			if (d > 0.001) a.face = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'e' : 'w') : dy > 0 ? 's' : 'n';
			if (d <= left) {
				a.x = p.x;
				a.y = p.y;
				a.dist += d;
				left -= d;
				a.path.shift();
			} else {
				a.x += (dx / d) * left;
				a.y += (dy / d) * left;
				a.dist += left;
				left = 0;
			}
		}
		a.moving = a.path.length > 0;
		if (!a.moving && a.goal && a.goal.face) a.face = a.goal.face;
	}

	function stepTrips(now) {
		let out = 0;
		for (const a of actors.values()) if (a.trip && a.trip.kind === 'coffee') out++;
		for (const a of actors.values()) {
			const tr = a.trip;
			if (tr) {
				if (tr.phase === 'go' && !a.path.length) {
					tr.phase = 'stay';
					tr.until = now + tr.stay;
					if (tr.kind === 'msg') a.say = { text: tr.text, until: tr.until };
				} else if (tr.phase === 'stay' && now >= tr.until) {
					tr.phase = 'back';
					walk(a, a.target);
				} else if (tr.phase === 'back' && !a.path.length) {
					a.trip = null;
					a.nextCoffee = now + rand(COFFEE_MIN_MS, COFFEE_MAX_MS);
				}
				continue;
			}
			// Idle sessions sometimes fetch a coffee; working ones never leave the desk.
			if (reduce.matches || a.card.column !== 'idle' || !same(a.target, a.home) || a.home.zone !== 'desk' || a.path.length || !a.nextCoffee || now < a.nextCoffee) continue;
			a.nextCoffee = now + rand(COFFEE_MIN_MS, COFFEE_MAX_MS);
			if (out >= COFFEE_MAX) continue;
			const taken = new Set([...actors.values()].filter((x) => x.trip && x.trip.kind === 'coffee').map((x) => x.goal && `${x.goal.x},${x.goal.y}`));
			const spot = world.coffeeSpots.find((s) => !taken.has(`${s.x},${s.y}`));
			if (!spot) continue;
			a.trip = { kind: 'coffee', phase: 'go', stay: rand(5000, 9000) };
			walk(a, spot);
			out++;
		}
	}

	// ---------- pets (G3) ----------
	const playerSeated = () => !player.moving && !keys.size && !!world && dist(player, centre(world.start)) < 0.3;
	const ownerGone = (key) => {
		const c = cardByKey(key);
		return !c || c.column === 'done';
	};
	function newFollower(kind, from) {
		const at = from ? centre(WD.nearestOpen(world, from.x, from.y) || world.start) : { x: player.x, y: player.y };
		return { kind, ...at, z: kind === 'parrot' ? 24 : 0, face: 'e', path: [], dist: 0, moving: false, lastTile: '' };
	}
	const hasPet = () => myPetKind !== 'none' && WD.PETS.includes(myPetKind);
	function saveBorrow() {
		store.set('cb_office_borrow', borrow);
		store.set('cb_office_given', given);
	}
	/** Keeps the followers in step with the picker, the borrowed pet and the given pets; gifts go home when a session leaves. */
	function syncPets() {
		// Before the first board read every card looks gone: settle only on a real board.
		const s = board.at ? WD.settleGifts({ borrow, given: hasPet() ? given : null }, ownerGone) : { borrow, given, back: [] };
		if (s.borrow !== borrow || s.given !== given) {
			({ borrow, given } = s);
			saveBorrow();
		}
		if (s.back.length && el.live) el.live.textContent = t(s.back.includes('mine') ? 'office.petCameBack' : 'office.petWentHome');
		const mine = followers.get('mine');
		if (!hasPet() || given) followers.delete('mine');
		else if (!mine || mine.kind !== myPetKind) followers.set('mine', newFollower(myPetKind, playerSeated() ? world.petSpot : null));
		const home = borrow && world.pets.find((p) => p.owner === borrow.owner);
		// An owner hidden by a filter keeps the borrow; its pet only hides with it.
		if (!home || borrow.at || borrow.to) followers.delete('borrowed');
		else if (!followers.has('borrowed')) followers.set('borrowed', newFollower(home.kind, home));
		if (borrow && borrow.at && WD.isSolid(world, borrow.at.x, borrow.at.y)) borrow.at = WD.nearestOpen(world, borrow.at.x, borrow.at.y);
	}
	/** Where a pet rests while the user sits: beside the chair, the second one a tile further. */
	function sitSpot(i) {
		const s = { x: world.petSpot.x + i, y: world.petSpot.y };
		return WD.isSolid(world, s.x, s.y) ? WD.besideTile(world, s.x, s.y, s) : s;
	}
	/** Cats and dogs walk a tile or two behind the user (A*), and sit beside the chair when the user sits. */
	function stepWalker(f, i, dt) {
		const behind = i + 1;
		if (playerSeated()) {
			const spot = sitSpot(i);
			if (!same(f.goal, spot)) {
				f.lastTile = '';
				walk(f, spot);
			}
		} else {
			const pt = tileOf(player);
			const sig = `${pt.x},${pt.y}`;
			if (dist(f, player) > behind + 0.6 && f.lastTile !== sig) {
				f.lastTile = sig;
				f.goal = null;
				const path = reduce.matches ? null : WD.findPath(world, tileOf(f), pt);
				if (!path) Object.assign(f, centre(WD.besideTile(world, player.x, player.y, f) || pt), { path: [] });
				else f.path = path.slice(0, Math.max(0, path.length - behind)).map(centre);
			}
		}
		stepActor(f, dt, dist(f, player) > 4 ? RUN_SPEED : PLAYER_SPEED);
		if (!f.moving && !f.goal) f.face = player.x >= f.x ? 'e' : 'w';
	}
	/** The parrot circles near the user's head, drifts behind when the user walks, and lands after a few still seconds. */
	function stepParrot(f, i, dt, now) {
		const perch = reduce.matches || now - stillSince > PERCH_MS;
		let tx;
		let ty;
		let tz;
		if (perch && playerSeated()) {
			// On the user's desk, at the end away from the In Review tray.
			tx = world.userDesk.x + 0.45 + i * 0.5;
			ty = world.userDesk.y + 0.45;
			tz = 6;
		} else if (perch) {
			tx = player.x + (i ? -0.24 : 0.24); // one bird per shoulder
			ty = player.y + 0.02;
			tz = 21;
		} else {
			const a = (now / 1000) * 1.4 + i * Math.PI;
			tx = player.x + Math.cos(a) * 0.8;
			ty = player.y + Math.sin(a) * 0.35;
			tz = 40 + Math.sin((now / 1000) * 2.3 + i) * 3;
		}
		if (reduce.matches) Object.assign(f, { x: tx, y: ty, z: tz });
		else {
			const k = 1 - Math.exp(-dt * (perch ? 6 : 4));
			if (Math.abs(tx - f.x) > 0.01) f.face = tx > f.x ? 'e' : 'w';
			f.x += (tx - f.x) * k;
			f.y += (ty - f.y) * k;
			f.z += (tz - f.z) * k;
		}
		f.flying = !reduce.matches && (!perch || Math.abs(f.z - tz) > 1.5 || dist(f, { x: tx, y: ty }) > 0.06);
		if (!f.flying && (player.face === 'e' || player.face === 'w')) f.face = player.face;
	}
	function stepPets(dt, now) {
		let i = 0;
		for (const f of followers.values()) {
			if (f.kind === 'parrot') stepParrot(f, i, dt, now);
			else stepWalker(f, i, dt);
			i++;
		}
	}

	/** The pets given to sessions (G3-7): { slot, to, kind, fur }. */
	function gifts() {
		const out = [];
		if (borrow && borrow.to) out.push({ slot: 'borrowed', to: borrow.to, kind: borrow.kind, fur: colors.hair[WD.hash('fur:' + borrow.owner) % 4] });
		if (given && hasPet()) out.push({ slot: 'mine', to: given, kind: myPetKind, fur: colors.hair[myPetKind === 'cat' ? 2 : 3] });
		return out;
	}
	const petNoun = (kind) => t('office.petNoun.' + kind);
	/** What E does here: open the presented result, give back, give away or put down the carried pet, or take a pet. */
	function eAction() {
		if (peek && peek.type === 'obj' && peek.obj.kind === 'screen') return world.meeting.presenter ? { kind: 'result', key: world.meeting.presenter } : null;
		const carried = followers.has('borrowed') ? 'borrowed' : followers.has('mine') ? 'mine' : null;
		if (carried === 'borrowed') {
			const home = world.pets.find((p) => p.owner === borrow.owner);
			if (home && dist(player, centre(home)) <= 1.6) return { kind: 'return', at: home };
		}
		// Near a session with no pet: give it the carried pet, the borrowed one first.
		if (carried) {
			const to = WD.receiverNear(world, player, actors, { taken: gifts().map((g) => g.to), except: borrow && borrow.owner });
			if (to) return { kind: 'give', slot: carried, to, at: followers.get(carried), pet: followers.get(carried).kind };
		}
		if (carried === 'borrowed') return { kind: 'drop', at: followers.get('borrowed') };
		let best = null;
		for (const g of gifts()) {
			const at = WD.giftSpot(world, g.to);
			if (!at || !world.cards.get(g.to)) continue;
			const d = dist(player, centre(at));
			if (d <= PET_NEAR && (!best || d < best.d)) best = { kind: 'takeBack', slot: g.slot, at, d, pet: g.kind };
		}
		for (const p of world.pets) {
			const mine = borrow && borrow.owner === p.owner;
			if (mine && borrow.to) continue; // given away: taken back above
			const at = mine ? borrow.at : p;
			if (!at) continue;
			const d = dist(player, centre(at));
			if (d <= PET_NEAR && (!best || d < best.d)) best = { kind: 'take', pet: p, at, d };
		}
		return best;
	}
	const E_LABEL = { result: 'office.screenAct', take: 'office.petTake', drop: 'office.petDrop', return: 'office.petReturn', give: 'office.petGive', takeBack: 'office.petTakeBack' };
	const nameOf = (key) => WD.clip(titleOf(world.cards.get(key) || {}), 24);
	/** The E hint and its announcement; a gift names the pet and the session. */
	const eLabel = (a) => t(E_LABEL[a.kind], { pet: a.pet ? petNoun(a.pet) : '', name: a.to ? nameOf(a.to) : '' });
	function doE() {
		const a = eAction();
		if (!a) return false;
		if (a.kind === 'result') {
			openDetails(a.key, 'overview');
			return true;
		}
		if (a.kind === 'give') {
			// The hand-over is instant: the pet leaves the user and sits at the receiver's desk.
			if (a.slot === 'borrowed') borrow = { owner: borrow.owner, kind: borrow.kind, at: null, to: a.to };
			else given = a.to;
			followers.delete(a.slot);
			el.live.textContent = t('office.petGiven', { pet: petNoun(a.pet), name: nameOf(a.to) });
		} else if (a.kind === 'takeBack') {
			if (a.slot === 'borrowed') borrow = { owner: borrow.owner, kind: borrow.kind, at: null };
			else given = null;
			followers.set(a.slot, newFollower(a.pet, a.at));
			el.live.textContent = t('office.petTakenBack', { pet: petNoun(a.pet) });
		} else if (a.kind === 'take') {
			// At most one borrowed pet: one put down elsewhere, or given away, goes home.
			borrow = { owner: a.pet.owner, kind: a.pet.kind, at: null };
			followers.set('borrowed', newFollower(a.pet.kind, a.at));
			el.live.textContent = t('office.petTaken');
		} else if (a.kind === 'drop') {
			const f = followers.get('borrowed');
			borrow.at = WD.nearestOpen(world, f.x, f.y) || tileOf(player);
			followers.delete('borrowed');
			el.live.textContent = t('office.petDropped');
		} else {
			borrow = null;
			followers.delete('borrowed');
			el.live.textContent = t('office.petReturned');
		}
		saveBorrow();
		const next = eAction();
		eSig = next ? next.kind + (next.to || '') : ''; // keep the announcement above; the next hint comes when the place changes
		kick();
		return true;
	}
	/** The pets on the floor this frame: agent pets at their desks or where the user put them, and the followers. */
	function petList(now) {
		const out = [];
		const still = reduce.matches;
		for (const p of world.pets) {
			const placed = borrow && borrow.owner === p.owner;
			if (placed && !borrow.at) continue; // following or given: drawn below
			const at = placed ? borrow.at : p;
			const owner = world.cards.get(p.owner);
			// At its desk it sleeps while the owner works and hops while the owner waits for the user.
			const pose = placed ? 'sit' : owner.column === 'working' ? 'sleep' : owner.column === 'needs' ? 'hop' : 'sit';
			const hop = pose === 'hop' && !still ? Math.abs(Math.sin(now / 1000 * 6 + p.x)) * 5 : 0;
			const stand = p.kind === 'parrot' && !placed;
			out.push({ kind: p.kind, x: at.x + 0.5, y: at.y + 0.5, face: placed ? 'e' : p.face, pose, z: (stand ? 15 : 0) + hop, stand, still, fur: colors.hair[WD.hash('fur:' + p.owner) % 4], t: now / 1000 + p.x, owner: p.owner });
		}
		// A given pet keeps the receiver's desk like its own: it sleeps while the receiver works and hops while it waits.
		for (const g of gifts()) {
			const at = WD.giftSpot(world, g.to);
			const rc = world.cards.get(g.to);
			if (!at || !rc) continue;
			const pose = rc.column === 'working' ? 'sleep' : rc.column === 'needs' ? 'hop' : 'sit';
			const hop = pose === 'hop' && !still ? Math.abs(Math.sin(now / 1000 * 6 + at.x)) * 5 : 0;
			const stand = g.kind === 'parrot';
			out.push({ kind: g.kind, x: at.x + 0.5, y: at.y + 0.5, face: at.face, pose, z: (stand ? 15 : 0) + hop, stand, still, fur: g.fur, t: now / 1000 + at.x, owner: g.to });
		}
		for (const [slot, f] of followers) {
			const fur = slot === 'borrowed' ? colors.hair[WD.hash('fur:' + borrow.owner) % 4] : colors.hair[f.kind === 'cat' ? 2 : 3];
			const pose = f.kind === 'parrot' ? (f.flying ? 'fly' : 'perch') : f.moving && !still ? 'walk' : 'sit';
			out.push({ kind: f.kind, x: f.x, y: f.y, face: f.face, pose, z: f.kind === 'parrot' ? f.z : 0, still, fur, frame: Math.floor(f.dist * 4) % 2, t: now / 1000 + (slot === 'mine' ? 0 : 2) });
		}
		return out;
	}

	// ---------- the player ----------
	function blocked(x, y) {
		// The feet: a small box, so the player slides along walls instead of sticking to them.
		for (const [ox, oy] of [[-0.28, -0.05], [0.28, -0.05], [-0.28, 0.32], [0.28, 0.32]]) if (WD.isSolid(world, Math.floor(x + ox), Math.floor(y + oy))) return true;
		return false;
	}
	function stepPlayer(dt) {
		const dirs = ['n', 's', 'w', 'e'].filter((d) => keys.has(d));
		if (dirs.length) {
			player.path = [];
			let dx = 0;
			let dy = 0;
			for (const d of dirs) {
				dx += STEP[d][0];
				dy += STEP[d][1];
			}
			const len = Math.hypot(dx, dy);
			if (!len) return (player.moving = false);
			const sp = (keys.has('shift') ? RUN_SPEED : PLAYER_SPEED) * dt;
			const nx = player.x + (dx / len) * sp;
			const ny = player.y + (dy / len) * sp;
			const x0 = player.x;
			const y0 = player.y;
			if (!blocked(nx, player.y)) player.x = nx;
			if (!blocked(player.x, ny)) player.y = ny;
			player.face = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'e' : 'w') : dy > 0 ? 's' : 'n';
			const moved = Math.hypot(player.x - x0, player.y - y0);
			player.dist += moved;
			player.moving = moved > 0;
			return;
		}
		stepActor(player, dt, player.fast ? RUN_SPEED : PLAYER_SPEED);
		if (!player.moving && pendingPeek) {
			const a = actors.get(pendingPeek);
			if (a) player.face = Math.abs(a.x - player.x) > Math.abs(a.y - player.y) ? (a.x > player.x ? 'e' : 'w') : a.y > player.y ? 's' : 'n';
			pendingPeek = null;
		}
	}
	function placePlayer() {
		Object.assign(player, centre(world.start), { face: 'n', path: [], moving: false, touched: false });
		camJump = true;
	}
	/** Walks the player to a tile (the nearest open one) or next to a character. */
	function goTo(tile, fast) {
		player.touched = true;
		const to = WD.nearestOpen(world, tile.x, tile.y);
		if (!to) return;
		walk(player, to, fast);
		kick();
	}
	function goToActor(a) {
		const to = WD.besideTile(world, a.x, a.y, player);
		if (!to) return;
		pendingPeek = a.key;
		dismissed = null;
		player.touched = true;
		walk(player, to);
		kick();
	}

	// ---------- camera ----------
	function stepCamera(dt) {
		const z = zoom();
		const ww = world.cols * T;
		const wh = world.rows * T;
		const vw = vp.w / z;
		const vh = vp.h / z;
		const clampTo = (v, size, view) => (size <= view ? (size - view) / 2 : Math.max(0, Math.min(size - view, v)));
		const tx = clampTo(player.x * T - vw / 2, ww, vw);
		const ty = clampTo(player.y * T - vh / 2, wh, vh);
		if (camJump || reduce.matches) {
			cam = { x: tx, y: ty };
			camJump = false;
			return;
		}
		const k = 1 - Math.exp(-dt * 7);
		cam.x += (tx - cam.x) * k;
		cam.y += (ty - cam.y) * k;
	}
	const toScreen = (x, y) => ({ x: (x * T - cam.x) * zoom(), y: (y * T - cam.y) * zoom() });
	const toWorld = (sx, sy) => ({ x: (sx / zoom() + cam.x) / T, y: (sy / zoom() + cam.y) / T });

	// ---------- drawing helpers ----------
	function rr(x, y, w, h, r) {
		ctx.beginPath();
		ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h);
	}
	function fillRR(x, y, w, h, r, fill, stroke) {
		rr(x, y, w, h, r);
		if (fill) {
			ctx.fillStyle = fill;
			ctx.fill();
		}
		if (stroke) {
			ctx.strokeStyle = stroke;
			ctx.lineWidth = 1;
			ctx.stroke();
		}
	}
	function circle(x, y, r, fill) {
		ctx.beginPath();
		ctx.arc(x, y, r, 0, Math.PI * 2);
		ctx.fillStyle = fill;
		ctx.fill();
	}
	function setFont(size, weight = 400) {
		ctx.font = `${weight} ${size}px ${font}`;
	}
	function fit(s, max) {
		let str = String(s);
		if (ctx.measureText(str).width <= max) return str;
		while (str.length > 1 && ctx.measureText(str + '…').width > max) str = str.slice(0, -1);
		return str + '…';
	}
	function text(s, x, y, o = {}) {
		setFont(o.size || 11, o.weight || 400);
		ctx.fillStyle = o.color || colors.fg2;
		ctx.textAlign = o.align || 'left';
		ctx.textBaseline = 'middle';
		ctx.fillText(o.max ? fit(s, o.max) : String(s), x, y);
	}

	// ---------- the floor and furniture ----------
	function drawFloor(x0, y0, x1, y1) {
		ctx.fillStyle = colors.floor;
		ctx.fillRect(T, 2 * T, (world.cols - 2) * T, (world.rows - 3) * T);
		ctx.strokeStyle = colors.floorLine;
		ctx.lineWidth = 1;
		ctx.beginPath();
		for (let x = Math.max(1, x0); x <= Math.min(world.cols - 1, x1); x++) {
			ctx.moveTo(x * T + 0.5, 2 * T);
			ctx.lineTo(x * T + 0.5, (world.rows - 1) * T);
		}
		for (let y = Math.max(2, y0); y <= Math.min(world.rows - 1, y1); y++) {
			ctx.moveTo(T, y * T + 0.5);
			ctx.lineTo((world.cols - 1) * T, y * T + 0.5);
		}
		ctx.stroke();
		for (const z of world.zones) {
			if (z.kind === 'pod') fillRR(z.x * T + 4, z.y * T + 4, z.w * T - 8, z.h * T - 8, 10, colors.carpet[z.tint]);
			else if (z.kind === 'lounge') fillRR(z.x * T + 6, z.y * T + 6, z.w * T - 12, z.h * T - 12, 14, colors.lounge);
			else if (z.kind === 'reception') fillRR(z.x * T + 4, z.y * T + 4, z.w * T - 8, z.h * T - 8, 12, colors.reception);
			else if (z.kind === 'meeting') fillRR(z.x * T + 2, z.y * T + 4, z.w * T - 4, z.h * T - 6, 10, colors.meeting);
			else if (z.kind === 'coffee') {
				ctx.fillStyle = colors.coffee;
				ctx.fillRect(z.x * T, z.y * T, z.w * T, z.h * T);
				ctx.fillStyle = colors.floorLine;
				for (let j = 0; j < z.h * 2; j++) for (let i = j % 2; i < z.w * 2; i += 2) ctx.fillRect(z.x * T + i * 16, z.y * T + j * 16, 16, 16);
			}
		}
		// Pools of lamp light; stronger in the evening (dark mode).
		const glow = colors.dark ? 4.5 : 3;
		for (const it of world.items) {
			if (it.kind !== 'lamp') continue;
			const cx = (it.x + 0.5) * T;
			const cy = (it.y + 0.5) * T;
			const g = ctx.createRadialGradient(cx, cy, 4, cx, cy, glow * T);
			g.addColorStop(0, colors.lampGlow);
			g.addColorStop(1, colors.lampGlow.replace(/[\d.]+\)$/, '0)')); // fade the lamp colour itself: transparent black greys it
			ctx.fillStyle = g;
			ctx.fillRect(cx - glow * T, cy - glow * T, glow * 2 * T, glow * 2 * T);
		}
	}

	function drawWall(it) {
		const x = it.x * T;
		const y = it.y * T;
		if (it.top) {
			ctx.fillStyle = colors.wallTop;
			ctx.fillRect(x, y, it.w * T, T * 0.45);
			ctx.fillStyle = colors.wall;
			ctx.fillRect(x, y + T * 0.45, it.w * T, T * 1.55);
			ctx.fillStyle = colors.wallTop;
			ctx.fillRect(x, y + 2 * T - 4, it.w * T, 4);
			// Windows along the top wall; at night a few lights of the city outside.
			for (let wx = 3; wx + 3 < it.w - 2; wx += 5) {
				const px = x + wx * T;
				fillRR(px, y + T * 0.6, 3 * T, T * 1.05, 3, colors.window, colors.wallTop);
				ctx.fillStyle = colors.wallTop;
				ctx.fillRect(px + 1.5 * T - 1, y + T * 0.6, 2, T * 1.05);
				if (colors.dark) {
					for (let k = 0; k < 4; k++) {
						const h = WD.hash(wx * 7 + k);
						circle(px + 6 + (h % (3 * T - 12)), y + T * 0.75 + ((h >> 8) % Math.round(T * 0.8)), 1.2, colors.lamp);
					}
				}
				ctx.fillStyle = colors.wallTop;
				ctx.fillRect(px - 3, y + T * 1.65, 3 * T + 6, 3);
			}
			return;
		}
		ctx.fillStyle = colors.wallTop;
		ctx.fillRect(x, y, it.w * T, it.h * T);
	}

	function drawPlant(it) {
		const cx = (it.x + 0.5) * T;
		const cy = (it.y + 0.5) * T;
		circle(cx, cy + 8, 9, colors.pot);
		for (const [dx, dy, r] of [[-6, -2, 8], [6, -3, 8], [0, -10, 9], [0, 0, 8]]) circle(cx + dx, cy + dy, r, dy === 0 ? colors.plantDark : colors.plant);
	}
	function drawLamp(it) {
		const cx = (it.x + 0.5) * T;
		const cy = (it.y + 0.5) * T;
		ctx.fillStyle = colors.shadow;
		ctx.beginPath();
		ctx.ellipse(cx, cy + 10, 8, 3, 0, 0, Math.PI * 2);
		ctx.fill();
		ctx.fillStyle = colors.fg3;
		ctx.fillRect(cx - 1, cy - 8, 2, 18);
		circle(cx, cy - 10, 9, colors.lamp);
		ctx.strokeStyle = colors.woodEdge;
		ctx.lineWidth = 1;
		ctx.stroke();
	}
	function drawDesk(it, lit) {
		const x = it.x * T;
		const y = it.y * T;
		fillRR(x + 1, y + 4, it.w * T - 2, T - 6, 3, colors.desk, colors.deskEdge);
		ctx.fillStyle = colors.deskEdge;
		ctx.fillRect(x + 2, y + T - 5, it.w * T - 4, 3);
		// The monitor stands at the middle of the desk pair, its screen towards the sitter.
		const left = it.side === 'left';
		const mx = left ? x + it.w * T - 10 : x + 4;
		if (lit) {
			ctx.fillStyle = colors.workingBg;
			ctx.fillRect(left ? mx - 16 : mx + 6, y + 8, 16, T - 16);
		}
		fillRR(mx, y + 6, 6, T - 13, 2, colors.screen);
		ctx.fillStyle = lit ? colors.working : colors.fg3;
		ctx.fillRect(left ? mx : mx + 4, y + 8, 2, T - 17);
		// Keyboard, and a mug or papers chosen by the desk's key.
		fillRR(left ? x + 18 : x + it.w * T - 30, y + 12, 12, 8, 2, colors.surface2, colors.deskEdge);
		const h = WD.hash(it.key);
		if (h % 3 === 0) circle(left ? x + 8 : x + it.w * T - 8, y + 10, 3.5, colors.agent[['claude', 'codex', 'opencode', 'antigravity'][h % 4]]);
		else if (h % 3 === 1) fillRR(left ? x + 4 : x + it.w * T - 14, y + 8, 10, 13, 1, colors.paper, colors.deskEdge);
	}
	function drawChair(it) {
		const cx = (it.x + 0.5) * T;
		const cy = (it.y + 0.5) * T;
		fillRR(cx - 9, cy - 7, 18, 16, 5, colors.chair);
		ctx.fillStyle = colors.fg2;
		const back = { e: [-11, -8, 4, 18], w: [7, -8, 4, 18], n: [-9, 8, 18, 4], s: [-9, -10, 18, 4] }[it.face];
		fillRR(cx + back[0], cy + back[1], back[2], back[3], 2, colors.fg2);
	}
	function drawSofa(it) {
		const x = it.x * T;
		const y = it.y * T;
		fillRR(x + 1, y + 2, it.w * T - 2, T - 4, 7, colors.sofa, colors.sofaEdge);
		ctx.fillStyle = colors.sofaEdge;
		if (it.face === 's') ctx.fillRect(x + 4, y + 2, it.w * T - 8, 7);
		else ctx.fillRect(x + 4, y + T - 9, it.w * T - 8, 7);
		for (let i = 1; i < it.w; i++) ctx.fillRect(x + i * T - 0.5, y + 9, 1, T - 18);
	}
	function drawTable(it) {
		if (it.round) {
			circle((it.x + 0.5) * T, (it.y + 0.5) * T, 11, colors.wood);
			circle((it.x + 0.5) * T, (it.y + 0.5) * T, 3, colors.paper);
			return;
		}
		fillRR(it.x * T + 8, it.y * T + 7, it.w * T - 16, T - 14, 5, colors.wood, colors.woodEdge);
		circle((it.x + it.w / 2) * T - 10, (it.y + 0.5) * T, 3.5, colors.paper);
	}
	function drawShelf(it) {
		const x = it.x * T;
		const y = it.y * T;
		fillRR(x, y + 2, it.w * T, T - 4, 2, colors.wood, colors.woodEdge);
		const tints = [colors.agent.claude, colors.agent.codex, colors.agent.opencode, colors.agent.antigravity, colors.working, colors.done, colors.needs];
		for (let i = 0, bx = x + 4; bx < x + it.w * T - 8; i++) {
			const w = 4 + (WD.hash(i) % 4);
			ctx.fillStyle = tints[WD.hash(i + 11) % tints.length];
			ctx.globalAlpha = 0.85;
			ctx.fillRect(bx, y + 7, w, T - 14);
			bx += w + 2;
		}
		ctx.globalAlpha = 1;
	}
	function drawCounter(it) {
		const x = it.x * T;
		const y = it.y * T;
		fillRR(x, y + 2, it.w * T, T - 2, 3, colors.wood, colors.woodEdge);
		ctx.fillStyle = colors.woodEdge;
		ctx.fillRect(x, y + T - 5, it.w * T, 5);
		// Coffee machine and cups.
		const mx = it.machine * T;
		fillRR(mx + 3, y + 3, T - 6, T - 9, 3, colors.screen);
		circle(mx + T - 9, y + 9, 2, colors.needs);
		fillRR(mx + 9, y + 14, 8, 6, 1, colors.paper);
		for (const k of [0, 1]) circle((it.machine + 1.6 + k * 0.5) * T, y + 14, 4, colors.paper);
	}
	function drawFridge(it) {
		fillRR(it.x * T + 3, it.y * T + 1, T - 6, T - 3, 3, colors.desk, colors.deskEdge);
		ctx.fillStyle = colors.fg3;
		ctx.fillRect(it.x * T + T - 9, it.y * T + 8, 2, 10);
	}
	function drawKiosk(it) {
		const cx = (it.x + 0.5) * T;
		const y = it.y * T;
		ctx.fillStyle = colors.shadow;
		ctx.beginPath();
		ctx.ellipse(cx, y + T - 3, 10, 3, 0, 0, Math.PI * 2);
		ctx.fill();
		fillRR(cx - 4, y + 10, 8, T - 12, 2, colors.fg3);
		fillRR(cx - 12, y - 8, 24, 20, 4, colors.screen);
		fillRR(cx - 9, y - 5, 18, 14, 2, colors.workingBg);
		text('+', cx, y + 2, { align: 'center', weight: 700, size: 14, color: colors.working });
		text(t('office.kiosk'), cx, y + T + 6, { align: 'center', size: 10, color: colors.fg3, max: 3 * T });
	}
	function drawUserDesk(it) {
		const x = it.x * T;
		const y = it.y * T;
		fillRR(x, y + 2, it.w * T, T - 2, 4, colors.wood, colors.woodEdge);
		ctx.fillStyle = colors.woodEdge;
		ctx.fillRect(x + 2, y + T - 5, it.w * T - 4, 4);
		// The user's monitor (seen from behind) and the In Review tray: one sheet per item waiting.
		fillRR(x + T - 4, y + 4, T + 8, 9, 2, colors.screen);
		const n = world.waiting;
		const tx = x + 2 * T + 4;
		fillRR(tx, y + 8, 22, 16, 2, colors.surface2, colors.deskEdge);
		for (let i = 0; i < Math.min(n, 8); i++) fillRR(tx + 3, y + 18 - i * 2.5, 16, 4, 1, colors.paper, colors.deskEdge);
		if (n) {
			circle(tx + 21, y + 4, 7, colors.needs);
			text(String(n), tx + 21, y + 4.5, { align: 'center', size: 9, weight: 700, color: colors.surface });
		}
		fillRR(x + 6, y + 14, 16, 8, 2, colors.surface2, colors.deskEdge);
	}
	function drawWhiteboard(it) {
		const p = it.pod;
		const x = it.x * T;
		const y = it.y * T;
		// The pod's partition, the whiteboard on its face and the nameplate hanging above.
		ctx.fillStyle = colors.wallTop;
		ctx.fillRect(x - 4, y + 4, it.w * T + 8, 6);
		ctx.fillStyle = colors.wall;
		ctx.fillRect(x - 4, y + 10, it.w * T + 8, 2 * T - 14);
		// UX21: whiteboard text is 11 px; the board fills the partition to make room for two rows of notes.
		fillRR(x + 4, y + 14, it.w * T - 8, 2 * T - 18, 3, colors.whiteboard, colors.deskEdge);
		const bx = x + 10;
		circle(bx + 3, y + 22, 3.5, colors.working);
		text(t('office.wbCounts', { w: p.counts.working, n: p.counts.waiting }), bx + 11, y + 22.5, { size: 11, color: colors.eye, max: it.w * T - 30 }); // dark ink: the board stays light at night
		p.backlog.forEach((c, i) => {
			const nx = bx + (i % 3) * 57;
			const ny = y + 30 + Math.floor(i / 3) * 14;
			fillRR(nx, ny, 54, 13, 1, colors.note);
			text(titleOf(c), nx + 3, ny + 7, { size: 11, color: colors.eye, max: 48 });
		});
		if (p.backlogMore) text('+' + p.backlogMore, x + it.w * T - 8, y + 22.5, { align: 'right', size: 11, weight: 600, color: colors.eye });
		const name = p.more ? `${p.name}  +${p.more}` : p.name;
		setFont(11, 600);
		const w = Math.min(it.w * T + 20, ctx.measureText(name).width + 20);
		const cx = x + (it.w * T) / 2;
		ctx.strokeStyle = colors.fg3;
		ctx.lineWidth = 1;
		ctx.beginPath();
		ctx.moveTo(cx - w / 2 + 8, y - 14);
		ctx.lineTo(cx - w / 2 + 8, y - 22);
		ctx.moveTo(cx + w / 2 - 8, y - 14);
		ctx.lineTo(cx + w / 2 - 8, y - 22);
		ctx.stroke();
		fillRR(cx - w / 2, y - 16, w, 18, 9, colors.fg);
		text(name, cx, y - 6.5, { align: 'center', size: 11, weight: 600, color: colors.bg, max: w - 14 });
	}
	function drawDoor(it) {
		const x = it.x * T;
		const y = it.y * T;
		ctx.fillStyle = colors.floor;
		ctx.fillRect(x, y, it.w * T, T);
		fillRR(x + 6, y - 12, it.w * T - 12, 16, 3, colors.woodEdge);
		ctx.fillStyle = colors.wall;
		ctx.fillRect(x - 3, y, 3, T);
		ctx.fillRect(x + it.w * T, y, 3, T);
	}

	/** The meeting room's screen (G3): the presenter's title, result, Done-when progress and changes, or "No presentation". */
	function drawScreen(it) {
		const x = it.x * T;
		const y = it.y * T;
		const w = it.w * T;
		ctx.fillStyle = colors.wallTop;
		ctx.fillRect(x, y + 4, w, 6);
		ctx.fillStyle = colors.wall;
		ctx.fillRect(x, y + 10, w, 2 * T - 12);
		const px = x + 8;
		const pw = 5 * T - 12; // the right end stays free: the presenter and the bubble stand there
		fillRR(px, y + 12, pw, 2 * T - 18, 3, colors.screen, colors.wallTop);
		const key = world.meeting.presenter;
		const c = key && world.cards.get(key);
		if (!c) {
			text(t('office.noPresentation'), px + pw / 2, y + T + 3, { align: 'center', size: 10, color: colors.fg3, max: pw - 12 });
			return;
		}
		const need = (c.needs || []).find((n) => n.kind === 'result');
		text(titleOf(c), px + 7, y + 21, { size: 10, weight: 700, color: colors.paper, max: pw - 14 });
		text('✓ ' + ((need && need.text) || c.result || ''), px + 7, y + 34, { size: 9, color: colors.paper, max: pw - 14 });
		let sx = px + 7;
		const seg = (str, color) => {
			if (!str || sx > px + pw - 12) return;
			text(str, sx, y + 47, { size: 9, weight: 600, color, max: px + pw - 7 - sx });
			setFont(9, 600);
			sx += ctx.measureText(str).width + 3;
		};
		// One light ink: the status greens and reds are too dark on the screen.
		if (c.checks && c.checks.total) seg(t('office.checks', c.checks) + (c.changes && c.changes.files ? ' ·' : ''), colors.paper);
		if (c.changes && c.changes.files) seg(`+${c.changes.add} −${c.changes.del} · ${tn('changes.files', c.changes.files)}`, colors.paper);
	}
	function drawGlass(it) {
		const x = (it.x + 0.5) * T;
		const y = it.y * T;
		ctx.globalAlpha = 0.7;
		fillRR(x - 3, y, 6, it.h * T, 2, colors.window, colors.wallTop);
		ctx.globalAlpha = 1;
	}
	function drawMeetTable(it) {
		const x = it.x * T;
		const y = it.y * T;
		fillRR(x + 5, y + 4, it.w * T - 10, it.h * T - 8, 8, colors.wood, colors.woodEdge);
		// Papers and a laptop on the table.
		fillRR(x + 12, y + 14, 12, 15, 1, colors.paper, colors.deskEdge);
		fillRR(x + it.w * T - 28, y + it.h * T - 34, 16, 11, 2, colors.screen);
		circle(x + it.w * T / 2, y + it.h * T / 2 + 6, 4, colors.paper);
	}

	const DRAW = { screen: drawScreen, glass: drawGlass, meettable: drawMeetTable, wall: drawWall, plant: drawPlant, lamp: drawLamp, chair: drawChair, sofa: drawSofa, table: drawTable, shelf: drawShelf, counter: drawCounter, fridge: drawFridge, kiosk: drawKiosk, userdesk: drawUserDesk, whiteboard: drawWhiteboard, door: drawDoor };

	function drawLabels() {
		const z = world.zones;
		const coffee = z.find((q) => q.kind === 'coffee');
		text(t('office.coffee'), (coffee.x + 1.2) * T, (coffee.y + coffee.h - 0.5) * T, { size: 10, weight: 600, color: colors.fg3 });
		const l = world.lounge;
		const more = l.more ? ' · ' + t('office.more', { n: l.more }) : '';
		text(t('office.lounge') + more, (l.x + 0.5) * T, (l.y + l.h - 0.5) * T, { size: 10, weight: 600, color: colors.fg3, max: 7.2 * T });
		const m = world.meeting;
		const mlabel = t('office.meeting') + (m.count ? ' · ' + tn('office.results', m.count) : '') + (m.more ? ` (+${m.more})` : '');
		text(mlabel, (m.x + 0.4) * T, (m.y + m.h - 0.45) * T, { size: 10, weight: 600, color: m.count ? colors.done : colors.fg3, max: (m.w - 0.6) * T });
		const r = world.reception;
		const n = world.waiting;
		text(t('office.yourDesk'), (r.x + 0.4) * T, (r.y + 0.5) * T, { size: 11, weight: 600, color: colors.fg });
		text(n ? t('office.waiting', { n }) : t('office.nobodyWaiting'), (r.x + 0.4) * T, (r.y + 1) * T, { size: 10, color: n ? colors.needs : colors.fg3, max: 5.6 * T });
		if (world.empty) {
			const a = world.podsArea;
			text(t('office.empty'), (a.x + a.w / 2) * T, (a.y + a.h / 2) * T, { align: 'center', size: 13, color: colors.fg3 });
		}
	}

	// ---------- people ----------
	/** One original top-down chibi: feet at (x, y). o: face, shirt, look (hash), frame, seated, typing, failed. */
	function drawPerson(x, y, o) {
		const skin = colors.skin[o.look % 4];
		const hair = colors.hair[(o.look >> 3) % 4];
		const shape = (o.look >> 6) % 4;
		ctx.fillStyle = colors.shadow;
		ctx.beginPath();
		ctx.ellipse(x, y, 9, 3.5, 0, 0, Math.PI * 2);
		ctx.fill();
		const lift = o.seated ? 4 : 0;
		const by = y - lift + (o.bob || 0);
		if (!o.seated) {
			// Legs: two frames while walking.
			const f = o.frame;
			const side = o.face === 'e' || o.face === 'w';
			ctx.fillStyle = colors.pants;
			if (side) {
				const s = o.walking ? (f ? 3 : -3) : 0;
				fillRR(x - 2.5 + s, by - 9, 5, 9, 2, colors.pants);
				fillRR(x - 2.5 - s, by - 9, 5, 9, 2, colors.pants);
			} else {
				fillRR(x - 5.5, by - 9 - (o.walking && f ? 2 : 0), 4.5, 9, 2, colors.pants);
				fillRR(x + 1, by - 9 - (o.walking && !f ? 2 : 0), 4.5, 9, 2, colors.pants);
			}
		}
		const slump = o.failed ? 3 : 0;
		// Body and shirt.
		fillRR(x - 7.5, by - 21 + slump, 15, 13, 5, o.shirt);
		ctx.fillStyle = colors.shadow;
		ctx.fillRect(x - 6.5, by - 12 + slump, 13, 3);
		// Hands: at the sides, or tapping a keyboard.
		const tap = o.typing ? (Math.sin(o.t * 16) > 0 ? 1.5 : -1.5) : 0;
		const hx = o.face === 'e' ? 4 : o.face === 'w' ? -4 : 0;
		if (o.typing) {
			circle(x + hx - 4, by - 15 + tap, 2.4, skin);
			circle(x + hx + 4, by - 15 - tap, 2.4, skin);
		} else {
			circle(x - 8.5, by - 13 + slump, 2.4, skin);
			circle(x + 8.5, by - 13 + slump, 2.4, skin);
		}
		// Head, hair by shape and facing, eyes.
		const hx2 = x + (o.failed ? 2 : 0);
		const hy = by - 28 + slump * 1.6;
		if (shape === 3) circle(hx2, hy - 9, 4.2, hair); // bun
		circle(hx2, hy, 8.5, skin);
		ctx.fillStyle = hair;
		ctx.beginPath();
		if (o.face === 'n') ctx.arc(hx2, hy, 8.9, Math.PI * 0.9, Math.PI * 2.1);
		else if (o.face === 'e') ctx.arc(hx2 - 1, hy - 1, 8.6, Math.PI * 0.75, Math.PI * 1.95);
		else if (o.face === 'w') ctx.arc(hx2 + 1, hy - 1, 8.6, Math.PI * 1.05, Math.PI * 2.25);
		else ctx.arc(hx2, hy - 1.5, 8.6, Math.PI * 1.02, Math.PI * 1.98);
		ctx.closePath();
		ctx.fill();
		if (o.face === 'n') circle(hx2, hy + 1, 7.5, hair);
		if (shape === 1) {
			// Bob: hair down both sides.
			if (o.face !== 'e') fillRR(hx2 - 9, hy - 3, 4, 10, 2, hair);
			if (o.face !== 'w') fillRR(hx2 + 5, hy - 3, 4, 10, 2, hair);
		} else if (shape === 2) {
			// Spikes on top.
			ctx.beginPath();
			for (const dx of [-5, 0, 5]) {
				ctx.moveTo(hx2 + dx - 3, hy - 6);
				ctx.lineTo(hx2 + dx, hy - 12.5);
				ctx.lineTo(hx2 + dx + 3, hy - 6);
			}
			ctx.fill();
		}
		if (o.face !== 'n') {
			const eyes = o.face === 's' ? [-3, 3] : o.face === 'e' ? [3.5] : [-3.5];
			for (const ex of eyes) {
				if (o.failed) {
					ctx.strokeStyle = colors.eye;
					ctx.lineWidth = 1.2;
					ctx.beginPath();
					ctx.moveTo(hx2 + ex - 1.5, hy + 1.5);
					ctx.lineTo(hx2 + ex + 1.5, hy + 1.5);
					ctx.stroke();
				} else circle(hx2 + ex, hy + 1, 1.3, colors.eye);
			}
		}
		if (o.failed) {
			circle(hx2 + 9, hy - 12, 6, colors.failed);
			text('!', hx2 + 9, hy - 11.5, { align: 'center', size: 10, weight: 700, color: colors.surface });
		}
	}

	function ellipse(x, y, rx, ry, fill, rot = 0) {
		ctx.beginPath();
		ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
		ctx.fillStyle = fill;
		ctx.fill();
	}
	/** Fills the current path in the body colour, then once more in shadow: one shade darker, from tokens only. */
	function shade(fill) {
		ctx.fillStyle = fill;
		ctx.fill();
		ctx.fillStyle = colors.shadow;
		ctx.fill();
	}
	/** A small rounded plate on a dinosaur's back or head, pointing at `ang` (radians, 0 = right, -PI/2 = up). */
	function plate(x, y, ang, size, fill) {
		const c = Math.cos(ang);
		const s = Math.sin(ang);
		ctx.beginPath();
		ctx.moveTo(x - s * size * 0.8, y + c * size * 0.8);
		ctx.quadraticCurveTo(x + c * size * 1.5, y + s * size * 1.5, x + s * size * 0.8, y - c * size * 0.8);
		ctx.closePath();
		shade(fill);
	}

	/**
	 * One original round dinosaur, the size of a person: feet at (x, y). Same options as drawPerson, plus `wag`.
	 * Big round head, short snout, small arms, back plates and a thick tail; the body takes the agent colour.
	 */
	function drawDino(x, y, o) {
		const body = o.shirt;
		const belly = colors.dinoBelly;
		ctx.fillStyle = colors.shadow;
		ctx.beginPath();
		ctx.ellipse(x, y, 10, 3.5, 0, 0, Math.PI * 2);
		ctx.fill();
		const by = y - (o.seated ? 4 : 0) + (o.bob || 0);
		const slump = o.failed ? 3 : 0;
		const hy = by - 27 + slump * 1.6;
		const wag = o.wag ? Math.sin(o.t * 7) * 2.5 : 0;
		const tap = o.typing ? (Math.sin(o.t * 16) > 0 ? 1.5 : -1.5) : 0;
		const step = o.walking ? (o.frame ? 2.5 : -2.5) : 0;
		const leg = (lx, up) => {
			rr(lx - 2.7, by - 7 - up, 5.4, 7, 2.5);
			shade(body);
		};
		ctx.save();
		ctx.translate(x, 0);
		if (o.face === 'w') ctx.scale(-1, 1); // the side view is drawn facing east
		if (o.face === 'e' || o.face === 'w') {
			// Tail behind, to the west.
			ctx.beginPath();
			ctx.moveTo(-4, by - 17 + slump);
			ctx.quadraticCurveTo(-13, by - 13, -17, by - 5 + wag);
			ctx.quadraticCurveTo(-10, by - 5, -3, by - 6);
			ctx.closePath();
			ctx.fillStyle = body;
			ctx.fill();
			if (!o.seated) {
				leg(-3 + step, 0);
				leg(3 - step, 0);
			}
			ellipse(0, by - 13 + slump, 8, 8.8, body);
			ellipse(2.6, by - 11 + slump, 4.4, 6, belly);
			for (const [px, py, ang] of [[-6.6, by - 19, -2.3], [-8.2, by - 12.5, -2.8]]) plate(px, py + slump, ang, 2.6, body);
			// Arms: tapping the keyboard at the desk, or resting.
			circle(6.5, by - 14 + slump + tap, 2.3, body);
			ctx.strokeStyle = colors.shadow;
			ctx.lineWidth = 1;
			ctx.stroke();
			plate(-5.5, hy - 5, -2.2, 2.6, body);
			plate(-1.5, hy - 8.2, -1.8, 2.4, body);
			circle(1, hy, 8.5, body);
			ellipse(7.2, hy + 2.6, 5.2, 3.9, body);
			circle(10.8, hy + 1.6, 0.8, colors.eye);
			ctx.strokeStyle = colors.eye;
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.moveTo(6.5, hy + 4.4);
			ctx.quadraticCurveTo(8.6, hy + 5.6, 10.6, hy + 4.2);
			ctx.stroke();
			if (o.failed) {
				ctx.lineWidth = 1.2;
				ctx.beginPath();
				ctx.moveTo(2.4, hy - 1);
				ctx.lineTo(5.4, hy - 1);
				ctx.stroke();
			} else {
				circle(4, hy - 1.5, 1.6, colors.eye);
				circle(4.5, hy - 2.1, 0.5, colors.surface);
			}
		} else if (o.face === 'n') {
			// From behind: plates down the back, the tail towards the viewer.
			if (!o.seated) {
				leg(-4, o.walking && o.frame ? 2 : 0);
				leg(4, o.walking && !o.frame ? 2 : 0);
			}
			ellipse(0, by - 13 + slump, 9, 9, body);
			circle(-8, by - 14 + slump, 2.3, body);
			circle(8, by - 14 + slump, 2.3, body);
			circle(0, hy, 9, body);
			for (let i = 0; i < 5; i++) plate(0, hy - 7 + i * 5.2, -Math.PI / 2, 2.4 - i * 0.15, body);
			ctx.beginPath();
			ctx.moveTo(-5, by - 9);
			ctx.quadraticCurveTo(-3 + wag, by - 1, wag * 1.4, by + 3);
			ctx.quadraticCurveTo(3 + wag, by - 1, 5, by - 9);
			ctx.closePath();
			shade(body);
		} else {
			// From the front: the tail peeks out at the side and wags.
			ctx.beginPath();
			ctx.moveTo(4, by - 15 + slump);
			ctx.quadraticCurveTo(12, by - 14, 15, by - 7 + wag);
			ctx.quadraticCurveTo(10, by - 5, 4, by - 6);
			ctx.closePath();
			shade(body);
			if (!o.seated) {
				leg(-4, o.walking && o.frame ? 2 : 0);
				leg(4, o.walking && !o.frame ? 2 : 0);
			}
			ellipse(0, by - 13 + slump, 9, 9, body);
			ellipse(0, by - 11 + slump, 5.6, 6.3, belly);
			for (const sx of o.typing ? [-3.5, 3.5] : [-8.2, 8.2]) {
				circle(sx, by - (o.typing ? 15 : 13) + slump + (o.typing ? (sx < 0 ? tap : -tap) : 0), 2.3, body);
				ctx.strokeStyle = colors.shadow;
				ctx.lineWidth = 1;
				ctx.stroke();
			}
			for (const [px, ang] of [[-4.8, -2.1], [0, -Math.PI / 2], [4.8, -1.05]]) plate(px, hy - 7.6 + (px ? 0.8 : 0), ang, 2.5, body);
			circle(0, hy, 9, body);
			ellipse(0, hy + 3.6, 5.6, 3.6, belly);
			circle(-1.7, hy + 2.7, 0.75, colors.eye);
			circle(1.7, hy + 2.7, 0.75, colors.eye);
			ctx.strokeStyle = colors.eye;
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.moveTo(-2.4, hy + 5);
			ctx.quadraticCurveTo(0, hy + 6.6, 2.4, hy + 5);
			ctx.stroke();
			for (const ex of [-3.8, 3.8]) {
				if (o.failed) {
					ctx.lineWidth = 1.2;
					ctx.beginPath();
					ctx.moveTo(ex - 1.5, hy - 1.5);
					ctx.lineTo(ex + 1.5, hy - 1.5);
					ctx.stroke();
				} else {
					circle(ex, hy - 1.6, 1.6, colors.eye);
					circle(ex + 0.5, hy - 2.2, 0.5, colors.surface);
				}
			}
		}
		ctx.restore();
		if (o.failed) {
			circle(x + 9, hy - 12, 6, colors.failed);
			text('!', x + 9, hy - 11.5, { align: 'center', size: 10, weight: 700, color: colors.surface });
		}
	}

	// ---------- pets (drawing) ----------
	/** A cat or a dog, side view facing east, feet at (0, 0). */
	function drawFurry(o) {
		const dog = o.kind === 'dog';
		const fur = o.fur;
		const light = colors.paper;
		const eye = colors.eye;
		const wag = o.still ? 0 : Math.sin(o.t * (dog ? 12 : 3)) * (dog ? 2 : 1.5);
		const head = (hx, hy, sleep) => {
			circle(hx, hy, dog ? 4.6 : 4.2, fur);
			if (dog) {
				ellipse(hx + 3.6, hy + 1, 2.9, 2.2, light);
				circle(hx + 6.2, hy + 0.4, 1.1, eye);
				ctx.beginPath();
				ctx.ellipse(hx - 1.6, hy + 0.6, 1.8, 3.6, 0.25, 0, Math.PI * 2);
				shade(fur);
			} else {
				for (const [a, b, c] of [[-3.4, -0.6, 0.8], [0.6, 3, 4]]) {
					ctx.beginPath();
					ctx.moveTo(hx + a, hy - 2.4);
					ctx.lineTo(hx + b + 0.4, hy - 7);
					ctx.lineTo(hx + c, hy - 3);
					ctx.closePath();
					ctx.fillStyle = fur;
					ctx.fill();
				}
				ellipse(hx + 3, hy + 1.2, 1.8, 1.3, light);
				circle(hx + 4.4, hy + 0.5, 0.7, eye);
			}
			if (sleep) {
				ctx.strokeStyle = eye;
				ctx.lineWidth = 1;
				ctx.beginPath();
				ctx.moveTo(hx + 1, hy - 0.8);
				ctx.lineTo(hx + 3, hy - 0.8);
				ctx.stroke();
			} else circle(hx + 1.9, hy - 1, 1, eye);
		};
		ctx.strokeStyle = fur;
		ctx.lineCap = 'round';
		ctx.lineWidth = dog ? 2.4 : 2;
		if (o.pose === 'sleep') {
			// Curled up, the tail round the front.
			ellipse(0, -4, 7, 4.5, fur);
			ctx.beginPath();
			ctx.moveTo(-6, -2);
			ctx.quadraticCurveTo(-4, 1, 3, 0);
			ctx.stroke();
			head(5, -5, true);
		} else if (o.pose === 'walk') {
			const f = o.frame ? 1.5 : -1.5;
			ctx.fillStyle = fur;
			for (const [lx, d] of [[-4.5, f], [-2.5, -f], [2.5, f], [4.5, -f]]) ctx.fillRect(lx + d - 1, -4.5, 2, 4.5);
			ctx.beginPath();
			ctx.moveTo(-6, -7);
			ctx.quadraticCurveTo(-9, -9, -10 + wag * 0.5, dog ? -11 : -13);
			ctx.stroke();
			ellipse(0, -7, 7, 4, fur);
			head(6, -11, false);
		} else {
			ctx.beginPath();
			ctx.moveTo(-4, -2);
			if (dog) ctx.quadraticCurveTo(-8, -3, -9 + wag, -8);
			else ctx.quadraticCurveTo(-10, -1, -9 + wag, -8);
			ctx.stroke();
			ellipse(-1, -6, 5, 6, fur);
			ellipse(0.8, -5, 2.4, 3.8, light);
			ctx.fillStyle = fur;
			ctx.fillRect(0.6, -3, 2, 3);
			ctx.fillRect(2.8, -3, 2, 3);
			head(2, -13.5, false);
		}
		ctx.lineCap = 'butt';
	}
	/** A small parrot, side view facing east, feet at (0, 0): wings spread and flapping in flight, folded when perched. */
	function drawParrot(o) {
		const body = colors.parrot;
		const wing = colors.parrotWing;
		ctx.beginPath();
		ctx.moveTo(-1, -4);
		ctx.lineTo(-6.5, 2.5);
		ctx.lineTo(-3.5, 3);
		ctx.lineTo(1.5, -3);
		ctx.closePath();
		ctx.fillStyle = wing;
		ctx.fill();
		ellipse(0, -6, 3.6, 5, body, -0.3);
		if (o.pose === 'fly') {
			const up = o.still ? 0.4 : Math.sin(o.t * 18);
			for (const side of [-1, 1]) {
				ctx.beginPath();
				ctx.moveTo(1, -7);
				ctx.quadraticCurveTo(-3, -8 - 9 * up * side, -8, -6 - 7 * up * side);
				ctx.lineTo(-2, -4);
				ctx.closePath();
				ctx.fillStyle = wing;
				ctx.fill();
			}
		} else ellipse(-1, -5.6, 2.2, 3.8, wing, -0.3);
		circle(1.5, -11.5, 3.3, body);
		ctx.beginPath();
		ctx.moveTo(4.2, -12.8);
		ctx.quadraticCurveTo(7.2, -12.2, 5.4, -9.4);
		ctx.lineTo(3.8, -10.6);
		ctx.closePath();
		ctx.fillStyle = colors.beak;
		ctx.fill();
		if (o.pose === 'sleep') {
			ctx.strokeStyle = colors.eye;
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.moveTo(1.8, -12.2);
			ctx.lineTo(3.4, -12.2);
			ctx.stroke();
		} else circle(2.6, -12.3, 0.95, colors.eye);
	}
	/** A pet at feet (x, y) and o.z pixels above the floor; a parrot at home sits on a stand. */
	function drawPet(x, y, o) {
		const bird = o.kind === 'parrot';
		const small = bird && o.z > 4;
		ctx.fillStyle = colors.shadow;
		ctx.beginPath();
		ctx.ellipse(x, y, small ? 3.5 : bird ? 4 : 7, small ? 1.3 : bird ? 1.5 : 2.5, 0, 0, Math.PI * 2);
		ctx.fill();
		if (o.stand) {
			ellipse(x, y - 1, 5, 2, colors.woodEdge);
			ctx.fillStyle = colors.woodEdge;
			ctx.fillRect(x - 1, y - 15, 2, 14);
			fillRR(x - 6, y - 16, 12, 2.5, 1, colors.wood);
		}
		ctx.save();
		ctx.translate(x, y - o.z);
		if (o.face === 'w') ctx.scale(-1, 1);
		if (bird) drawParrot(o);
		else drawFurry(o);
		ctx.restore();
		if (o.pose === 'sleep') {
			const k = o.still ? 0 : (o.t * 0.8) % 1;
			ctx.globalAlpha = 1 - k * 0.8;
			text('z', x + (o.face === 'w' ? -7 : 7), y - o.z - (bird ? 16 : 12) - k * 6, { size: 9, weight: 700, color: colors.fg3 });
			ctx.globalAlpha = 1;
		}
	}

	function personOpts(a, now) {
		const c = a.card;
		const still = reduce.matches;
		const g = a.goal;
		const seated = !a.moving && !!g && (g.zone === 'desk' || g.zone === 'lounge' || g.chair) && dist(a, centre(g)) < 0.05;
		const typing = seated && c.column === 'working' && !still;
		const bob = still || a.moving || typing ? 0 : Math.sin(now / 1000 * 1.6 + a.phase) * 0.7;
		const wag = !still && (seated || (c.column === 'needs' && !a.moving));
		return { face: a.face, shirt: agentColor(c), look: a.look, frame: Math.floor(a.dist * 3) % 2, walking: a.moving && !still, seated, typing, failed: !!c.failed, bob, wag, t: now / 1000 + a.phase };
	}

	/** Name tag under a character: agent initials, the session title and a status dot. Crowded tags shrink to initials. */
	function drawTag(sx, sy, c, placed, full) {
		const initials = AGENT_INITIALS[c.agent || 'claude'] || 'AG';
		setFont(10, 500);
		const title = fit(WD.clip(titleOf(c), 18), 120);
		const tw = ctx.measureText(title).width;
		let w = full ? 14 + 4 + tw + 6 + 8 + 4 : 16;
		let r = { x: sx - w / 2, y: sy + 3, w, h: 16 };
		if (full && placed.some((p) => WD.overlaps(r, p, 2))) {
			w = 16;
			full = false;
			r = { x: sx - 8, y: sy + 3, w, h: 16 };
		}
		placed.push(r);
		fillRR(r.x, r.y, r.w, r.h, 8, colors.surface, colors.border);
		const ac = agentColor(c);
		circle(r.x + 8, r.y + 8, 6.5, ac);
		circle(r.x + 8, r.y + 8, 5.2, colors.surface);
		text(initials, r.x + 8, r.y + 8.5, { align: 'center', size: 6, weight: 700, color: ac });
		if (full) {
			text(title, r.x + 18, r.y + 8.5, { size: 10, weight: 500, color: colors.fg });
			circle(r.x + r.w - 7, r.y + 8, 3, statusColor(c));
		} else circle(r.x + r.w - 2, r.y + 2, 3, statusColor(c));
	}
	function drawPlayerTag(sx, sy) {
		const label = t('office.you');
		setFont(10, 700);
		const w = ctx.measureText(label).width + 16;
		fillRR(sx - w / 2, sy + 3, w, 16, 8, colors.fg);
		text(label, sx, sy + 11.5, { align: 'center', size: 10, weight: 700, color: colors.bg });
		return { x: sx - w / 2, y: sy + 3, w, h: 16 };
	}
	function keyCap(sx, sy, label, key = 'X') {
		setFont(10, 600);
		const tw = label ? ctx.measureText(label).width + 8 : 0;
		const w = 18 + tw;
		fillRR(sx - w / 2, sy - 9, w, 18, 4, colors.surface, colors.fg3);
		text(key, sx - w / 2 + 9, sy + 0.5, { align: 'center', size: 10, weight: 700, color: colors.fg });
		if (label) text(label, sx - w / 2 + 18, sy + 0.5, { size: 10, weight: 600, color: colors.fg2 });
	}

	// ---------- bubbles ----------
	function bubbleList(now) {
		const out = [];
		for (const a of actors.values()) {
			const c = a.card;
			let b = null;
			if (a.say && now < a.say.until) b = { text: a.say.text, kind: 'msg' };
			else if (c.failed) b = { text: '! ' + WD.clip(c.failed, 38), kind: 'failed' };
			// In the meeting room only the presenter speaks; the others wait their turn in silence.
			else if (c.column === 'needs' && !a.moving && (a.key === world.meeting.presenter || !world.meeting.queue.includes(a.key))) b = { text: needsBubble(c, a.key === world.meeting.presenter), kind: 'needs' }; // the screen shows the full line
			else if (c.column === 'working' && !a.moving) b = now < a.actUntil && a.act ? { text: a.act, kind: 'info' } : { text: '', kind: 'typing' };
			if (b) out.push({ ...b, a });
		}
		return out;
	}
	const RANK = { info: 1000, typing: 2000 };
	function drawBubbles(now, tags) {
		const z = zoom();
		const items = bubbleList(now).map((b) => {
			const s = toScreen(b.a.x, b.a.y + 0.3);
			setFont(11, 500);
			const w = b.kind === 'typing' ? 26 : Math.min(240, ctx.measureText(b.text).width + 16);
			// Messages, questions and failures outrank activity lines, which outrank typing dots; then distance.
			return { ...b, id: b.a.key, ax: s.x, ay: s.y - 44 * z, w, h: 20, d: dist(b.a, player) + (RANK[b.kind] || 0) };
		});
		const byId = new Map(items.map((b) => [b.id, b]));
		// Typing dots that had to move would sit over someone else's head: they are left out instead.
		const placed = WD.placeBubbles(items, { max: 6, gap: 4, fixed: tags }).filter((r) => byId.get(r.id).kind !== 'typing' || r.ay - (r.y + r.h) <= 2);
		ctx.setTransform(devicePixelRatio || 1, 0, 0, devicePixelRatio || 1, 0, 0);
		const STYLE = {
			needs: [colors.needsBg, colors.needs, colors.needs],
			failed: [colors.failedBg, colors.failed, colors.failed],
			msg: [colors.workingBg, colors.working, colors.fg],
			info: [colors.surface, colors.border, colors.fg],
			typing: [colors.surface, colors.border, colors.fg3],
		};
		const tailX = (r) => Math.max(r.x + 8, Math.min(r.x + r.w - 8, r.ax));
		// A thin line to the head when the bubble moved up to make room; all lines first, so bubbles cover them.
		for (const r of placed) {
			if (r.ay - (r.y + r.h) <= 2) continue;
			ctx.strokeStyle = STYLE[byId.get(r.id).kind][1];
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.moveTo(tailX(r), r.y + r.h);
			ctx.lineTo(r.ax, r.ay);
			ctx.stroke();
		}
		for (const r of placed) {
			const b = byId.get(r.id);
			const style = STYLE[b.kind];
			const cx = tailX(r);
			ctx.fillStyle = style[0];
			ctx.beginPath();
			ctx.moveTo(cx - 5, r.y + r.h - 1);
			ctx.lineTo(cx + 5, r.y + r.h - 1);
			ctx.lineTo(cx, r.y + r.h + 6);
			ctx.closePath();
			ctx.fill();
			ctx.strokeStyle = style[1];
			ctx.stroke();
			fillRR(r.x, r.y, r.w, r.h, 8, style[0], style[1]);
			ctx.fillStyle = style[0];
			ctx.fillRect(cx - 4, r.y + r.h - 2, 8, 2);
			if (b.kind === 'typing') {
				for (let i = 0; i < 3; i++) {
					const up = reduce.matches ? 0 : Math.max(0, Math.sin(now / 160 - i * 0.9)) * 2.5;
					circle(r.x + 7 + i * 6, r.y + 11 - up, 2, style[2]);
				}
			} else text(b.text, r.x + 8, r.y + 10.5, { size: 11, weight: 500, color: style[2], max: r.w - 14 });
		}
	}

	// ---------- one frame ----------
	function draw(now) {
		if (!ctx || !world) return;
		const dpr = window.devicePixelRatio || 1;
		const z = zoom();
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.fillStyle = colors.bg;
		ctx.fillRect(0, 0, vp.w, vp.h);
		ctx.setTransform(dpr * z, 0, 0, dpr * z, -cam.x * dpr * z, -cam.y * dpr * z);
		const x0 = Math.floor(cam.x / T) - 1;
		const y0 = Math.floor(cam.y / T) - 1;
		const x1 = Math.ceil((cam.x + vp.w / z) / T) + 1;
		const y1 = Math.ceil((cam.y + vp.h / z) / T) + 2;
		const inView = (it) => it.x + it.w >= x0 && it.x <= x1 && it.y + it.h >= y0 - 1 && it.y <= y1;
		drawFloor(x0, y0, x1, y1);
		const working = new Set([...actors.values()].filter((a) => a.card.column === 'working' && same(a.goal, a.home) && !a.moving).map((a) => a.key));
		for (const it of world.items) {
			if (!inView(it)) continue;
			if (it.kind === 'desk') drawDesk(it, working.has(it.key));
			else if (DRAW[it.kind]) DRAW[it.kind](it);
		}
		drawLabels();
		// People, dinosaurs and pets, back to front.
		const people = [...actors.values()].map((a) => ({ a, y: a.y }));
		people.push({ a: player, y: player.y });
		const pets = petList(now);
		const ents = [...people, ...pets.map((p) => ({ pet: p, y: p.y }))].sort((p, q) => p.y - q.y);
		hits = [];
		for (const { a, pet } of ents) {
			if (pet) {
				if (pet.x >= x0 - 1 && pet.x <= x1 + 1 && pet.y >= y0 - 1 && pet.y <= y1 + 1) drawPet(pet.x * T, pet.y * T + 10, pet);
				continue;
			}
			if (a.x < x0 - 1 || a.x > x1 + 1 || a.y < y0 - 1 || a.y > y1 + 1) continue;
			const fx = a.x * T;
			const fy = a.y * T + 12;
			if (a === player) {
				drawPerson(fx, fy, { face: player.face, shirt: colors.fg, look: 1 + (2 << 3) + (0 << 6), frame: Math.floor(player.dist * 3) % 2, walking: player.moving && !reduce.matches, seated: playerSeated(), t: now / 1000 });
				continue;
			}
			const o = personOpts(a, now);
			ctx.globalAlpha = a.card.column === 'done' ? 0.5 : a.card.archived ? 0.65 : 1;
			(a.cast === 'dino' ? drawDino : drawPerson)(fx, fy, o);
			ctx.globalAlpha = 1;
			hits.push({ key: a.key, x: fx - 12, y: fy - 42, w: 24, h: 46, depth: a.y });
		}
		// Tags, bubbles and key hints in screen space, so they stay readable at every zoom.
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		const placed = [];
		const ps = toScreen(player.x, player.y + 0.4);
		placed.push(drawPlayerTag(ps.x, ps.y));
		const target = peek && peek.type === 'card' ? peek.key : null;
		for (const { a } of [...people].filter((p) => p.a !== player).sort((p, q) => dist(p.a, player) - dist(q.a, player))) {
			const s = toScreen(a.x, a.y + 0.4);
			if (s.x < -80 || s.y < -40 || s.x > vp.w + 80 || s.y > vp.h + 40) continue;
			ctx.globalAlpha = a.card.column === 'done' ? 0.7 : 1;
			drawTag(s.x, s.y, a.card, placed, true);
			ctx.globalAlpha = 1;
		}
		drawBubbles(now, placed);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		if (target && actors.get(target)) {
			const a = actors.get(target);
			const s = toScreen(a.x, a.y);
			keyCap(s.x + 18 * z, s.y - 30 * z, '');
		} else if (peek && peek.type === 'obj') {
			const o = peek.obj;
			const s = toScreen(o.x, o.kind === 'board' ? o.y - 0.9 : o.kind === 'screen' ? o.y - 1.45 : o.y - 1);
			if (o.kind !== 'screen' || world.meeting.presenter) keyCap(s.x, s.y, objAction(o), o.kind === 'screen' ? 'E' : 'X');
		}
		// The pet hint: E takes, puts down, gives back or gives away a pet. A carried pet's hint sits on the pet.
		const ea = eAction();
		const onPet = ea && (ea.kind === 'drop' || ea.kind === 'give');
		if (ea && ea.kind !== 'result' && !(onPet && player.moving)) {
			const s = toScreen(ea.at.x + (onPet ? 0 : 0.5), ea.at.y + (onPet ? 0 : 0.5));
			keyCap(s.x, s.y - 30 * z, eLabel(ea), 'E');
		}
		const sig = ea ? ea.kind + (ea.to || '') : '';
		if (sig !== eSig) {
			eSig = sig;
			if (ea && ea.kind !== 'result') el.live.textContent = 'E: ' + eLabel(ea);
		}
	}

	function step(now) {
		raf = 0;
		if (!shown || document.hidden || !world) return;
		const dt = Math.min(0.1, (now - (last || now)) / 1000);
		last = now;
		stepPlayer(dt);
		if (player.moving || keys.size) stillSince = now;
		for (const a of actors.values()) stepActor(a, dt, a.fast ? RUN_SPEED : NPC_SPEED);
		stepTrips(now);
		stepPets(dt, now);
		stepCamera(dt);
		updatePeek();
		draw(now);
		updateEdge();
		if (now - lastMap > 150) {
			lastMap = now;
			drawMap();
		}
		// With reduced motion the loop runs only while the user moves; a slow timer covers bubble timeouts.
		const busy = keys.size || player.path.length || [...actors.values(), ...followers.values()].some((a) => a.path && a.path.length);
		if (!reduce.matches || busy) raf = requestAnimationFrame(step);
	}
	const kick = () => {
		if (shown && !raf && !document.hidden) {
			last = 0;
			raf = requestAnimationFrame(step);
		}
	};

	// ---------- peek: what the player is near ----------
	function objAction(o) {
		return t(o.kind === 'desk' ? 'office.deskAct' : o.kind === 'kiosk' ? 'office.kioskAct' : o.kind === 'screen' ? 'office.screenAct' : 'office.boardAct');
	}
	function nearest() {
		let best = null;
		for (const a of actors.values()) {
			const d = dist(a, player);
			if (d <= NEAR && (!best || d < best.d)) best = { type: 'card', key: a.key, d };
		}
		for (const o of world.objects) {
			const d = dist(o, player);
			// A character wins a tie with furniture.
			if (d <= NEAR && (!best || d < best.d - 0.25)) best = { type: 'obj', obj: o, d };
		}
		return best;
	}
	const peekId = (p) => (!p ? '' : p.type === 'card' ? 'card:' + p.key : `obj:${p.obj.kind}:${p.obj.pod ? p.obj.pod.key : ''}`);
	function updatePeek() {
		const n = nearest();
		const id = peekId(n);
		if (dismissed && id !== dismissed) dismissed = null;
		const want = id && id !== dismissed ? n : null;
		if (peekId(want) !== peekId(peek)) {
			peek = want;
			renderPeek(true);
		}
	}
	function renderPeek(announce) {
		const box = el.peek;
		if (!peek) {
			box.hidden = true;
			peekSig = '';
			return;
		}
		let html = '';
		let say = '';
		if (peek.type === 'card') {
			const c = cardByKey(peek.key) || (world.cards.get(peek.key) || null);
			if (!c) {
				peek = null;
				box.hidden = true;
				return;
			}
			const doing = (c.spec && c.spec.doing) || c.lastPrompt || c.intent;
			const need = c.column === 'needs' && c.needs && c.needs[0];
			const where = [c.repoName || base(c.cwd), c.branch && c.branch !== 'HEAD' ? c.branch : ''].filter(Boolean).join(' · ');
			const counts = [c.progress && t('card.tasks', c.progress), c.checks && t('office.checks', c.checks)].filter(Boolean).join(' · ');
			const btn = (act, key, label) => `<button type="button" class="btn small" data-act="${act}"><kbd>${key}</kbd>${esc(label)}</button>`;
			const acts = [btn('term', 'X', t('drawer.openTerminal')), btn('info', 'I', t('office.keyDetails'))];
			const review = reviewAction(c);
			if (review) acts.push(btn('done', 'R', t(review === 'answer' ? 'review.answer' : 'review.done')));
			if (canConverse(c)) acts.push(btn('msg', 'M', t('office.keyMessage')));
			html = `<div class="office-peek-head">${avatarHtml(c, 28, { you: c.column === 'needs' })}<div><div class="office-peek-title" title="${esc(titleOf(c))}">${esc(titleOf(c))}</div><div class="office-peek-sub">${esc(agentLabel(c.agent || 'claude'))} ${stateChip(c)}</div></div></div>
				${where ? `<div class="muted small mono">${esc(where)}</div>` : ''}
				${doing ? `<div><div class="office-peek-h">${esc(t('drawer.doing'))}</div><div class="small">${esc(WD.clip(doing, 160))}</div></div>` : ''}
				${need ? `<div class="card-needs">${esc(needsLabel(need.kind))} · ${esc(needText(need))}</div>` : c.result ? `<div class="card-result">${esc(c.result)}</div>` : ''}
				${c.failed ? `<div><span class="chip failed">${esc(WD.clip(c.failed, 80))}</span></div>` : ''}
				${c.lastText ? `<div><div class="office-peek-h">${esc(t('drawer.lastReply'))}</div><div class="office-peek-last">${esc(c.lastText.trim().slice(-600))}</div></div>` : ''}
				${counts ? `<div class="muted small">${esc(counts)}</div>` : ''}
				<div class="office-peek-acts">${acts.join('')}</div>`;
			say = `${titleOf(c)} · ${agentLabel(c.agent || 'claude')} · ${stateText(c)}`;
		} else {
			const o = peek.obj;
			const presenter = o.kind === 'screen' && world.meeting.presenter && world.cards.get(world.meeting.presenter);
			const title = o.kind === 'desk' ? t('office.yourDesk') : o.kind === 'kiosk' ? t('office.kioskTitle') : o.kind === 'screen' ? t('office.meeting') : o.pod.name;
			const sub =
				o.kind === 'desk'
					? world.waiting
						? t('office.waiting', { n: world.waiting })
						: t('office.nobodyWaiting')
					: o.kind === 'board'
						? t('office.wbCounts', { w: o.pod.counts.working, n: o.pod.counts.waiting })
						: o.kind === 'screen'
							? presenter
								? `${titleOf(presenter)} · ${tn('office.results', world.meeting.count)}`
								: t('office.noPresentation')
							: '';
			const key = o.kind === 'screen' ? 'E' : 'X';
			const button = o.kind !== 'screen' || presenter ? `<div class="office-peek-acts"><button type="button" class="btn small" data-act="obj"><kbd>${key}</kbd>${esc(objAction(o))}</button></div>` : '';
			html = `<div><div class="office-peek-title">${esc(title)}</div>${sub ? `<div class="muted small">${esc(sub)}</div>` : ''}</div>${button}`;
			say = `${title}${sub ? ' · ' + sub : ''}`;
		}
		if (html !== peekSig) {
			box.innerHTML = html;
			peekSig = html;
		}
		box.hidden = false;
		if (announce) el.live.textContent = t('office.near', { what: say });
	}
	function act(name) {
		if (!peek) return false;
		if (peek.type === 'obj') {
			if (name !== 'obj' && name !== 'term') return false;
			const o = peek.obj;
			if (o.kind === 'desk') {
				if (document.getElementById('inbox').hidden) document.getElementById('btnInbox').click();
			} else if (o.kind === 'screen') {
				if (!world.meeting.presenter) return false;
				openDetails(world.meeting.presenter, 'overview');
			} else if (o.kind === 'kiosk') document.getElementById('btnNew').click();
			else showRepoOnBoard(o.pod.key);
			return true;
		}
		const c = cardByKey(peek.key);
		if (!c) return false;
		if (name === 'term') openCardPane(c.key);
		else if (name === 'info') openDetails(c.key);
		else if (name === 'done' && reviewAction(c)) reviewMain(c.key);
		else if (name === 'msg' && canConverse(c)) openConverse(c.key);
		else return false;
		return true;
	}
	/** The whiteboard's action: the board view with the repository filter set to this pod. */
	function showRepoOnBoard(repo) {
		setMainView('board');
		if (!boardRepos().some((r) => r.label === repo)) return;
		setRepoFilter([repo]);
	}

	// ---------- HUD ----------
	function renderCounts() {
		const n = (col) => cards.filter((c) => c.column === col).length;
		el.counts.innerHTML = `<span class="chip working">${esc(t('office.countWorking', { n: n('working') }))}</span><span class="chip needs">${esc(t('office.countWaiting', { n: n('needs') }))}</span><span class="chip">${esc(t('office.countIdle', { n: n('idle') }))}</span>`;
	}
	function renderHelp() {
		const focused = document.activeElement === wrap;
		el.help.textContent = t(focused ? 'office.help' : 'office.focusHint');
	}
	function renderZoom() {
		el.zoom.textContent = Math.round(zoom() * 100) + '%';
		el.zoomOut.disabled = zoomAt === 0;
		el.zoomIn.disabled = zoomAt === ZOOMS.length - 1;
	}
	function setZoom(d) {
		zoomAt = Math.max(0, Math.min(ZOOMS.length - 1, zoomAt + d));
		store.set('cb_office_zoom', zoom());
		zoomPicked = true;
		renderZoom();
		camJump = true;
		kick();
	}
	const MAP_W = 180;
	function mapScale() {
		return Math.min(MAP_W / world.cols, 120 / world.rows);
	}
	function sizeMap() {
		const s = mapScale();
		const dpr = window.devicePixelRatio || 1;
		const w = Math.round(world.cols * s);
		const h = Math.round(world.rows * s);
		const c = el.map;
		if (c.width !== w * dpr || c.height !== h * dpr) {
			c.width = w * dpr;
			c.height = h * dpr;
			c.style.width = w + 'px';
			c.style.height = h + 'px';
		}
	}
	function drawMap() {
		if (!mapCtx || !world) return;
		const s = mapScale();
		const dpr = window.devicePixelRatio || 1;
		const m = mapCtx;
		m.setTransform(dpr, 0, 0, dpr, 0, 0);
		m.fillStyle = colors.floor;
		m.fillRect(0, 0, world.cols * s, world.rows * s);
		for (const z of world.zones) {
			m.fillStyle = z.kind === 'pod' ? colors.carpet[z.tint] : z.kind === 'lounge' ? colors.lounge : z.kind === 'reception' ? colors.reception : z.kind === 'meeting' ? colors.meeting : colors.coffee;
			m.fillRect(z.x * s, z.y * s, z.w * s, z.h * s);
		}
		m.fillStyle = colors.wallTop;
		for (let y = 0; y < world.rows; y++) for (let x = 0; x < world.cols; x++) if (world.solid[y * world.cols + x]) m.fillRect(x * s, y * s, s, s);
		for (const a of actors.values()) {
			m.beginPath();
			m.arc(a.x * s, a.y * s, 2.4, 0, Math.PI * 2);
			m.fillStyle = a.card.column === 'done' ? colors.fg3 : agentColor(a.card);
			m.fill();
		}
		m.beginPath();
		m.arc(player.x * s, player.y * s, 3.6, 0, Math.PI * 2);
		m.strokeStyle = colors.fg;
		m.lineWidth = 2;
		m.stroke();
		const z = zoom();
		m.strokeStyle = colors.fg3;
		m.lineWidth = 1;
		m.strokeRect((cam.x / T) * s + 0.5, (cam.y / T) * s + 0.5, (vp.w / z / T) * s, (vp.h / z / T) * s);
	}
	let edgeSig = '';
	/** An arrow at the screen edge towards the user's desk while visitors wait there and it is off-screen. */
	function updateEdge() {
		const n = world.waiting;
		const d = toScreen(world.start.x + 0.5, world.start.y - 0.5);
		const pad = 28;
		const on = d.x > 0 && d.y > 0 && d.x < vp.w && d.y < vp.h;
		if (!n || on) {
			if (!el.edge.hidden) el.edge.hidden = true;
			edgeSig = '';
			return;
		}
		const cx = vp.w / 2;
		const cy = vp.h / 2;
		const dx = d.x - cx;
		const dy = d.y - cy;
		const k = Math.min((cx - pad) / Math.abs(dx || 1e-6), (cy - pad) / Math.abs(dy || 1e-6));
		const x = Math.round(cx + dx * k);
		const y = Math.round(Math.min(vp.h - 2 * pad, cy + dy * k)); // above the help line
		const ang = Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
		const sig = `${x},${y},${ang},${n},${LANG}`;
		if (sig === edgeSig) return;
		edgeSig = sig;
		el.edge.hidden = false;
		el.edge.style.left = x + 'px';
		el.edge.style.top = y + 'px';
		el.edge.innerHTML = `<span class="arrow" style="transform:rotate(${ang}deg)" aria-hidden="true">➜</span>${n}`;
		el.edge.title = t('office.edge', { n });
		el.edge.setAttribute('aria-label', t('office.edge', { n }));
	}

	// ---------- data and size ----------
	function resize() {
		if (!canvas) return;
		const dpr = window.devicePixelRatio || 1;
		vp = { w: wrap.clientWidth, h: wrap.clientHeight };
		canvas.width = Math.round(vp.w * dpr);
		canvas.height = Math.round(vp.h * dpr);
		canvas.style.width = vp.w + 'px';
		canvas.style.height = vp.h + 'px';
		camJump = true;
	}

	/** Called by the board after each render: the same cards, filters included. */
	function update(list_) {
		if (!shown) return;
		const now = performance.now();
		cards = list_;
		readColors();
		const first = !world;
		world = WD.buildWorld(cards, { repoKey: repoNameOf, otherName: t('office.other') });
		syncActors(now);
		syncMessages(now);
		syncPets();
		// Until the user moves, the player stays at the desk: the first world may be built before the board loads.
		if (first || (!player.touched && !same(tileOf(player), world.start))) placePlayer();
		else if (WD.isSolid(world, Math.floor(player.x), Math.floor(player.y))) {
			const to = WD.nearestOpen(world, player.x, player.y);
			if (to) Object.assign(player, centre(to), { path: [] });
		}
		sizeMap();
		// The first world may be built before the board loads: fit again when the floor or the view changes size.
		const fitKey = [world.cols, world.rows, wrap.clientWidth, wrap.clientHeight].join('x');
		if (!zoomPicked && wrap.clientWidth && fitKey !== lastFit) {
			lastFit = fitKey;
			zoomAt = WD.fitZoom(world.cols, world.rows, wrap.clientWidth, wrap.clientHeight, ZOOMS);
			camJump = true;
		}
		renderList();
		renderCounts();
		renderHelp();
		renderZoom();
		if (peek) renderPeek(false);
		if (!vp.w || vp.w !== wrap.clientWidth || vp.h !== wrap.clientHeight) resize();
		if (reduce.matches) {
			stepCamera(0);
			draw(now);
			drawMap();
			updateEdge();
		}
		kick();
	}

	function renderList() {
		const rows = cards
			.filter((c) => c.column !== 'backlog')
			.map((c) => `<li><button type="button" data-key="${esc(c.key)}">${esc(`${agentLabel(c.agent || 'claude')} · ${titleOf(c)} · ${t('col.' + c.column)} · ${repoNameOf(c)}`)}</button></li>`);
		list.innerHTML = rows.join('');
	}

	// ---------- input ----------
	function hitAt(e) {
		const r = canvas.getBoundingClientRect();
		const p = toWorld(e.clientX - r.left, e.clientY - r.top);
		const wx = p.x * T;
		const wy = p.y * T;
		let best = null;
		for (const h of hits) if (wx >= h.x && wx <= h.x + h.w && wy >= h.y && wy <= h.y + h.h && (!best || h.depth > best.depth)) best = h;
		return { key: best && best.key, tile: p };
	}
	/** Tab and Shift+Tab: the next character, nearest first. False when the list is done, so focus can leave. */
	function cycle(back) {
		if (!tabList) {
			tabList = [...actors.values()].sort((a, b) => dist(a, player) - dist(b, player)).map((a) => a.key);
			tabAt = back ? tabList.length : -1;
		}
		tabAt += back ? -1 : 1;
		if (tabAt < 0 || tabAt >= tabList.length) {
			tabList = null;
			return false;
		}
		const a = actors.get(tabList[tabAt]);
		if (a) goToActor(a);
		return true;
	}

	function onKey(e) {
		if (e.target !== wrap || e.ctrlKey || e.metaKey || e.altKey) return;
		const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
		if (k === 'Shift') keys.add('shift');
		if (DIRS[k]) {
			e.preventDefault();
			keys.add(DIRS[k]);
			player.touched = true;
			if (e.shiftKey) keys.add('shift');
			tabList = null;
			pendingPeek = null;
			kick();
			return;
		}
		if (k === 'Tab') {
			if (cycle(e.shiftKey)) e.preventDefault();
			return;
		}
		if (k === 'Escape' && peek) {
			e.preventDefault();
			dismissed = peekId(peek);
			peek = null;
			renderPeek(false);
			return;
		}
		if (k === 'e') {
			if (doE()) e.preventDefault();
			return;
		}
		const map = { x: 'term', i: 'info', r: 'done', m: 'msg' };
		if (map[k] && act(map[k])) e.preventDefault();
	}
	function onKeyUp(e) {
		const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
		if (k === 'Shift') keys.delete('shift');
		if (DIRS[k]) keys.delete(DIRS[k]);
	}

	function init() {
		wrap = document.getElementById('office');
		canvas = wrap.querySelector(':scope > canvas');
		ctx = canvas.getContext('2d');
		list = wrap.querySelector('.office-list');
		el = {
			counts: document.getElementById('officeCounts'),
			map: document.getElementById('officeMap'),
			zoom: document.getElementById('officeZoom'),
			zoomIn: document.getElementById('officeZoomIn'),
			zoomOut: document.getElementById('officeZoomOut'),
			center: document.getElementById('officeCenter'),
			help: document.getElementById('officeHelp'),
			peek: document.getElementById('officePeek'),
			edge: document.getElementById('officeEdge'),
			live: document.getElementById('officeLive'),
		};
		mapCtx = el.map.getContext('2d');
		wrap.addEventListener('keydown', onKey);
		wrap.addEventListener('keyup', onKeyUp);
		wrap.addEventListener('focus', renderHelp);
		wrap.addEventListener('blur', () => {
			keys.clear();
			renderHelp();
		});
		canvas.addEventListener('mousedown', (e) => {
			e.preventDefault(); // keep the focus on the office, not on the canvas
			wrap.focus({ preventScroll: true });
		});
		canvas.addEventListener('click', (e) => {
			if (!world) return;
			const h = hitAt(e);
			tabList = null;
			if (h.key && actors.get(h.key)) return goToActor(actors.get(h.key));
			pendingPeek = null;
			dismissed = null;
			goTo({ x: Math.floor(h.tile.x), y: Math.floor(h.tile.y) });
		});
		canvas.addEventListener('dblclick', (e) => {
			const h = hitAt(e);
			if (h.key) openCardPane(h.key);
		});
		canvas.addEventListener('mousemove', (e) => {
			canvas.style.cursor = hitAt(e).key ? 'pointer' : '';
		});
		el.map.addEventListener('click', (e) => {
			const r = el.map.getBoundingClientRect();
			const s = mapScale();
			goTo({ x: Math.floor((e.clientX - r.left) / s), y: Math.floor((e.clientY - r.top) / s) }, true);
			wrap.focus({ preventScroll: true });
		});
		el.pet = document.getElementById('officePet');
		el.pet.value = WD.PETS.includes(myPetKind) ? myPetKind : 'none';
		el.pet.addEventListener('change', () => {
			myPetKind = el.pet.value;
			store.set('cb_office_pet', myPetKind);
			if (world) syncPets();
			kick();
		});
		el.zoomIn.addEventListener('click', () => setZoom(1));
		el.zoomOut.addEventListener('click', () => setZoom(-1));
		el.center.addEventListener('click', () => {
			camJump = true;
			wrap.focus({ preventScroll: true });
			kick();
		});
		el.edge.addEventListener('click', () => {
			goTo(world.start, true);
			wrap.focus({ preventScroll: true });
		});
		el.peek.addEventListener('click', (e) => {
			const b = e.target.closest('[data-act]');
			if (b) act(b.dataset.act);
		});
		list.addEventListener('click', (e) => {
			const b = e.target.closest('[data-key]');
			if (!b) return;
			if (e.altKey) openDetails(b.dataset.key);
			else openCardPane(b.dataset.key);
		});
		if (window.ResizeObserver) new ResizeObserver(() => shown && (resize(), update(visibleCards()))).observe(wrap);
		else window.addEventListener('resize', () => shown && (resize(), update(visibleCards())));
		document.addEventListener('visibilitychange', kick);
		reduce.addEventListener('change', () => shown && update(visibleCards()));
		// UX25: the Theme setting or the OS theme changed; update() reads the tokens again.
		window.addEventListener('themechange', () => shown && update(visibleCards()));
	}

	/** Shows or hides the office; the board columns hide while it shows. The player starts at the user's desk. */
	function show(on) {
		shown = on;
		wrap.hidden = !on;
		document.getElementById('board').hidden = on;
		clearInterval(slowTimer);
		slowTimer = 0;
		if (on) {
			world = null;
			actors.clear();
			followers.clear();
			peek = null;
			dismissed = null;
			keys.clear();
			resize();
			update(visibleCards());
			// Reduced motion draws on change only; this redraw ends bubbles that time out.
			slowTimer = setInterval(() => reduce.matches && shown && !document.hidden && update(visibleCards()), 1000);
		} else {
			if (raf) cancelAnimationFrame(raf);
			raf = 0;
			el.peek.hidden = true;
			el.edge.hidden = true;
		}
	}

	return {
		init,
		show,
		update,
		get shown() {
			return shown;
		},
	};
})();

// The Board / Office switch in the top bar; the choice is kept per browser under its own key.
// Before G2 the switch was `setView` and used 'cb_view', which app.js also declares (Settings → View): the later
// declaration replaced app.js's function and the two values overwrote each other.
Office.init();
function setMainView(v) {
	document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
	store.set('cb_main_view', v);
	Office.show(v === 'office');
	if (v === 'office') document.getElementById('office').focus({ preventScroll: true });
}
(() => {
	const old = store.get('cb_view', null);
	if (typeof old !== 'string') return;
	if (!store.get('cb_main_view', null)) store.set('cb_main_view', old);
	for (const k of Object.keys(view)) if (/^\d+$/.test(k)) delete view[k];
	store.set('cb_view', { changes: view.changes, numbers: view.numbers });
})();
document.getElementById('viewSeg').addEventListener('click', (e) => {
	const b = e.target.closest('[data-view]');
	if (b) setMainView(b.dataset.view);
});
setMainView(store.get('cb_main_view', 'board') === 'office' ? 'office' : 'board');
