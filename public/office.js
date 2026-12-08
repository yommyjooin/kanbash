// Office view (plan multi-agent Phase G): the same cards as the board, drawn as a small office. One room per
// repository; each session is a character at a desk. In Progress types, Idle rests, In Review walks to the user's desk
// and leaves its item there, Done sits in the lounge. Original flat art drawn in code: no image files, no network,
// no sound. "Reduce motion" draws a still map. Loaded after app.js and uses its globals (board data, t, panes).
'use strict';

const Office = (() => {
	const ROOM_W = 300;
	const DESK_COLS = 3;
	const DESK_W = 92;
	const DESK_H = 96;
	const ROOM_HEAD = 34;
	const GAP = 20;
	const SPOT_W = 104; // room per visitor at the user's desk
	const SPOT_H = 58;
	const LOUNGE_MAX = 16;
	const SPEED = 90; // px per second
	const reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false, addEventListener() {} };

	let canvas = null;
	let ctx = null;
	let wrap = null;
	let list = null; // keyboard and screen-reader list of the same sessions
	let tip = null;
	let shown = false;
	let raf = 0;
	let last = 0;
	let size = { w: 0, h: 0 };
	let colors = {};
	const actors = new Map(); // card key -> { x, y, tx, ty, phase, card, home, visiting }
	let scene = { rooms: [], front: null, lounge: null, spots: [], hits: [] };

	// ---------- colours: the board's tokens, plus one colour per agent ----------
	function readColors() {
		const cs = getComputedStyle(document.documentElement);
		const v = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
		colors = {
			bg: v('--bg', '#f6f6f5'),
			surface: v('--surface', '#fff'),
			surface2: v('--surface-2', '#f0f0ee'),
			border: v('--border', '#e2e2df'),
			fg: v('--fg', '#18181b'),
			fg2: v('--fg-2', '#52525b'),
			fg3: v('--fg-3', '#8a8a93'),
			working: v('--working', '#2563eb'),
			needs: v('--needs', '#b45309'),
			needsBg: v('--needs-bg', '#fff6e6'),
			done: v('--done', '#15803d'),
			failed: v('--failed', '#b91c1c'),
			agent: {
				claude: v('--agent-claude', '#c2410c'),
				codex: v('--agent-codex', '#0f766e'),
				opencode: v('--agent-opencode', '#6d28d9'),
				antigravity: v('--agent-antigravity', '#be185d'),
			},
		};
	}
	const agentColor = (c) => colors.agent[c.agent || 'claude'] || colors.fg2;

	// ---------- layout ----------
	const repoOf = (c) => c.repoName || (c.cwd ? c.cwd.split(/[\\/]/).filter(Boolean).pop() : null) || '—';

	function layout(cards) {
		const W = Math.max(wrap.clientWidth, ROOM_W + 2 * GAP);
		const inPlay = cards.filter((c) => c.column === 'working' || c.column === 'needs' || c.column === 'idle');
		const done = cards.filter((c) => c.column === 'done').slice(0, LOUNGE_MAX);
		const rooms = new Map();
		for (const c of inPlay) {
			const k = repoOf(c);
			if (!rooms.has(k)) rooms.set(k, []);
			rooms.get(k).push(c);
		}
		const out = { rooms: [], front: null, lounge: null, spots: [], hits: [] };
		// The user's desk strip grows with the number of visitors; spots run left to right beside the desk.
		const visitors = cards.filter((c) => c.column === 'needs').length;
		const perSpotRow = Math.max(1, Math.floor((W - 2 * GAP - 200) / SPOT_W));
		const spotRows = Math.max(1, Math.ceil(visitors / perSpotRow));
		out.front = { x: GAP, y: GAP, w: W - 2 * GAP, h: 70 + spotRows * SPOT_H };
		for (let i = 0; i < visitors; i++) out.spots.push({ x: out.front.x + 200 + (i % perSpotRow) * SPOT_W, y: out.front.y + 62 + Math.floor(i / perSpotRow) * SPOT_H });
		const perRow = Math.max(1, Math.floor((W - GAP) / (ROOM_W + GAP)));
		let x = GAP;
		let y = out.front.y + out.front.h + GAP;
		let rowH = 0;
		let col = 0;
		for (const [name, list] of [...rooms].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
			const rows = Math.ceil(list.length / DESK_COLS);
			const h = ROOM_HEAD + rows * DESK_H + 12;
			if (col === perRow) {
				col = 0;
				x = GAP;
				y += rowH + GAP;
				rowH = 0;
			}
			const room = { name, x, y, w: ROOM_W, h, desks: [] };
			list.sort((a, b) => String(a.startedAt || a.updatedAt).localeCompare(String(b.startedAt || b.updatedAt)));
			list.forEach((c, i) => {
				const dx = x + 14 + (i % DESK_COLS) * DESK_W;
				const dy = y + ROOM_HEAD + Math.floor(i / DESK_COLS) * DESK_H;
				room.desks.push({ card: c, x: dx, y: dy, seat: { x: dx + DESK_W / 2 - 6, y: dy + 58 } });
			});
			out.rooms.push(room);
			rowH = Math.max(rowH, h);
			x += ROOM_W + GAP;
			col++;
		}
		const roomsBottom = out.rooms.length ? y + rowH + GAP : y;
		const lr = Math.max(1, Math.ceil(done.length / 8));
		out.lounge = { x: GAP, y: roomsBottom, w: Math.min(W - 2 * GAP, 8 * 64 + 40), h: 44 + lr * 54, seats: [] };
		done.forEach((c, i) => out.lounge.seats.push({ card: c, x: out.lounge.x + 36 + (i % 8) * 64, y: out.lounge.y + 62 + Math.floor(i / 8) * 54 }));
		out.height = out.lounge.y + (done.length ? out.lounge.h : 0) + GAP;
		out.width = W;
		return out;
	}

	/** Where each card's character should be: its desk, a visiting spot at the user's desk, or a lounge seat. */
	function place() {
		const seen = new Set();
		let spot = 0;
		const target = (c, home) => {
			seen.add(c.key);
			let a = actors.get(c.key);
			const visit = c.column === 'needs' && spot < scene.spots.length ? scene.spots[spot++] : null;
			const to = visit || home;
			if (!a) {
				// A new character appears at its desk; one that is new and already In Review starts there and walks over.
				a = { x: home.x, y: home.y, tx: to.x, ty: to.y, phase: Math.random() * 6 };
				actors.set(c.key, a);
			}
			Object.assign(a, { card: c, home, tx: to.x, ty: to.y, visiting: !!visit });
			if (reduce.matches) Object.assign(a, { x: a.tx, y: a.ty });
		};
		for (const r of scene.rooms) for (const d of r.desks) target(d.card, d.seat);
		for (const s of scene.lounge.seats) target(s.card, { x: s.x, y: s.y });
		for (const k of [...actors.keys()]) if (!seen.has(k)) actors.delete(k);
	}

	// ---------- drawing ----------
	function roundRect(x, y, w, h, r) {
		ctx.beginPath();
		ctx.moveTo(x + r, y);
		ctx.arcTo(x + w, y, x + w, y + h, r);
		ctx.arcTo(x + w, y + h, x, y + h, r);
		ctx.arcTo(x, y + h, x, y, r);
		ctx.arcTo(x, y, x + w, y, r);
		ctx.closePath();
	}
	function text(s, x, y, o = {}) {
		ctx.font = `${o.weight || 400} ${o.size || 11}px -apple-system, BlinkMacSystemFont, 'Pretendard', 'Apple SD Gothic Neo', system-ui, sans-serif`;
		ctx.fillStyle = o.color || colors.fg2;
		ctx.textAlign = o.align || 'left';
		ctx.textBaseline = 'middle';
		let str = String(s);
		const max = o.max || 0;
		if (max) while (str.length > 1 && ctx.measureText(str).width > max) str = str.slice(0, -2) + '…';
		ctx.fillText(str, x, y);
	}

	function drawFront(f) {
		roundRect(f.x, f.y, f.w, f.h, 10);
		ctx.fillStyle = colors.surface;
		ctx.fill();
		ctx.strokeStyle = colors.border;
		ctx.stroke();
		text(t('office.yourDesk'), f.x + 14, f.y + 18, { weight: 600, color: colors.fg });
		const n = (board.cards || []).filter((c) => c.column === 'needs').length;
		text(n ? t('office.waiting', { n }) : t('office.nobodyWaiting'), f.x + 14, f.y + 36, { size: 11, color: n ? colors.needs : colors.fg3 });
		// The user's desk: a wide table with a laptop and an inbox tray.
		const dx = f.x + 30;
		const dy = f.y + 52;
		roundRect(dx, dy, 110, 46, 6);
		ctx.fillStyle = colors.surface2;
		ctx.fill();
		ctx.strokeStyle = colors.border;
		ctx.stroke();
		roundRect(dx + 14, dy + 10, 40, 24, 3);
		ctx.fillStyle = colors.fg3;
		ctx.fill();
		roundRect(dx + 66, dy + 14, 30, 18, 3);
		ctx.fillStyle = n ? colors.needsBg : colors.surface;
		ctx.fill();
		ctx.strokeStyle = n ? colors.needs : colors.border;
		ctx.stroke();
		if (n) text(String(n), dx + 81, dy + 23, { align: 'center', weight: 700, size: 11, color: colors.needs });
	}

	function drawRoom(r) {
		roundRect(r.x, r.y, r.w, r.h, 10);
		ctx.fillStyle = colors.surface;
		ctx.fill();
		ctx.strokeStyle = colors.border;
		ctx.stroke();
		text(r.name, r.x + 12, r.y + 17, { weight: 600, color: colors.fg, max: r.w - 60 });
		text(String(r.desks.length), r.x + r.w - 12, r.y + 17, { align: 'right', color: colors.fg3 });
		for (const d of r.desks) {
			const c = d.card;
			// Desk and monitor; the screen glows while the session works.
			roundRect(d.x + 8, d.y + 18, DESK_W - 22, 26, 4);
			ctx.fillStyle = colors.surface2;
			ctx.fill();
			ctx.strokeStyle = colors.border;
			ctx.stroke();
			roundRect(d.x + DESK_W / 2 - 22, d.y + 4, 32, 20, 3);
			ctx.fillStyle = c.column === 'working' ? colors.working : colors.fg3;
			ctx.globalAlpha = c.column === 'working' ? 0.85 : 0.5;
			ctx.fill();
			ctx.globalAlpha = 1;
			text(c.title || c.name || '', d.x + DESK_W / 2 - 6, d.y + 86, { align: 'center', size: 10, color: colors.fg2, max: DESK_W - 8 });
		}
	}

	function drawLounge(l) {
		if (!l.seats.length) return;
		roundRect(l.x, l.y, l.w, l.h, 10);
		ctx.fillStyle = colors.surface2;
		ctx.fill();
		text(t('office.lounge'), l.x + 12, l.y + 17, { weight: 600, color: colors.fg2 });
		const more = (board.cards || []).filter((c) => c.column === 'done').length - l.seats.length;
		if (more > 0) text(t('office.more', { n: more }), l.x + l.w - 12, l.y + 17, { align: 'right', color: colors.fg3 });
	}

	/** One character: head, body and two legs, in its agent's colour. A ring marks failure; a bubble carries the item. */
	function drawActor(a, now) {
		const c = a.card;
		const moving = Math.hypot(a.tx - a.x, a.ty - a.y) > 1;
		const still = reduce.matches;
		const t0 = now / 1000 + a.phase;
		const bob = still ? 0 : moving ? Math.abs(Math.sin(t0 * 10)) * 2 : c.column === 'working' ? Math.sin(t0 * 14) * 0.8 : Math.sin(t0 * 2) * 0.6;
		const x = a.x;
		const y = a.y - bob;
		const dim = c.column === 'done';
		ctx.globalAlpha = dim ? 0.45 : c.archived ? 0.6 : 1;
		// Shadow
		ctx.fillStyle = 'rgba(0,0,0,0.12)';
		ctx.beginPath();
		ctx.ellipse(a.x, a.y + 15, 10, 3.5, 0, 0, Math.PI * 2);
		ctx.fill();
		// Legs (swing while walking)
		const swing = still || !moving ? 0 : Math.sin(t0 * 10) * 3;
		ctx.strokeStyle = colors.fg2;
		ctx.lineWidth = 3;
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.moveTo(x - 3, y + 6);
		ctx.lineTo(x - 3 + swing, y + 14);
		ctx.moveTo(x + 3, y + 6);
		ctx.lineTo(x + 3 - swing, y + 14);
		ctx.stroke();
		// Body
		roundRect(x - 8, y - 6, 16, 15, 6);
		ctx.fillStyle = agentColor(c);
		ctx.fill();
		// Arms move while typing
		if (c.column === 'working' && !moving && !still) {
			const k = Math.sin(t0 * 16) > 0 ? 1 : 0;
			ctx.strokeStyle = agentColor(c);
			ctx.lineWidth = 2.5;
			ctx.beginPath();
			ctx.moveTo(x - 7, y);
			ctx.lineTo(x - 10, y - 4 - k * 2);
			ctx.moveTo(x + 7, y);
			ctx.lineTo(x + 10, y - 4 - (1 - k) * 2);
			ctx.stroke();
		}
		// Head
		ctx.beginPath();
		ctx.arc(x, y - 12, 6.5, 0, Math.PI * 2);
		ctx.fillStyle = colors.surface;
		ctx.fill();
		ctx.lineWidth = 2;
		ctx.strokeStyle = agentColor(c);
		ctx.stroke();
		// Agent initial on the head
		text(agentLabel(c.agent || 'claude').slice(0, 1).toUpperCase(), x, y - 12, { align: 'center', size: 8, weight: 700, color: agentColor(c) });
		if (c.failed) {
			ctx.beginPath();
			ctx.arc(x, y - 12, 9.5, 0, Math.PI * 2);
			ctx.strokeStyle = colors.failed;
			ctx.lineWidth = 1.5;
			ctx.stroke();
		}
		ctx.globalAlpha = 1;
		// The item it brings to the user's desk (In Review): ? for a question, ! for an approval, ✓ for a result to check.
		if (a.visiting && !moving) {
			const n = (c.needs && c.needs[0]) || {};
			const mark = n.kind === 'approval' ? '!' : n.kind === 'result' ? '✓' : '?';
			roundRect(x + 6, y - 34, 18, 16, 5);
			ctx.fillStyle = colors.needsBg;
			ctx.fill();
			ctx.strokeStyle = colors.needs;
			ctx.lineWidth = 1.2;
			ctx.stroke();
			text(mark, x + 15, y - 26, { align: 'center', weight: 700, size: 11, color: colors.needs });
			text(c.title || c.name || '', x, y + 26, { align: 'center', size: 10, color: colors.fg, max: SPOT_W - 8 });
		}
		scene.hits.push({ key: c.key, x: x - 12, y: y - 36, w: 38, h: 54 });
	}

	function draw(now) {
		if (!ctx) return;
		const dpr = window.devicePixelRatio || 1;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, size.w, size.h);
		scene.hits = [];
		drawFront(scene.front);
		for (const r of scene.rooms) drawRoom(r);
		drawLounge(scene.lounge);
		if (!scene.rooms.length && !scene.lounge.seats.length) text(t('office.empty'), size.w / 2, scene.front.y + scene.front.h + 60, { align: 'center', color: colors.fg3 });
		// Lower characters draw last, so they overlap the ones behind them.
		for (const a of [...actors.values()].sort((p, q) => p.y - q.y)) drawActor(a, now);
	}

	function step(now) {
		raf = 0;
		if (!shown || document.hidden) return;
		const dt = Math.min(0.1, (now - (last || now)) / 1000);
		last = now;
		for (const a of actors.values()) {
			const dx = a.tx - a.x;
			const dy = a.ty - a.y;
			const d = Math.hypot(dx, dy);
			if (d <= SPEED * dt) Object.assign(a, { x: a.tx, y: a.ty });
			else Object.assign(a, { x: a.x + (dx / d) * SPEED * dt, y: a.y + (dy / d) * SPEED * dt });
		}
		draw(now);
		if (!reduce.matches) raf = requestAnimationFrame(step);
	}
	const kick = () => {
		if (shown && !raf) raf = requestAnimationFrame(step);
	};

	// ---------- data and size ----------
	function resize() {
		if (!canvas) return;
		const dpr = window.devicePixelRatio || 1;
		size = { w: scene.width || wrap.clientWidth, h: Math.max(scene.height || 0, wrap.clientHeight) };
		canvas.width = Math.round(size.w * dpr);
		canvas.height = Math.round(size.h * dpr);
		canvas.style.width = size.w + 'px';
		canvas.style.height = size.h + 'px';
	}

	/** Called by the board after each render: the same cards, filters included. */
	function update(cards) {
		if (!shown) return;
		readColors();
		scene = layout(cards);
		place();
		resize();
		renderList(cards);
		if (reduce.matches) draw(performance.now());
		kick();
	}

	function renderList(cards) {
		const rows = cards
			.filter((c) => c.column !== 'backlog')
			.map((c) => `<li><button type="button" data-key="${esc(c.key)}">${esc(`${agentLabel(c.agent || 'claude')} · ${c.title || c.name || ''} · ${t('col.' + c.column)} · ${repoOf(c)}`)}</button></li>`);
		list.innerHTML = rows.join('');
	}

	// ---------- input ----------
	function hitAt(e) {
		const r = canvas.getBoundingClientRect();
		const x = e.clientX - r.left;
		const y = e.clientY - r.top;
		for (let i = scene.hits.length - 1; i >= 0; i--) {
			const h = scene.hits[i];
			if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h.key;
		}
		return null;
	}
	function showTip(e, key) {
		const c = key && (board.cards || []).find((x) => x.key === key);
		if (!c) {
			tip.hidden = true;
			canvas.style.cursor = '';
			return;
		}
		canvas.style.cursor = 'pointer';
		const need = c.column === 'needs' && c.needs && c.needs[0] ? c.needs[0].text : '';
		tip.innerHTML = `<div class="office-tip-title">${esc(c.title || c.name || '')}</div><div class="muted small">${esc([agentLabel(c.agent || 'claude'), t('col.' + c.column), repoOf(c)].join(' · '))}</div>${need ? `<div class="small">${esc(String(need).slice(0, 160))}</div>` : ''}<div class="muted small">${esc(t('office.clickTip'))}</div>`;
		const r = wrap.getBoundingClientRect();
		tip.style.left = Math.min(e.clientX - r.left + wrap.scrollLeft + 14, wrap.scrollWidth - 260) + 'px';
		tip.style.top = e.clientY - r.top + wrap.scrollTop + 14 + 'px';
		tip.hidden = false;
	}
	function open(key, info) {
		if (!key) return;
		if (info) openDetails(key);
		else openCardPane(key);
	}

	function init() {
		wrap = document.getElementById('office');
		canvas = wrap.querySelector('canvas');
		ctx = canvas.getContext('2d');
		list = wrap.querySelector('.office-list');
		tip = wrap.querySelector('.office-tip');
		canvas.addEventListener('mousemove', (e) => showTip(e, hitAt(e)));
		canvas.addEventListener('mouseleave', () => (tip.hidden = true));
		canvas.addEventListener('click', (e) => open(hitAt(e), e.altKey));
		list.addEventListener('click', (e) => {
			const b = e.target.closest('[data-key]');
			if (b) open(b.dataset.key, e.altKey);
		});
		window.addEventListener('resize', () => shown && update(visibleCards()));
		document.addEventListener('visibilitychange', kick);
		reduce.addEventListener('change', () => shown && update(visibleCards()));
		if (window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => shown && update(visibleCards()));
	}

	/** Shows or hides the office; the board columns hide while it shows. */
	function show(on) {
		shown = on;
		wrap.hidden = !on;
		document.getElementById('board').hidden = on;
		if (on) {
			last = 0;
			update(visibleCards());
		} else if (raf) {
			cancelAnimationFrame(raf);
			raf = 0;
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

// The Board / Office switch in the top bar; the choice is kept per browser.
Office.init();
function setView(v) {
	document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
	store.set('cb_view', v);
	Office.show(v === 'office');
}
document.getElementById('viewSeg').addEventListener('click', (e) => {
	const b = e.target.closest('[data-view]');
	if (b) setView(b.dataset.view);
});
setView(store.get('cb_view', 'board') === 'office' ? 'office' : 'board');
