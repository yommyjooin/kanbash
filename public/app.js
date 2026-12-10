// Kanbash client: polls /api/board, renders the kanban, and runs a VS Code-style split terminal panel.
'use strict';

const COLUMNS = ['backlog', 'working', 'needs', 'idle', 'done'].map((id) => ({ id, labelKey: 'col.' + id }));
// Labels are resolved at render time so a language switch applies without a reload.
// UX5: every In Review item is one of three types: a question, a permission request or a result.
const NEED_TYPE = { ask: 'question', question: 'question', 'needs-input': 'question', needs: 'question', blocked: 'question', input: 'question', approval: 'permission', contact: 'permission', automation: 'permission', result: 'result' };
const needType = (kind) => NEED_TYPE[kind] || 'question';
const needsLabel = (kind) => t('need.' + needType(kind));
/** UX6: the item's text; an approval is a sentence built here from the tool name the server sends. */
function needText(n) {
	if (n.kind !== 'approval') return n.text;
	const tool = n.tool || (n.text && n.text !== '?' ? n.text : '');
	return tool ? t('need.approvalText', { tool }) : t('need.approvalAny');
}
/** UX1: the main review action of a card. 'answer' while a question, approval or first message waits; 'done' for results only. */
function reviewAction(c) {
	if (!c || c.column !== 'needs' || !c.needs || !c.needs.length) return null;
	return c.needs.some((n) => n.kind !== 'result') ? 'answer' : 'done';
}
/** `t` with a singular form: key.one is used for n = 1 when the language has it ("1 file", not "1 files"). */
const tn = (key, n, vars) => t(n === 1 && I18N[LANG][key + '.one'] ? key + '.one' : key, { n, ...vars });
const subLabel = (status) => t('state.sub.' + status);
/** UX12: a status word from a CLI or a task list (working, busy, in_progress, …) in the UI language; unknown words stay. */
function valueLabel(v) {
	return I18N.en['val.' + v] ? t('val.' + v) : v;
}
const POLL_MS = 4000;

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) =>
	String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// HOME comes from the server (/api/board), so ~ works on macOS, Linux and Windows.
let HOME_DIR = '';
const short = (p) => {
	const s = String(p || '');
	return HOME_DIR && (s === HOME_DIR || s.startsWith(HOME_DIR + '/') || s.startsWith(HOME_DIR + '\\')) ? '~' + s.slice(HOME_DIR.length) : s;
};
const parts = (p) => String(p || '').split(/[\\/]/).filter(Boolean);
const base = (p) => parts(p).pop() || String(p || '');
const tail2 = (p) => parts(p).slice(-2).join('/');
const store = {
	get: (k, d) => {
		try {
			return JSON.parse(localStorage.getItem(k)) ?? d;
		} catch {
			return d;
		}
	},
	set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

let board = { cards: [], edges: [], inbox: [] };
let detailKey = null;
let detailJob = null;
let activeTab = 'overview';
let subFilter = 'all';
let highlightTool = null;
let seenInbox = null;
let notifyOn = store.get('cb_notify', false);
let repos = [];
let repoRoots = [];

const rtfCache = {};
function ago(iso) {
	if (!iso) return '';
	const rtf = (rtfCache[LANG] ||= new Intl.RelativeTimeFormat(LANG, { numeric: 'auto', style: 'short' }));
	const s = (Date.now() - new Date(iso).getTime()) / 1000;
	if (s < 60) return rtf.format(0, 'second');
	if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute');
	if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour');
	return rtf.format(-Math.floor(s / 86400), 'day');
}

// ---------- Sign-in (ADR 0006) ----------
// The key lives in localStorage, which the browser keeps apart per origin, port included; a cookie went to every
// 127.0.0.1 port (CR-55). Every request sends it in a header; EventSource and WebSocket, which cannot, use ?k=.
const KEY_ITEM = 'kanbash_key';
const signKey = () => localStorage.getItem(KEY_ITEM) || '';
const signedIn = (async () => {
	const q = new URLSearchParams(location.search);
	const code = q.get('c');
	const token = q.get('t');
	if (code !== null || token !== null) {
		q.delete('c');
		q.delete('t');
		const rest = q.toString();
		history.replaceState(history.state, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
	}
	if (!code && !token && signKey()) return true;
	// A code, an old ?t= bookmark, or none: then a cookie from before ADR 0006, which the board trades once.
	try {
		const res = await fetch('/api/signin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(code ? { code } : token ? { token } : {}) });
		const data = await res.json().catch(() => ({}));
		if (res.ok && data.key) {
			localStorage.setItem(KEY_ITEM, data.key);
			return true;
		}
	} catch {}
	// A used code with a key from an earlier visit just goes on.
	if (signKey()) return true;
	showSignIn(true, signinBodyKey(code || token));
	return false;
})();
/** UX24: a link that did not sign in has expired or was used; without a link, the first-visit text. */
function signinBodyKey(link) {
	return link ? 'signin.expired' : 'signin.body';
}
function showSignIn(on, bodyKey = 'signin.body') {
	$('#signinModal').hidden = !on;
	if (!on) return;
	const p = $('#signinBody');
	p.dataset.i18nHtml = bodyKey;
	p.innerHTML = t(bodyKey);
}
/** UX24: while signed out the board does not poll; a sign-in in another tab of this origin resumes it. */
const signedOut = () => !$('#signinModal').hidden;
window.addEventListener('storage', (e) => {
	if (e.key !== KEY_ITEM || !e.newValue || !signedOut()) return;
	showSignIn(false);
	refresh();
});
/** Headers that carry the sign-in key; with a JSON body, its type too. */
const keyHeaders = (json) => ({ 'X-Kanbash-Key': signKey(), ...(json ? { 'Content-Type': 'application/json' } : {}) });
/** A 401 from the board: the key expired or the token was rotated. Another tab may have stored a newer key. */
function keyRefused(sent) {
	if (signKey() === sent) localStorage.removeItem(KEY_ITEM);
	if (!signedOut()) showSignIn(true); // UX24: a screen already up keeps its reason (an expired link)
}

async function api(path, opts = {}) {
	// UX24: without a key the board would only answer 401; the sign-in screen already says what to do.
	if (!(await signedIn) && !signKey()) throw Object.assign(new Error(t('signin.title')), { data: { code: 'signin' } });
	const key = signKey();
	let res;
	try {
		res = await fetch(path, {
			...opts,
			headers: keyHeaders(!!opts.body),
			body: opts.body ? JSON.stringify(opts.body) : undefined,
		});
	} catch {
		// UX13: the browser's "Failed to fetch" says nothing to the user; the board server did not answer.
		throw Object.assign(new Error(t('err.offline')), { data: { code: 'offline' } });
	}
	const data = await res.json().catch(() => ({}));
	if (res.status === 401 && data.code === 'signin') keyRefused(key);
	else if (res.ok && !$('#signinModal').hidden) showSignIn(false);
	if (!res.ok) throw Object.assign(new Error(errText(data, `HTTP ${res.status}`)), { data });
	return data;
}

// =====================================================================================
// Board
// =====================================================================================
let firstLoad = true;
// Kept as data so the bar and the timestamp can be re-rendered when the language changes.
let barError = null;
function renderErrorBar() {
	$('#errorBar').hidden = !barError;
	$('#errorBar').textContent = !barError
		? ''
		: barError.type === 'conn'
			? t('top.errConn', { time: board.at ? new Date(board.at).toLocaleTimeString(LANG) : '—' })
			: barError.msg === 'claude-not-found'
				? t('err.claude-not-found')
				: t('top.errRead', { msg: barError.msg });
}
/**
 * UX13: while the board server does not answer, the board is dimmed and inert (no clicks, no focus), New task is off,
 * and the tab title drops the In Review count, which may be stale.
 */
function setOffline(on) {
	document.body.classList.toggle('offline', on);
	for (const id of ['board', 'office', 'drawer', 'inboxList']) $('#' + id).inert = on;
	$('#btnNew').disabled = on;
	if (on && !POPOUT) document.title = 'Kanbash';
}
function renderUpdated() {
	// A tooltip, not a label: the text was clipped in the bar at medium widths.
	$('#brand').title = board.at ? t('top.updated', { time: new Date(board.at).toLocaleTimeString(LANG) }) : '';
}
async function refresh() {
	try {
		board = await api('/api/board');
		HOME_DIR = board.home || HOME_DIR;
		barError = board.error ? { type: 'read', msg: board.error } : null;
		renderErrorBar();
		setOffline(false);
	} catch (e) {
		// Signed out is not a lost connection: the sign-in screen says what to do.
		barError = e.data && e.data.code === 'signin' ? null : { type: 'conn', msg: e.message };
		renderErrorBar();
		setOffline(!!barError);
		return;
	}
	renderUpdated();
	rekeyPanes();
	renderBoard();
	renderInbox();
	updatePaneHeads();
	for (const p of panes.values()) if (p.kind === 'changes') loadChangesPane(p);
	if (!$('#comms').hidden) renderComms();
	if (detailKey) {
		const c = cardByKey(detailKey) || (detailJob && cardByKey(detailJob));
		if (c) {
			detailKey = c.key;
			detailJob = c.jobId || detailJob;
			renderDrawerHead(c);
			syncAutoSec(c);
			// The open Changes tab follows the session (CR-47); one git read at a time, at most every CHANGES_TTL.
			if (activeTab === 'changes' && !$('#drawer').hidden && !changesPolling && Date.now() - changesView.at >= CHANGES_TTL) {
				changesPolling = true;
				renderChanges(c).finally(() => (changesPolling = false));
			}
		}
	}
	if (firstLoad) {
		firstLoad = false;
		// A terminal window left open from before a reload keeps the terminals; do not attach them twice.
		if (POPOUT) restoreLayout();
		else probeTerminals().then((alive) => (alive ? setPopped(true) : restoreLayout()));
	}
}

function cardByKey(key) {
	if (!key) return null;
	// A hosted task keeps answering to its backlog key (card:<id>) after it joins its Codex session (Phase 2b).
	return board.cards.find((c) => c.key === key || (c.jobId && c.jobId === key)) || board.cards.find((c) => c.hosted && 'card:' + c.hosted.boardCard === key) || null;
}

// Filter row (PM-F2, U15): agents, repository, label. All kept across reloads; the search box stays in the top bar.
// Repository and label take several values: any value of one filter matches (OR), the filters together all apply (AND).
// A value stored by an older version is one string; it becomes a one-item list.
const asList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : typeof v === 'string' && v ? [v] : []);
let labelFilter = asList(store.get('cb_label', []));
const lc = (x) => String(x).toLowerCase();
const hasLabel = (c, l) => (c.labels || []).some((x) => lc(x) === lc(l));
// Agents switched off. Storing the off ones keeps a newly seen agent visible.
let agentOff = new Set(store.get('cb_agents_off', []));
let repoFilter = asList(store.get('cb_repo', []));
const repoNameOf = (c) => c.repoName || short(c.cwd);
const presentAgents = () => [...new Set([...Object.keys(AGENT_LABELS), ...(board.agents || [])])].filter((a) => (board.agents || []).includes(a));
const filtersActive = () => !!(labelFilter.length || repoFilter.length || presentAgents().some((a) => agentOff.has(a)));

function visibleCards() {
	const q = $('#filter').value.trim().toLowerCase();
	const showArchived = $('#showArchived').checked;
	return board.cards.filter((c) => {
		if (c.archived && !showArchived) return false;
		if (labelFilter.length && !labelFilter.some((l) => hasLabel(c, l))) return false;
		if (agentOff.has(c.agent)) return false;
		if (repoFilter.length && !repoFilter.includes(repoNameOf(c))) return false;
		if (!q) return true;
		return [c.name, c.cwd, c.branch, c.jobId, c.intent, c.agent && agentLabel(c.agent), ...(c.labels || [])].some((v) => String(v || '').toLowerCase().includes(q));
	});
}

/** Every label on the board with its card count (archived cards only when shown); case ignored, first spelling wins. Most used first. */
function boardLabels() {
	const by = new Map();
	const showArchived = $('#showArchived').checked;
	for (const c of board.cards) {
		if (c.archived && !showArchived) continue;
		for (const l of c.labels || []) {
			const e = by.get(lc(l)) || { label: l, count: 0 };
			e.count++;
			by.set(lc(l), e);
		}
	}
	return [...by.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
function boardRepos() {
	const by = new Map();
	for (const c of board.cards) {
		if (c.archived && !$('#showArchived').checked) continue;
		const r = repoNameOf(c);
		if (r) by.set(r, (by.get(r) || 0) + 1);
	}
	return [...by.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label));
}
const FILTERS = {
	repo: { get: () => repoFilter, set: (v) => (repoFilter = v), key: 'cb_repo', title: 'filter.repo', options: boardRepos, same: (a, b) => a === b },
	label: { get: () => labelFilter, set: (v) => (labelFilter = v), key: 'cb_label', title: 'label.filter', options: boardLabels, same: (a, b) => lc(a) === lc(b) },
};
function setFilter(name, list) {
	const f = FILTERS[name];
	f.set(list);
	store.set(f.key, list);
	renderBoard();
}
const setRepoFilter = (list) => setFilter('repo', list);
/** A card's label chip: toggles that label in the Labels filter. */
const toggleLabelFilter = (l) => setFilter('label', labelFilter.some((x) => lc(x) === lc(l)) ? labelFilter.filter((x) => lc(x) !== lc(l)) : [...labelFilter, l]);

/** The button's text: "Repository: All", "Repository: a, b" (two at most), "Repository: 3 selected". */
function renderFilterButton(name) {
	const f = FILTERS[name];
	const v = f.get();
	const btn = $(name === 'repo' ? '#repoFilter' : '#labelFilter');
	const text = `${t(f.title)}: ${!v.length ? t('filter.allValues') : v.length <= 2 ? v.join(', ') : t('filter.selected', { n: v.length })}`;
	if (btn.textContent !== text) btn.textContent = text;
	btn.title = v.join(', ') || t(name === 'repo' ? 'filter.repoTip' : 'label.filterTip');
	btn.classList.toggle('on', v.length > 0);
}
const renderLabelFilter = () => renderFilterButton('label');
const renderRepoFilter = () => renderFilterButton('repo');

// Checklist popover (U15): search box, one checkbox row per value with its count, Clear at the bottom.
let filterPopFor = null;
function filterPopRows(name, q) {
	const f = FILTERS[name];
	const opts = f.options();
	for (const v of f.get()) if (!opts.some((o) => f.same(o.label, v))) opts.push({ label: v, count: 0 }); // a stored value the board no longer has can still be cleared
	const shown = opts.filter((o) => lc(o.label).includes(lc(q)));
	if (!shown.length) return `<div class="muted small fp-empty">${esc(t(!opts.length && name === 'label' ? 'label.none' : 'filter.noMatch'))}</div>`;
	return shown
		.map((o) => `<label class="fp-row"><input type="checkbox" data-v="${esc(o.label)}"${f.get().some((x) => f.same(x, o.label)) ? ' checked' : ''} /><span class="fp-name">${esc(o.label)}</span><span class="muted small">${o.count}</span></label>`)
		.join('');
}
function closeFilterPop(refocus) {
	const btn = filterPopFor && $(`[data-filter="${filterPopFor}"]`);
	$('#filterPop').hidden = true;
	if (btn) {
		btn.setAttribute('aria-expanded', 'false');
		if (refocus) btn.focus();
	}
	filterPopFor = null;
}
function openFilterPop(btn) {
	const name = btn.dataset.filter;
	if (filterPopFor === name && !$('#filterPop').hidden) return closeFilterPop(true);
	closeFilterPop(false);
	closeDrawerMenu(false);
	const pop = $('#filterPop');
	pop.setAttribute('aria-label', t(FILTERS[name].title));
	pop.innerHTML = `<input type="search" class="input fp-search" autocomplete="off" placeholder="${esc(t('filter.search'))}" aria-label="${esc(t('filter.search'))}" /><div class="fp-list">${filterPopRows(name, '')}</div><button type="button" class="btn small fp-clear">${esc(t('filter.clearSel'))}</button>`;
	filterPopFor = name;
	btn.setAttribute('aria-expanded', 'true');
	pop.hidden = false;
	const r = btn.getBoundingClientRect();
	pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
	pop.style.top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - pop.offsetHeight - 8)) + 'px';
	pop.querySelector('.fp-search').focus();
}
for (const b of document.querySelectorAll('.filter-btn')) b.addEventListener('click', () => openFilterPop(b));
$('#filterPop').addEventListener('input', (e) => {
	if (e.target.classList.contains('fp-search')) $('#filterPop .fp-list').innerHTML = filterPopRows(filterPopFor, e.target.value);
});
$('#filterPop').addEventListener('change', (e) => {
	const box = e.target.closest('input[data-v]');
	if (!box || !filterPopFor) return;
	const f = FILTERS[filterPopFor];
	const rest = f.get().filter((x) => !f.same(x, box.dataset.v));
	setFilter(filterPopFor, box.checked ? [...rest, box.dataset.v] : rest);
});
$('#filterPop').addEventListener('click', (e) => {
	if (!e.target.closest('.fp-clear')) return;
	setFilter(filterPopFor, []);
	for (const b of $('#filterPop').querySelectorAll('input[data-v]')) b.checked = false;
});
// Arrows move between the search box, the rows and Clear; Space toggles a row (native checkbox).
$('#filterPop').addEventListener('keydown', (e) => {
	if (e.key === 'Tab') return closeFilterPop(true);
	if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
	e.preventDefault();
	const items = [...$('#filterPop').querySelectorAll('.fp-search, input[data-v], .fp-clear')];
	const at = items.indexOf(document.activeElement);
	items[Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
});
document.addEventListener('mousedown', (e) => {
	if (!$('#filterPop').hidden && !e.target.closest('#filterPop') && !e.target.closest('.filter-btn')) closeFilterPop(false);
});

/** One toggle per agent on the board. Ring solid: these are choices, not a watch-only mark. */
function renderAgentToggles() {
	const html = presentAgents()
		.map((a) => {
			const on = !agentOff.has(a);
			const name = agentLabel(a);
			const initials = AGENT_INITIALS[a] || name.slice(0, 2).toUpperCase();
			return `<button type="button" class="agent-toggle" data-agent="${esc(a)}" aria-pressed="${on}" aria-label="${esc(name)}" title="${esc(t(on ? 'filter.agentOn' : 'filter.agentOff', { agent: name }))}"><span class="avatar agent-${esc(a)}" style="--size:24px" aria-hidden="true">${esc(initials)}</span></button>`;
		})
		.join('');
	const box = $('#agentToggles');
	if (box.dataset.html !== html) {
		box.innerHTML = html;
		box.dataset.html = html;
	}
	box.hidden = !html;
}
function renderFilterRow(shown) {
	renderRepoFilter();
	renderAgentToggles();
	const total = board.cards.filter((c) => !c.archived || $('#showArchived').checked).length;
	$('#clearFilters').hidden = !filtersActive();
	$('#filterCount').textContent = t('filter.count', { n: shown, m: total });
}
$('#agentToggles').addEventListener('click', (e) => {
	const b = e.target.closest('[data-agent]');
	if (!b) return;
	agentOff.has(b.dataset.agent) ? agentOff.delete(b.dataset.agent) : agentOff.add(b.dataset.agent);
	store.set('cb_agents_off', [...agentOff]);
	renderBoard();
	$(`#agentToggles [data-agent="${b.dataset.agent}"]`).focus(); // the row redraws; keep the keyboard on the toggle
});
$('#clearFilters').addEventListener('click', () => {
	agentOff = new Set();
	repoFilter = [];
	labelFilter = [];
	store.set('cb_agents_off', []);
	store.set('cb_repo', []);
	store.set('cb_label', []);
	renderBoard();
});
// ---------- label chip input (U14): one widget for the New task form and the drawer header ----------
const LABEL_MAX = 8; // same limits as lib/labels.js; the server checks them again
const LABEL_LEN = 32;
let liSeq = 0;
/**
 * Chips with ×, a text box, and a suggestion list (the board's labels, most used first).
 * Enter or comma adds, Backspace on an empty box removes the last chip. onChange gets the new list after every change.
 * Returns { get, set, flush, focused }.
 */
function labelInput(el, { value = [], onChange = () => {}, label = '' } = {}) {
	const id = 'li' + ++liSeq;
	let vals = [...value];
	let open = false;
	let active = -1;
	let opts = [];
	el.classList.add('label-input');
	el.innerHTML = `<div class="li-box"><input class="li-text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${id}-list" aria-label="${esc(label || t('label.title'))}" autocomplete="off" placeholder="${esc(t('label.add'))}" /></div><ul class="li-list" id="${id}-list" role="listbox" hidden></ul><div class="li-hint muted small" role="status"></div>`;
	const box = el.querySelector('.li-box');
	const input = el.querySelector('.li-text');
	const list = el.querySelector('.li-list');
	const hint = el.querySelector('.li-hint');
	const say = (key, vars) => (hint.textContent = key ? t(key, vars) : '');
	const clean = (x) => x.replace(/,/g, ' ').trim().replace(/\s+/g, ' ');

	function drawChips() {
		for (const c of box.querySelectorAll('.li-chip')) c.remove();
		vals.forEach((l, i) => {
			const chip = document.createElement('span');
			chip.className = 'chip label li-chip';
			chip.innerHTML = `${esc(l)}<button type="button" class="li-x" data-i="${i}" tabindex="-1" aria-label="${esc(t('label.remove', { label: l }))}">×</button>`;
			box.insertBefore(chip, input);
		});
		input.placeholder = vals.length ? '' : t('label.add');
	}
	function options() {
		if (vals.length >= LABEL_MAX) return []; // nothing can be added at the limit
		const q = lc(input.value.trim());
		const out = boardLabels().filter((o) => !vals.some((v) => lc(v) === lc(o.label)) && lc(o.label).includes(q));
		const typed = clean(input.value);
		const row = out.map((o) => ({ label: o.label, text: o.label, count: o.count }));
		if (typed && !boardLabels().some((o) => lc(o.label) === lc(typed)) && !vals.some((v) => lc(v) === lc(typed)) && typed.length <= LABEL_LEN) row.push({ label: typed, text: t('label.create', { label: typed }), create: true });
		return row;
	}
	function drawList() {
		opts = open ? options() : [];
		if (active >= opts.length) active = opts.length - 1;
		list.hidden = !opts.length;
		input.setAttribute('aria-expanded', String(!!opts.length));
		list.innerHTML = opts.map((o, i) => `<li class="li-opt${i === active ? ' active' : ''}" role="option" id="${id}-o${i}" aria-selected="${i === active}" data-i="${i}"><span class="li-opt-name">${esc(o.text)}</span>${o.count ? `<span class="muted small">${o.count}</span>` : ''}</li>`).join('');
		if (active >= 0 && opts.length) input.setAttribute('aria-activedescendant', `${id}-o${active}`);
		else input.removeAttribute('aria-activedescendant');
	}
	function show(on) {
		open = on;
		if (!on) active = -1;
		drawList();
	}
	/** Adds one label. True when the box may be cleared (added, or already there). */
	function add(text) {
		const l = clean(text);
		if (!l) return false;
		if (vals.some((v) => lc(v) === lc(l))) return true;
		if (l.length > LABEL_LEN) return say('label.tooLong', { n: LABEL_LEN }), false;
		if (vals.length >= LABEL_MAX) return say('label.tooMany', { n: LABEL_MAX }), false;
		vals.push(l);
		say('');
		drawChips();
		onChange([...vals]);
		return true;
	}
	function remove(i) {
		vals.splice(i, 1);
		say('');
		drawChips();
		drawList();
		onChange([...vals]);
	}
	function commit(text) {
		if (add(text)) input.value = '';
		drawList();
	}

	input.addEventListener('input', () => {
		if (input.value.includes(',')) {
			const parts = input.value.split(',');
			input.value = parts.pop();
			for (const p of parts) if (!add(p)) input.value = p + (input.value ? ',' + input.value : '');
		}
		say(clean(input.value).length > LABEL_LEN ? 'label.tooLong' : '', { n: LABEL_LEN });
		active = -1;
		show(true);
	});
	input.addEventListener('focus', () => show(true));
	input.addEventListener('keydown', (e) => {
		if (e.isComposing) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			if (!open) show(true);
			if (!opts.length) return;
			active = (active + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
			drawList();
			list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
		} else if (e.key === 'Enter') {
			e.preventDefault(); // Enter never submits the form from here
			commit(active >= 0 && opts[active] ? opts[active].label : input.value);
		} else if (e.key === ',') {
			e.preventDefault();
			commit(input.value);
		} else if (e.key === 'Backspace' && !input.value && vals.length) {
			remove(vals.length - 1);
		} else if (e.key === 'Escape' && open && opts.length) {
			show(false); // the first Esc closes the list only; the window stays
		}
	});
	// Typed text that never got its Enter is kept when focus leaves, so a form submit does not lose it.
	el.addEventListener('focusout', (e) => {
		if (e.relatedTarget && el.contains(e.relatedTarget)) return;
		if (input.value.trim() && add(input.value)) input.value = '';
		show(false);
	});
	list.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the text box
	list.addEventListener('click', (e) => {
		const o = e.target.closest('[data-i]');
		if (o && opts[o.dataset.i]) commit(opts[o.dataset.i].label);
	});
	box.addEventListener('click', (e) => {
		const x = e.target.closest('.li-x');
		if (x) remove(Number(x.dataset.i));
		input.focus();
	});
	drawChips();
	window.addEventListener('langchange', () => {
		input.setAttribute('aria-label', t('label.title'));
		drawChips();
	});
	return {
		get: () => [...vals],
		/** Replaces the chips without calling onChange (the caller already knows). */
		set(list) {
			vals = [...list];
			say('');
			drawChips();
			drawList();
		},
		/** Adds the typed text as a chip; returns the list. */
		flush() {
			if (input.value.trim() && add(input.value)) input.value = '';
			return [...vals];
		},
		focused: () => el.contains(document.activeElement),
	};
}

function labelsHtml(c) {
	if (!c.labels || !c.labels.length) return '';
	return `<div class="card-labels">${c.labels
		.map((l) => {
			const on = labelFilter.some((x) => lc(x) === lc(l));
			return `<button type="button" class="chip label ${on ? 'on' : ''}" data-label="${esc(l)}" aria-pressed="${on}" title="${esc(t('label.chipTip'))}">${esc(l)}</button>`;
		})
		.join('')}</div>`;
}

// PM-F3: Done keeps its 20 newest; "Show more" opens the rest until the page reloads.
const DONE_SHOWN = 20;
let doneExpanded = false;
const QUIET_MS = 30 * 60000; // In Progress with nothing written this long
const IDLE_OLD_MS = 3 * 86400000;
/** "45m", "2h", "3d": the largest whole unit. */
function spanText(ms) {
	const m = Math.floor(ms / 60000);
	return m < 60 ? t('dur.m', { n: m }) : m < 2880 ? t('dur.h', { n: Math.floor(m / 60) }) : t('dur.d', { n: Math.floor(m / 1440) });
}
/** PM-F3: a quiet In Progress card (may be stuck) or one idle for days. Nothing for other cards. */
function staleChip(c) {
	const age = c.updatedAt ? Date.now() - Date.parse(c.updatedAt) : 0;
	if (c.column === 'working' && age >= QUIET_MS) return `<span class="chip needs" title="${esc(t('card.quietTip', { m: Math.floor(age / 60000) }))}">${esc(t('card.quiet', { span: spanText(age) }))}</span>`;
	if (c.column === 'idle' && age >= IDLE_OLD_MS) return `<span class="chip" title="${esc(t('card.idleOldTip', { d: Math.floor(age / 86400000) }))}">${esc(t('card.idleOld', { span: spanText(age) }))}</span>`;
	return '';
}

// ---------- column menus (PM-F18): bulk actions, manual only (decision U8) ----------
const COLUMN_MENUS = { done: [['archiveOlder', 'bulk.archiveItem']], needs: [['markResults', 'bulk.resultsItem']] };
let colMenuFor = null;
function closeColMenu(refocus) {
	const btn = colMenuFor && $(`.col-more[data-col="${colMenuFor}"]`);
	$('#colMenu').hidden = true;
	if (btn) {
		btn.setAttribute('aria-expanded', 'false');
		if (refocus) btn.focus();
	}
	colMenuFor = null;
}
function openColMenu(btn) {
	const col = btn.dataset.col;
	if (colMenuFor === col && !$('#colMenu').hidden) return closeColMenu(true);
	closeColMenu(false);
	const menu = $('#colMenu');
	menu.innerHTML = COLUMN_MENUS[col].map(([a, key]) => `<button type="button" class="menu-item" role="menuitem" data-ca="${a}">${esc(t(key))}</button>`).join('');
	colMenuFor = col;
	btn.setAttribute('aria-expanded', 'true');
	menu.hidden = false;
	const r = btn.getBoundingClientRect();
	menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
	menu.style.top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - menu.offsetHeight - 8)) + 'px';
	menu.querySelector('.menu-item').focus();
}
$('#colMenu').addEventListener('click', (e) => {
	const a = e.target.closest('[data-ca]');
	if (!a) return;
	closeColMenu(true);
	if (a.dataset.ca === 'archiveOlder') archiveDoneOlder();
	else markAllResults();
});
$('#colMenu').addEventListener('keydown', (e) => {
	const items = [...$('#colMenu').querySelectorAll('.menu-item')];
	const at = items.indexOf(document.activeElement);
	if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
		e.preventDefault();
		items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
	} else if (e.key === 'Tab') {
		e.preventDefault();
		closeColMenu(true);
	}
});
document.addEventListener('mousedown', (e) => {
	if (!$('#colMenu').hidden && !e.target.closest('#colMenu') && !e.target.closest('.col-more')) closeColMenu(false);
});

async function archiveDoneOlder() {
	const got = await askDialog({
		title: t('bulk.archiveTitle'),
		choicesLabel: t('bulk.olderThan'),
		choices: [1, 7, 30].map((n) => ({ value: String(n), label: tn('bulk.days', n) })),
		choice: '7',
		confirm: t('dlg.continue'),
	});
	if (got === null) return;
	const days = Number(got);
	const cutoff = Date.now() - days * 86400000;
	const n = board.cards.filter((c) => c.column === 'done' && !c.archived && c.updatedAt && Date.parse(c.updatedAt) < cutoff).length;
	if (!n) return toast(t('bulk.archiveNone', { days }));
	if (!(await askDialog({ title: t('bulk.archiveTitle'), body: tn('bulk.archiveConfirm', n), confirm: t('bulk.archiveGo') }))) return;
	try {
		const r = await api('/api/cards/archive-bulk', { method: 'POST', body: { olderThanDays: days } });
		toast(tn('bulk.archived', r.archived), {
			label: t('bulk.undo'),
			run: async () => {
				const res = await Promise.allSettled(r.keys.map((k) => api(`/api/cards/${encodeURIComponent(k)}/unarchive`, { method: 'POST' })));
				const failed = res.filter((x) => x.status === 'rejected').length;
				if (failed) toast(tn('bulk.undoFailed', failed));
				refresh();
			},
		});
	} catch (err) {
		toast(err.message);
	}
	refresh();
}
async function markAllResults() {
	const n = board.cards.reduce((sum, c) => sum + (!c.archived && c.column === 'needs' ? (c.needs || []).filter((x) => x.kind === 'result' && !x.msg).length : 0), 0);
	if (!n) return toast(t('bulk.resultsNone'));
	if (!(await askDialog({ title: t('bulk.resultsItem'), body: tn('bulk.resultsConfirm', n), confirm: t('bulk.resultsGo') }))) return;
	try {
		const r = await api('/api/review/done-results', { method: 'POST' });
		toast(tn('bulk.resultsDone', r.marked));
	} catch (err) {
		toast(err.message);
	}
	refresh();
}

function renderBoard() {
	renderLabelFilter();
	const cards = visibleCards();
	renderFilterRow(cards.length);
	const el = $('#board');
	const scroll = [...el.querySelectorAll('.column-body')].map((b) => b.scrollTop);
	const openKeys = new Set(openPaneKeys().concat(popped ? remoteKeys : []));
	// The board redraws on every refresh: a card the keyboard sits on, or a button in it, keeps its focus.
	const act = document.activeElement;
	const inCard = act && el.contains(act) ? act.closest('.card') : null;
	const focusedKey = inCard ? inCard.dataset.key : null;
	const focusedAt = inCard && act !== inCard ? [...inCard.querySelectorAll('button, a[href]')].indexOf(act) : -1;
	const q = $('#filter').value.trim();
	el.innerHTML = q && !cards.length ? searchEmptyHtml(q) : COLUMNS.map((col) => {
		const list = cards
			.filter((c) => c.column === col.id)
			// In Review: questions and approvals on top, result checks below (Phase R); newest first within each.
			.sort((a, b) => (col.id === 'needs' ? (a.reviewRank || 0) - (b.reviewRank || 0) : 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
		const hidden = col.id === 'done' && !doneExpanded ? Math.max(0, list.length - DONE_SHOWN) : 0;
		const shownList = hidden ? list.slice(0, DONE_SHOWN) : list;
		const body = $('#groupRepo').checked ? groupedHtml(shownList, openKeys) : shownList.map((c) => cardHtml(c, openKeys.has(c.key))).join('');
		const more = hidden ? `<button type="button" class="btn small show-more" data-showmore>${esc(tn('col.showMore', hidden))}</button>` : '';
		const menu = COLUMN_MENUS[col.id]
			? `<button type="button" class="col-more" data-col="${col.id}" aria-haspopup="menu" aria-expanded="${colMenuFor === col.id}" title="${esc(t('col.more'))}" aria-label="${esc(t('col.moreFor', { col: t(col.labelKey) }))}">⋯</button>`
			: '';
		return `<div class="column ${col.id}">
			<div class="column-head"${col.id === 'idle' ? ` title="${esc(t('col.idleTip'))}"` : ''}>${esc(t(col.labelKey))} <span class="badge ${col.id === 'needs' && list.length ? 'hot' : ''}">${list.length}</span>${menu}</div>
			<div class="column-body">${body || `<div class="empty">${esc(t('col.empty'))}</div>`}${more}</div>
		</div>`;
	}).join('');
	el.querySelectorAll('.column-body').forEach((b, i) => (b.scrollTop = scroll[i] || 0));
	if (focusedKey) {
		const again = [...el.querySelectorAll('.card')].find((x) => x.dataset.key === focusedKey);
		if (again) ((focusedAt >= 0 && again.querySelectorAll('button, a[href]')[focusedAt]) || again).focus({ preventScroll: true });
	}
	$('#counts').innerHTML = topCountsHtml(cards);
	if (typeof Office !== 'undefined' && Office.shown) Office.update(cards); // Phase G: the same cards as an office
	syncBoardEdges();
}

/** UX23: a search with no match says so once, with a way out, instead of "None" in every column. */
function searchEmptyHtml(q) {
	return `<div class="search-empty" role="status"><p>${esc(t('search.none', { q }))}</p><button type="button" class="btn" data-clear-search>${esc(t('search.clear'))}</button></div>`;
}
/** UX2: the top bar chips count the cards shown (filters apply); the In Review button counts items (renderInbox). */
function topCountsHtml(cards) {
	const n = (col) => cards.filter((c) => c.column === col).length;
	return `<span class="chip working">${esc(t('top.countWorking', { n: n('working') }))}</span><span class="chip needs" title="${esc(t('top.countNeedsTip'))}">${esc(tn('top.countNeeds', n('needs')))}</span>`;
}
// Worktree sessions count under their original repository.
function groupedHtml(list, openKeys) {
	const groups = new Map();
	for (const c of list) {
		const k = c.repoName || short(c.cwd);
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(c);
	}
	return [...groups]
		.map(
			([name, cards]) => `<div class="repo-group"><div class="repo-head" title="${esc(short(cards[0].repo || cards[0].cwd))}">${esc(name)} · ${cards.length}</div>
			${cards.map((c) => cardHtml(c, openKeys.has(c.key))).join('')}</div>`,
		)
		.join('');
}

function since(iso) {
	if (!iso) return '';
	const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
	return m < 1 ? t('card.sinceNow') : m < 60 ? t('card.sinceMin', { m }) : t('card.sinceHr', { h: Math.floor(m / 60), m: m % 60 });
}

function subsHtml(c) {
	const s = c.subagents;
	if (!s || !s.total) return '';
	const rows = s.active
		.map(
			(a) => `<button type="button" class="sub-row" data-sub="${esc(c.key)}" data-tool="${esc(a.toolUseId)}" title="${esc(a.type)} · ${esc(a.description)}${a.worktree ? ` · ${esc(t('card.worktree'))}` : ''} — ${esc(t('card.clickDetail'))}">
			<span class="dot ${a.status}"></span><span class="type">${esc(a.type)}</span><span class="desc">${a.worktree ? '⑂ ' : ''}${esc(a.description)}</span>
			<span class="time">${a.status === 'running' ? esc(since(a.startedAt)) : esc(subLabel(a.status))}</span></button>`,
		)
		.join('');
	const parts = [];
	if (s.running) parts.push(`<span class="run">${esc(t('card.subRun', { n: s.running }))}</span>`);
	if (s.failed) parts.push(`<span class="fail">${esc(t('card.subFail', { n: s.failed }))}</span>`);
	if (s.stopped) parts.push(`<span>${esc(t('card.subStop', { n: s.stopped }))}</span>`);
	parts.push(`<span>${esc(t('card.subDone', { n: s.done }))}</span>`);
	return `<div class="subs">${rows}<button type="button" class="sub-sum sub-row" data-sub="${esc(c.key)}" title="${esc(t('card.subAllTip'))}" style="grid-template-columns:auto 1fr"><span>${esc(t('agents.count', { n: s.total }))}</span><span style="display:flex;gap:8px;justify-content:flex-end">${parts.join('')}</span></button></div>`;
}

/** ✓ after "Mark reviewed", until the session does anything new. */
function reviewedMark(c) {
	return c.reviewedAt && !c.needs.length && c.column !== 'working' && (!c.updatedAt || c.reviewedAt >= c.updatedAt) ? `<span class="chip" title="${esc(t('review.markTip'))}">✓ ${esc(t('review.marked'))}</span>` : '';
}
/** The state chip's words, for screen readers. */
function stateText(c) {
	if (c.failed) return t('state.failed');
	if (c.state === 'starting') return t('state.starting');
	return ['working', 'needs', 'done', 'idle', 'backlog'].includes(c.column) ? t('state.' + c.column) : c.state || '';
}
/** UX22: on the board the column already names the state; the card shows only what the column does not say. */
function boardStateChip(c) {
	return c.failed || c.state === 'starting' || !['working', 'needs', 'done', 'idle', 'backlog'].includes(c.column) ? stateChip(c) : '';
}
function stateChip(c) {
	if (!c) return '';
	if (c.failed) return `<span class="chip failed">${esc(t('state.failed'))}</span>`;
	const map = { working: 'working', needs: 'needs', done: 'done', idle: '', backlog: '' };
	const known = c.column in map;
	const cls = known ? map[c.column] : '';
	const label = known ? t('state.' + c.column) : c.state || '';
	return `<span class="chip ${cls}">${esc(c.state === 'starting' ? t('state.starting') : label)}</span>`;
}

const AGENT_LABELS = { claude: 'Claude', codex: 'Codex', opencode: 'opencode', antigravity: 'Antigravity' };
// Phase 5: agents the board only observes (read-only). `source` names where the card data comes from.
const OBSERVED_UI = {
	opencode: { resume: 'opencode -s', relogin: 'opencode auth login', install: 'brew install opencode', source: 'opencode.db', model: false },
	antigravity: { resume: 'agy --conversation', relogin: 'agy', install: 'brew install --cask antigravity-cli', source: 'conversation_summaries.db', model: true },
};
/** The agent "Ask" sends a card to (same rule as the server): Claude ↔ Codex; observed agents ask Claude, else Codex. */
const askTarget = (c) => (c.agent === 'codex' ? 'claude' : OBSERVED_UI[c.agent] ? (board.clis && board.clis.claude ? 'claude' : 'codex') : 'codex');
/** Agents that can review a card: Claude and Codex, the two with a checked read-only mode (Decision U7), when their CLI is there. */
const reviewers = () => ['claude', 'codex'].filter((id) => board.clis && board.clis[id]);
const observedUi = (c) => (c && c.kind !== 'board' && Object.prototype.hasOwnProperty.call(OBSERVED_UI, c.agent) ? OBSERVED_UI[c.agent] : null);
const agentLabel = (id) => AGENT_LABELS[id] || id;

// ---------- avatars (Decision U1) ----------
const AGENT_INITIALS = { claude: 'CL', codex: 'CX', opencode: 'OC', antigravity: 'AG' };
/** Solid ring: the board can type into the session (live Claude, an alive hosted terminal, a card it owns). */
function boardCanType(c) {
	if (c.hosted) return c.hosted.alive !== false;
	if (c.kind === 'board') return true;
	return c.agent === 'claude' && c.live !== false;
}
/** Round agent avatar. `you` puts a filled "You" circle in front: the card waits for the user's review. */
// A person mark, like Jira's default avatar: a word does not fit a 20 px circle. The name is in aria-label and title.
const YOU_ICON = '<svg viewBox="0 0 16 16" width="62%" height="62%" aria-hidden="true"><circle cx="8" cy="5.2" r="3" fill="currentColor"/><path d="M2.2 15c0-3.3 2.6-5.6 5.8-5.6s5.8 2.3 5.8 5.6z" fill="currentColor"/></svg>';
function avatarHtml(c, size = 20, { you = false } = {}) {
	if (!c || !c.agent) return '';
	const solid = boardCanType(c);
	const name = agentLabel(c.agent);
	const label = t(solid ? 'avatar.label' : 'avatar.watch', { agent: name });
	const initials = AGENT_INITIALS[c.agent] || name.slice(0, 2).toUpperCase();
	const agent = `<span class="avatar agent-${esc(c.agent)}${solid ? '' : ' watch'}" role="img" aria-label="${esc(label)}" title="${esc(label)}">${esc(initials)}</span>`;
	const me = you ? `<span class="avatar you" role="img" aria-label="${esc(t('avatar.you'))}" title="${esc(t('avatar.youTip'))}">${YOU_ICON}</span>` : '';
	return `<span class="avatars" style="--size:${size}px">${me}${agent}</span>`;
}

/** Repository tabs of a session (plan changes-view P2b): home, edited and visited repositories with file counts. */
function repoTabsHtml(repos, current, attr) {
	if (!repos || !repos.length || (repos.length === 1 && repos[0].home)) return '';
	return `<div class="repo-tabs" role="group" aria-label="${esc(t('changes.reposLabel'))}">${repos
		.map((r) => {
			const kind = r.home ? 'home' : r.edited ? 'edited' : 'visited';
			const n = r.files === null || r.files === undefined ? '' : ` <span class="repo-n">${r.files}</span>`;
			return `<button type="button" class="repo-tab repo-${kind}" ${attr}="${esc(r.top)}" aria-pressed="${r.top === current}" title="${esc(short(r.top) + ' · ' + t('changes.repo.' + kind))}">${esc(r.name)}${n}</button>`;
		})
		.join('')}</div>`;
}

/** "+add −del · N files" on a card: branch totals from the server (plan changes-view P1). Click opens the Changes tab. */
function diffstatHtml(c) {
	const ch = c.changes;
	if (!view.numbers || !ch || !ch.files) return '';
	const multi = ch.repos && ch.repos.length > 1;
	const tip = multi
		? t('card.changesReposTip') + '\n' + ch.repos.map((r) => `${r.name}: +${r.add} −${r.del} · ${tn('changes.files', r.files)}`).join('\n')
		: t('card.changesTip', { base: ch.base || (ch.repos && ch.repos[0] && ch.repos[0].base) || 'main' });
	return `<button type="button" class="diffstat mono" data-changes="${esc(c.key)}" title="${esc(tip)}"><span class="add">+${ch.add}</span> <span class="del">−${ch.del}</span> · ${esc(tn('changes.files', ch.files))}${multi ? ` · ${esc(tn('changes.repos', ch.repos.length))}` : ''}</button>`;
}

// ---------- base branch (plan changes-view P7) ----------
// Branch mode compares with a base. The label says how it was chosen and opens a picker; the pick is saved per repository.
function baseLabelHtml(d) {
	if (d.mode !== 'branch') return `<span class="muted">${esc(t('changes.vsHead'))}</span>`;
	const text = d.base === 'HEAD' ? t('base.none') : t('changes.vsBase', { base: d.base, n: d.ahead });
	const how = t('base.rule.' + (d.baseRule || 'remote'));
	return `<button type="button" class="base-btn muted" data-base title="${esc(t('base.tip'))}">${esc(text)} · ${esc(how)} ▾</button>`;
}
async function openBasePicker(key, repo, anchor, done) {
	const pop = $('#basePop');
	const q = repo ? `?repo=${encodeURIComponent(repo)}` : '';
	let info;
	try {
		info = await api(`/api/cards/${encodeURIComponent(key)}/base${q}`);
	} catch (e) {
		return toast(e.message);
	}
	const draw = (filter) => {
		const f = filter.toLowerCase();
		const list = info.branches.filter((b) => !f || b.toLowerCase().includes(f)).slice(0, 80);
		$('.bp-list', pop).innerHTML =
			`<button type="button" class="bp-item ${info.chosen ? '' : 'sel'}" data-pick="">${esc(t('base.auto'))}</button>` +
			list.map((b) => `<button type="button" class="bp-item mono ${b === info.chosen ? 'sel' : ''}" data-pick="${esc(b)}">${esc(b)}</button>`).join('');
	};
	pop.innerHTML = `<div class="ov-title">${esc(t('base.title'))}</div><div class="muted small">${esc(t('base.help'))}</div><input class="input mono" type="search" spellcheck="false" placeholder="${esc(t('base.filter'))}" /><div class="bp-list"></div>`;
	draw('');
	const input = $('input', pop);
	input.oninput = () => draw(input.value);
	pop.onclick = async (e) => {
		const b = e.target.closest('[data-pick]');
		if (!b) return;
		try {
			const r = await api(`/api/cards/${encodeURIComponent(key)}/base`, { method: 'PUT', body: { repo: info.repo, branch: b.dataset.pick || null } });
			pop.hidden = true;
			toast(t('base.saved', { base: r.base }));
			done();
			refresh();
		} catch (err) {
			toast(err.message);
		}
	};
	pop.hidden = false;
	const rect = anchor.getBoundingClientRect();
	pop.style.width = '320px';
	pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 328)) + 'px';
	pop.style.top = Math.min(rect.bottom + 6, window.innerHeight - 380) + 'px';
	input.focus();
}
document.addEventListener('mousedown', (e) => {
	const pop = $('#basePop');
	if (!pop.hidden && !e.target.closest('#basePop') && !e.target.closest('[data-base]')) pop.hidden = true;
});

// ---------- same-file warning (plan changes-view P5, design C) ----------
// The server compares worktrees of one repository; "hide" lasts until the overlap changes (other session or files).
const overlapSig = (o) => o.others.map((x) => `${x.key}:${x.level}:${x.pr ? x.pr.number : ''}:${x.files.map((f) => f.path).join(',')}`).join('|');
function overlapShown(c) {
	return c.overlap && view.changes && store.get('cb_overlap_hidden', {})[c.key] !== overlapSig(c.overlap);
}
function overlapChipHtml(c) {
	if (!overlapShown(c)) return '';
	const o = c.overlap;
	const first = o.others[0];
	const name = o.others.length > 1 ? t('overlap.andMore', { name: first.name, n: o.others.length - 1 }) : first.name;
	// Red: the same lines, or the other branch is already in an open pull request (P8).
	const text = o.level === 'lines' ? t('overlap.chipLines', { name }) : o.pr ? tn('overlap.chipPr', o.files, { name }) : tn('overlap.chipFile', o.files, { name });
	const red = o.level === 'lines' || o.pr;
	return `<div class="card-overlap">${prChipHtml(c)}<button type="button" class="chip click ${red ? 'failed' : 'needs'}" data-overlap="${esc(c.key)}" title="${esc(t('overlap.tip'))}">${esc(text)}</button></div>`;
}
/** The card's own open pull request (P8): a link to the hosting service. */
function prChipHtml(c) {
	if (!c.pr || !/^https:\/\//.test(c.pr.url || '')) return '';
	return `<a class="chip click pr-chip" data-pr href="${esc(c.pr.url)}" target="_blank" rel="noopener" title="${esc(c.pr.title || '')}">PR #${esc(String(c.pr.number))}</a>`;
}
function cardLinksHtml(c) {
	if (overlapShown(c)) return overlapChipHtml(c);
	const pr = prChipHtml(c);
	return pr ? `<div class="card-overlap">${pr}</div>` : '';
}
function openOverlap(key, anchor) {
	const c = cardByKey(key);
	const pop = $('#overlapPop');
	if (!c || !c.overlap) return (pop.hidden = true);
	const rng = (r) => (r === null ? t('overlap.whole') : t('overlap.lines', { r }));
	pop.innerHTML = `<div class="ov-title">${esc(t('overlap.title'))}</div>${c.overlap.others
		.map(
			(o, i) => `<div class="ov-other">
			<div class="ov-files">${o.files
				.map(
					(f) =>
						`<div class="ov-file ov-${f.level}"><span class="ov-path mono" title="${esc(f.path)}">${esc(f.path)}</span><span class="ov-where">${esc(
							f.level === 'lines' ? `${t('overlap.mine')} ${rng(f.mine)} · ${o.name} ${rng(f.theirs)}` : t('overlap.noLines'),
						)}</span></div>`,
				)
				.join('')}${o.count > o.files.length ? `<div class="ov-file muted">${esc(tn('overlap.more', o.count - o.files.length))}</div>` : ''}</div>
			<div class="ov-who muted">${esc(t('overlap.other', { name: o.name, repo: short(o.otherRepo) }))}${
				o.pr && /^https:\/\//.test(o.pr.url || '') ? ` · <a class="ov-pr" href="${esc(o.pr.url)}" target="_blank" rel="noopener" title="${esc(o.pr.title || '')}">${esc(t('overlap.inPr', { n: o.pr.number }))}</a>` : ''
			}</div>
			<div class="ov-acts"><button type="button" class="btn small primary" data-ovboth="${i}">${esc(t('overlap.both'))}</button><button type="button" class="btn small" data-ovmsg="${i}">${esc(t('overlap.message'))}</button></div>
		</div>`,
		)
		.join('')}<div class="ov-foot"><button type="button" class="btn small" data-ovhide>${esc(t('overlap.hide'))}</button></div>`;
	pop.hidden = false;
	pop.dataset.key = key;
	const r = anchor.getBoundingClientRect();
	const w = Math.min(560, window.innerWidth - 16);
	pop.style.width = w + 'px';
	pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
	pop.style.top = Math.min(r.bottom + 6, window.innerHeight - pop.offsetHeight - 8) + 'px';
}
$('#overlapPop').addEventListener('click', (e) => {
	const pop = $('#overlapPop');
	const c = cardByKey(pop.dataset.key);
	if (!c || !c.overlap) return (pop.hidden = true);
	const both = e.target.closest('[data-ovboth]');
	const msg = e.target.closest('[data-ovmsg]');
	if (both) {
		const o = c.overlap.others[+both.dataset.ovboth];
		pop.hidden = true;
		return openBothDiffs(c.key, o.repo, o.key, o.otherRepo, o.files[0] && o.files[0].path);
	}
	if (msg) {
		const o = c.overlap.others[+msg.dataset.ovmsg];
		pop.hidden = true;
		const files = o.files.map((f) => f.path).join(', ');
		return openConverse(c.key, o.key, t('overlap.messageText', { files }));
	}
	if (e.target.closest('[data-ovhide]')) {
		store.set('cb_overlap_hidden', { ...store.get('cb_overlap_hidden', {}), [c.key]: overlapSig(c.overlap) });
		pop.hidden = true;
		renderBoard();
	}
});
document.addEventListener('mousedown', (e) => {
	const pop = $('#overlapPop');
	if (!pop.hidden && !e.target.closest('#overlapPop') && !e.target.closest('[data-overlap]')) pop.hidden = true;
});

/** Codex origin as a word ("Desktop", "CLI", …); the raw originator when the pair is not known. */
const originLabel = (origin, raw) => (origin && origin !== 'other' ? t('origin.' + origin) : raw || 'Codex');
/** One word per card kind. Origin (Desktop, CLI) is shown only for sessions the board reads, never for its own cards. */
function kindLabel(c) {
	if (c.kind === 'board') return t(c.hosted ? 'kind.interactive' : c.jobId ? 'kind.background' : 'kind.backlog');
	if (c.kind === 'hosted') return t('kind.interactive');
	if (c.agent === 'codex') return originLabel(c.origin, c.originator);
	if (observedUi(c)) return t('origin.cli');
	return I18N.ko['kind.' + c.kind] ? t('kind.' + c.kind) : c.kind;
}
// ---------- automations (ADR 0004): chip, drawer section, log, the user's OK ----------
const autoTrig = (r) => t('auto.trig.' + r.trigger);
/** The chip next to the state chip: ⚙ running, ✓ passed, ✗ failed, ⏸ waiting for the user's OK, or "off". */
function autoChip(c) {
	const r = c.auto;
	if (!r) return '';
	const tip = r.cmd ? `${autoTrig(r)}: ${r.cmd}` : autoTrig(r);
	if (r.state === 'running') return `<span class="chip working" title="${esc(tip)}">⚙ ${esc(autoTrig(r))}</span>`;
	if (r.state === 'waiting') return `<span class="chip needs" title="${esc(tip)}">⏸ ${esc(t('auto.waiting'))}</span>`;
	if (r.state === 'ok' && r.cmd) return `<span class="chip done" title="${esc(tip)}">✓ ${esc(autoTrig(r))}</span>`;
	if (r.state === 'fail' || r.state === 'timeout') return `<span class="chip failed" title="${esc(tip)}">✗ ${esc(autoTrig(r))}</span>`;
	if (r.state === 'skipped' && r.note === 'off') return `<span class="chip" title="${esc(t('auto.offTip'))}">${esc(t('auto.off'))}</span>`;
	return '';
}
const AUTO_CHIP = { running: 'working', waiting: 'needs', ok: 'done', fail: 'failed', timeout: 'failed', skipped: '' };
function autoStateChip(r) {
	const label = r.state === 'skipped' && r.note === 'off' ? t('auto.off') : t('auto.state.' + r.state);
	return `<span class="chip ${AUTO_CHIP[r.state] || ''}">${esc(label)}</span>`;
}
function autoSpan(r) {
	if (!r.startedAt) return '—';
	const ms = Date.parse(r.endedAt || new Date().toISOString()) - Date.parse(r.startedAt);
	return ms < 60000 ? t('auto.sec', { n: Math.max(0, Math.round(ms / 1000)) }) : t('auto.min', { n: Math.round(ms / 60000) });
}
/** The buttons of a run: the user's OK when it waits, its log once it ran, Run again for a check or a start command. */
function autoActs(key, r, small = true) {
	const b = (attrs, label, primary) => `<button type="button" class="btn${small ? ' small' : ''}${primary ? ' primary' : ''}" data-key="${esc(key)}" data-run="${esc(r.id)}" ${attrs}>${esc(label)}</button>`;
	if (r.state === 'waiting') return b('data-autodec="once"', t('auto.once'), true) + b('data-autodec="always"', t('auto.always')) + b('data-autodec="skip"', t('auto.skip'));
	const out = [];
	if (r.startedAt) out.push(b('data-runlog="1"', t('auto.viewLog')));
	if (r.cmd && r.state !== 'running' && (r.trigger === 'review' || r.trigger === 'start')) out.push(b(`data-rerun="${r.trigger}"`, t('auto.rerun')));
	return out.join('');
}
function autoSecHtml(c) {
	const runs = c.autoRuns || [];
	if (!runs.length) return '<div id="ovAuto"></div>';
	const cmd = (r) => (r.cmd ? `<span class="mono">${esc(r.cmd)}</span>` : r.ask ? esc(t('auto.asked', { agent: agentLabel(r.ask.agent) })) : '—');
	return `<div class="sec" id="ovAuto"><h3>${esc(t('auto.secTitle'))}</h3><table class="list auto-runs"><tr><th>${esc(t('auto.thTrigger'))}</th><th>${esc(t('auto.thCommand'))}</th><th>${esc(t('drawer.status'))}</th><th>${esc(t('auto.thTime'))}</th><th></th></tr>${runs
		.map(
			(r) =>
				`<tr><td>${esc(autoTrig(r))}</td><td>${cmd(r)}${r.sent && r.sent !== 'no-session' ? `<div class="muted small">${esc(t('auto.sent'))}</div>` : r.sent === 'no-session' ? `<div class="muted small">${esc(t('auto.notSent'))}</div>` : ''}</td><td>${autoStateChip(r)}${r.exit !== null && r.exit !== undefined && r.state === 'fail' ? ` <span class="muted small">exit ${esc(String(r.exit))}</span>` : ''}</td><td title="${esc(r.at ? new Date(r.at).toLocaleString(LANG) : '')}">${esc(autoSpan(r))}</td><td><div class="auto-acts">${autoActs(c.key, r)}</div></td></tr>`,
		)
		.join('')}</table></div>`;
}
/** Board polls keep the drawer's Automations section current; the rest of the Overview stays as it was drawn. */
function syncAutoSec(c) {
	const el = $('#ovAuto');
	if (!el || activeTab !== 'overview') return;
	const html = autoSecHtml(c);
	if (el.dataset.html !== html) {
		el.outerHTML = html;
		$('#ovAuto').dataset.html = html;
	}
}
async function showRunLog(id, title) {
	let text;
	try {
		const res = await fetch(`/api/runs/${encodeURIComponent(id)}/log`, { headers: keyHeaders() });
		if (!res.ok) throw new Error(t('auto.noLog'));
		text = await res.text();
	} catch (err) {
		return toast(err.message);
	}
	$('#logTitle').textContent = title || t('auto.log');
	$('#logText').textContent = text || t('auto.emptyLog');
	openModal($('#logModal'));
	$('#logText').scrollTop = $('#logText').scrollHeight;
	$('#logClose').focus();
}
$('#logClose').addEventListener('click', () => closeModal($('#logModal')));
$('#logModal').addEventListener('click', (e) => e.target.id === 'logModal' && closeModal($('#logModal')));
// One handler for the drawer, In Review and Settings: the user's OK, the log, Run again.
document.addEventListener('click', async (e) => {
	const b = e.target.closest('[data-autodec], [data-runlog], [data-rerun]');
	if (!b) return;
	const key = b.dataset.key;
	if (b.dataset.runlog) {
		const r = (cardByKey(key) && (cardByKey(key).autoRuns || []).find((x) => x.id === b.dataset.run)) || (autoData && autoData.runs.find((x) => x.id === b.dataset.run));
		return showRunLog(b.dataset.run, r ? `${autoTrig(r)} · ${r.cmd.split('\n')[0]}` : '');
	}
	b.disabled = true;
	try {
		if (b.dataset.autodec) await api(`/api/cards/${encodeURIComponent(key)}/automation`, { method: 'POST', body: { run: b.dataset.run, decision: b.dataset.autodec } });
		else await api(`/api/cards/${encodeURIComponent(key)}/automation/rerun`, { method: 'POST', body: { trigger: b.dataset.rerun } });
	} catch (err) {
		toast(err.message);
	}
	b.disabled = false;
	refresh();
});

function cardHtml(c, inPane) {
	// A card not started sits in the Backlog column: no chip repeats the word.
	const kind = c.kind === 'board' && !c.jobId && !c.hosted ? '' : kindLabel(c);
	// A hosted card says who started it instead of the terminal kind; its worktree chip names the branch, so the plain branch is not repeated.
	const kindText = c.hosted ? t('card.hostedChip') : kind;
	const wtText = c.worktree ? (c.hosted && c.worktree.branch) || c.worktree.name : '';
	const showBranch = c.branch && c.branch !== 'HEAD' && !(c.hosted && wtText === c.branch);
	const reviewChip = c.review ? `<button type="button" class="chip click" data-review="${esc(c.review.key)}" title="${esc(t('card.reviewTip', { agent: agentLabel(c.review.agent) }))}">${esc(t('card.reviewChip'))}</button>` : '';
	const pct = c.progress ? Math.round((100 * c.progress.done) / c.progress.total) : null;
	const comm = [];
	if (c.messages.subagent) comm.push(`↔ ${c.messages.subagent}`);
	if (c.messages.session) comm.push(t('card.commSession', { n: c.messages.session }));
	const doing = (c.spec && c.spec.doing) || c.lastPrompt || c.intent;
	return `<div class="card ${c.key === detailKey ? 'selected' : ''} ${c.archived ? 'archived' : ''} ${inPane ? 'open-in-pane' : ''}" data-key="${esc(c.key)}" draggable="true" role="group" tabindex="0" aria-keyshortcuts="${editable(c) ? 'Enter I E' : 'Enter I'}" aria-label="${esc(t('card.aria', { title: c.title || c.name, state: stateText(c) }))}" title="${esc(t('card.tip'))}">
		<div class="card-top"><div class="card-name">${esc(c.title || c.name)}</div><button class="info" data-info="${esc(c.key)}" title="${esc(t('card.infoTip'))}" aria-label="${esc(t('card.infoTip'))}">ⓘ</button></div>
		<div class="card-meta">${boardStateChip(c)}${autoChip(c)}${staleChip(c)}${reviewedMark(c)}${kindText ? `<span class="chip">${esc(kindText)}</span>` : ''}${reviewChip}${c.worktree ? `<span class="chip wt" title="${esc(t('card.wtTip', { path: short(c.worktree.path), repo: short(c.repo) }))}">⑂ ${esc(wtText)}</span>` : ''}${c.live === false && c.kind !== 'board' && c.column !== 'done' ? `<span>${esc(t('card.ended'))}</span>` : ''}
			<span title="${esc(c.cwd)}">${esc(tail2(short(c.cwd)))}</span>${showBranch ? `<span class="mono">${esc(c.branch)}</span>` : ''}</div>
		${pct !== null ? `<div class="progress" title="${esc(t('card.tasks', c.progress))}"><div style="width:${pct}%"></div></div><div class="card-meta">${esc(t('card.tasks', c.progress))}</div>` : ''}
		${c.checks ? `<div class="card-meta"><span class="chip checks ${c.checks.done === c.checks.total ? 'done' : ''}" title="${esc(t('card.checksTip', c.checks))}">${c.checks.done === c.checks.total ? '✓ ' : ''}${c.checks.done}/${c.checks.total}</span></div>` : ''}
		${c.needs.length ? `<div class="card-needs">${esc(needText(c.needs[0]))}</div>` : ''}
		${c.result && !c.needs.length ? `<div class="card-result">${esc(c.result)}</div>` : ''}
		${!c.needs.length && !c.result && doing ? `<div class="card-text">${esc(doing)}</div>` : ''}
		${c.agentNote ? `<div class="card-note" title="${esc(t('card.noteTip'))}"><b>${esc(t('note.' + c.agentNote.state))}</b>${c.agentNote.note ? ' · ' + esc(c.agentNote.note) : ''}</div>` : ''}
		${c.proposedBy ? `<div class="card-meta"><span class="chip" title="${esc(t('card.proposedTip'))}">${esc(t('card.proposed', { name: c.proposedBy.name }))}</span></div>` : ''}
		${labelsHtml(c)}
		${subsHtml(c)}
		${cardLinksHtml(c)}
		<div class="card-meta">${diffstatHtml(c)}${c.unread ? `<span title="${esc(t('card.unreadTip', { n: c.unread }))}">✉ ${c.unread}</span>` : ''}${comm.map((x) => `<span title="${esc(x.startsWith('↔') ? t('card.msgSubTip') : t('card.msgSessionTip'))}">${esc(x)}</span>`).join('')}<span class="spacer"></span><span>${esc(ago(c.updatedAt))}</span>${avatarHtml(c, 20, { you: c.column === 'needs' })}</div>
	</div>`;
}

$('#board').addEventListener('click', (e) => {
	const cm = e.target.closest('.col-more');
	if (cm) return openColMenu(cm);
	if (e.target.closest('[data-showmore]')) {
		doneExpanded = true;
		return renderBoard();
	}
	const sub = e.target.closest('[data-sub]');
	if (sub) {
		highlightTool = sub.dataset.tool || null;
		subFilter = 'all';
		return openDetails(sub.dataset.sub, 'agents');
	}
	const info = e.target.closest('[data-info]');
	if (info) return openDetails(info.dataset.info);
	const ch = e.target.closest('[data-changes]');
	if (ch) return openDetails(ch.dataset.changes, 'changes');
	const ov = e.target.closest('[data-overlap]');
	if (ov) return openOverlap(ov.dataset.overlap, ov);
	const rv = e.target.closest('[data-review]');
	if (rv) return openCardPane(rv.dataset.review);
	if (e.target.closest('[data-pr]')) return; // the link opens the pull request; the card stays as it is
	const lb = e.target.closest('[data-label]');
	if (lb) return toggleLabelFilter(lb.dataset.label); // a second click takes it out again
	const card = e.target.closest('.card');
	if (card) openCardPane(card.dataset.key);
});
// Keyboard (UX-8): Enter on a focused card opens its terminal, `i` its details, `e` edits a task that has not started.
$('#board').addEventListener('keydown', (e) => {
	const card = e.target.classList && e.target.classList.contains('card') ? e.target : null;
	if (!card || e.ctrlKey || e.metaKey || e.altKey) return;
	if (e.key === 'Enter') {
		e.preventDefault();
		openCardPane(card.dataset.key);
	} else if (e.key === 'i' || e.key === 'I') {
		e.preventDefault();
		openDetails(card.dataset.key);
	} else if ((e.key === 'e' || e.key === 'E') && editable(cardByKey(card.dataset.key))) {
		e.preventDefault();
		openTaskEdit(card.dataset.key);
	}
});
$('#board').addEventListener('dragstart', (e) => {
	const card = e.target.closest('.card');
	if (!card) return;
	e.dataTransfer.setData('text/x-card-key', card.dataset.key);
	e.dataTransfer.effectAllowed = 'copy';
	showPanel(true);
});
$('#filter').addEventListener('input', renderBoard);
$('#board').addEventListener('click', (e) => {
	if (!e.target.closest('[data-clear-search]')) return;
	$('#filter').value = '';
	renderBoard();
	$('#filter').focus();
});
$('#showArchived').addEventListener('change', renderBoard);
$('#groupRepo').checked = store.get('cb_group', false);
$('#groupRepo').addEventListener('change', () => {
	store.set('cb_group', $('#groupRepo').checked);
	renderBoard();
});

// =====================================================================================
// Details drawer (covers the board only)
// =====================================================================================
function openDetails(key, tab) {
	const c = cardByKey(key);
	if (!c) return;
	detailKey = c.key;
	detailJob = c.jobId;
	$('#drawer').hidden = false;
	renderBoard();
	renderDrawerHead(c);
	showTab(tab || activeTab);
}
function closeDetails() {
	closeDrawerMenu(false);
	detailKey = null;
	$('#drawer').hidden = true;
	renderBoard();
}
$('#dClose').addEventListener('click', closeDetails);

function renderDrawerHead(c) {
	$('#dTitle').textContent = c.title || c.name;
	$('#dAvatar').innerHTML = avatarHtml(c, 24);
	$('#dChangesCount').textContent = c.changes && c.changes.files ? c.changes.files : '';
	$('#dSub').textContent = [c.jobId && t('drawer.subJob', { id: c.jobId }), c.sessionId && t('drawer.subSession', { id: c.sessionId.slice(0, 8) }), short(c.cwd), c.branch, c.model]
		.filter(Boolean)
		.join(' · ');
	syncDrawerLabels(c);
	// U16: one primary action by state, at most two secondary ones, the rest in the ⋯ menu.
	const notStarted = c.kind === 'board' && !c.jobId && !c.hosted;
	const review = reviewAction(c);
	const inReview = !!review;
	const acts = [];
	if (review === 'answer') acts.push(`<button class="btn primary" data-act="answer" title="${esc(t('review.answerTip'))}">${esc(t('review.answer'))}</button>`);
	else if (review === 'done') acts.push(`<button class="btn primary" data-act="done" title="${esc(t('review.doneTip'))}">✓ ${esc(t('review.done'))}</button>`);
	else acts.push(`<button class="btn primary" data-act="terminal">${esc(t(notStarted ? 'drawer.start' : 'drawer.openTerminal'))}</button>`);
	if (notStarted) acts.push(`<button class="btn" data-act="edit" title="${esc(t('edit.tip'))}">${esc(t('edit.button'))}</button>`);
	if (inReview) acts.push(`<button class="btn" data-act="terminal">${esc(t('drawer.openTerminal'))}</button>`);
	// Phase 2b: a read-only second opinion from the other agent, with this card's diff.
	if (c.kind !== 'board' && reviewers().length) acts.push(`<button class="btn" data-act="ask" title="${esc(t('ask.tip'))}">${esc(t('ask.button'))}</button>`);
	acts.push(`<button type="button" class="btn icon" id="dMore" aria-haspopup="menu" aria-expanded="${!$('#drawerMenu').hidden}" title="${esc(t('drawer.more'))}" aria-label="${esc(t('drawer.more'))}">⋯</button>`);
	const html = acts.join('');
	const box = $('#dActions');
	if (box.dataset.html !== html) {
		box.innerHTML = html;
		box.dataset.html = html;
	}
}

// ---------- drawer labels (U14): the chip input under the title saves at once ----------
let drawerLabels = null;
let drawerLabelsKey = null;
let labelPending = null; // { key, seq } while a change waits for its save or is being saved
let labelSeq = 0;
const labelTimers = new Map(); // per card key: a change on another card must not cancel this card's save (CR-51)
function syncDrawerLabels(c) {
	if (!drawerLabels) drawerLabels = labelInput($('#dLabels'), { onChange: queueLabelSave, label: t('label.title') });
	// The poll must not reset what the user is typing or what is still being saved.
	const mine = labelPending && labelPending.key === c.key;
	if (drawerLabelsKey === c.key && (mine || drawerLabels.focused())) return;
	drawerLabelsKey = c.key;
	const now = drawerLabels.get();
	if (now.length !== (c.labels || []).length || now.some((l, i) => l !== c.labels[i])) drawerLabels.set(c.labels || []);
}
function queueLabelSave(list) {
	const key = drawerLabelsKey;
	const seq = ++labelSeq;
	labelPending = { key, seq };
	clearTimeout(labelTimers.get(key));
	labelTimers.set(key, setTimeout(async () => {
		labelTimers.delete(key);
		const c = cardByKey(key);
		try {
			const r = await api(`/api/cards/${encodeURIComponent(key)}/labels`, { method: 'PUT', body: { labels: list } });
			if (c) c.labels = r.labels;
			if (labelPending && labelPending.seq === seq) labelPending = null;
			renderBoard();
		} catch (err) {
			toast(err.message);
			if (labelPending && labelPending.seq === seq) labelPending = null;
			if (c && drawerLabelsKey === key) drawerLabels.set(c.labels || []); // show what the board really has
		}
	}, 300));
}

// ---------- drawer ⋯ menu (U16): same look and keys as the pane menu ----------
function drawerMenuHtml(c) {
	const item = (act, key, tip, danger) => `<button type="button" class="menu-item${danger ? ' danger-text' : ''}" role="menuitem" data-act="${act}"${tip ? ` title="${esc(t(tip))}"` : ''}>${esc(t(key))}</button>`;
	const results = reviewAction(c) === 'answer' && c.needs.some((n) => n.kind === 'result');
	const work = [results && item('done', 'review.doneResults', 'review.doneTip'), c.cwd && c.kind !== 'board' && item('editor', 'editor.open', 'editor.tip'), canConverse(c) && item('converse', 'drawer.converse', 'drawer.converseTip')].filter(Boolean);
	const organise = [editable(c) && item('edit', 'edit.button', 'edit.tip'), item(c.archived ? 'unarchive' : 'archive', c.archived ? 'drawer.unarchive' : 'drawer.archive', 'drawer.archiveTip')].filter(Boolean);
	const danger = [c.jobId && c.live && c.kind === 'background' && item('stop', 'drawer.stop', null, true), removable(c) && item('remove', 'drawer.remove', 'drawer.removeTip', true)].filter(Boolean);
	return [['drawer.grpWork', work], ['drawer.grpOrganise', organise], ['drawer.grpDanger', danger]]
		.filter(([, items]) => items.length)
		.map(([key, items]) => `<div role="group" aria-label="${esc(t(key))}"><div class="menu-group" aria-hidden="true">${esc(t(key))}</div>${items.join('')}</div>`)
		.join('<div class="menu-sep" role="separator"></div>');
}
function closeDrawerMenu(refocus) {
	const btn = $('#dMore');
	$('#drawerMenu').hidden = true;
	if (btn) {
		btn.setAttribute('aria-expanded', 'false');
		if (refocus) btn.focus();
	}
}
function toggleDrawerMenu(btn) {
	const c = cardByKey(detailKey);
	if (!c) return;
	if (!$('#drawerMenu').hidden) return closeDrawerMenu(true);
	closeFilterPop(false);
	const menu = $('#drawerMenu');
	menu.innerHTML = drawerMenuHtml(c);
	btn.setAttribute('aria-expanded', 'true');
	menu.hidden = false;
	const r = btn.getBoundingClientRect();
	menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
	menu.style.top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - menu.offsetHeight - 8)) + 'px';
	menu.querySelector('.menu-item').focus();
}
$('#drawerMenu').addEventListener('click', (e) => {
	const a = e.target.closest('[data-act]');
	if (!a) return;
	closeDrawerMenu(true);
	drawerAct(a.dataset.act);
});
$('#drawerMenu').addEventListener('keydown', (e) => {
	const items = [...$('#drawerMenu').querySelectorAll('.menu-item')];
	const at = items.indexOf(document.activeElement);
	if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
		e.preventDefault();
		items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
	} else if (e.key === 'Tab') {
		e.preventDefault();
		closeDrawerMenu(true);
	}
});
document.addEventListener('mousedown', (e) => {
	if (!$('#drawerMenu').hidden && !e.target.closest('#drawerMenu') && !e.target.closest('#dMore')) closeDrawerMenu(false);
});

$('#dActions').addEventListener('click', (e) => {
	if (e.target.closest('#dMore')) return toggleDrawerMenu(e.target.closest('#dMore'));
	const b = e.target.closest('[data-act]');
	if (b) drawerAct(b.dataset.act);
});
async function drawerAct(act) {
	const c = cardByKey(detailKey);
	if (!act || !c) return;
	try {
		if (act === 'terminal') return openCardPane(c.key);
		if (act === 'converse') return openConverse(c.key);
		if (act === 'editor') return openEditor(c);
		if (act === 'done') return markDone(c.key);
		if (act === 'answer') return openReviewItem(c.key);
		if (act === 'edit') return openTaskEdit(c.key);
		if (act === 'ask') {
			const picks = reviewers();
			const got = await askDialog({
				title: t('ask.title'),
				input: { multiline: true, value: t('ask.default'), label: t('ask.prompt') },
				choices: picks.map((id) => ({ value: id, label: AGENT_LABELS[id] })),
				choice: picks.includes(askTarget(c)) ? askTarget(c) : picks[0],
				choicesLabel: t('ask.reviewer'),
				confirm: t('ask.send'),
			});
			if (!got) return;
			const r = await api(`/api/cards/${encodeURIComponent(c.key)}/ask`, { method: 'POST', body: { question: got.input, agent: got.choice } });
			await refresh();
			return openAndStart('card:' + r.id);
		}
		if (act === 'stop') {
			if (!(await askDialog({ title: t('drawer.stop'), body: t('drawer.confirmStop', { name: c.name }), confirm: t('drawer.stop'), danger: true }))) return;
			const r = await api(`/api/cards/${encodeURIComponent(c.key)}/stop`, { method: 'POST' });
			toast(r.output || t('drawer.stopped'));
		} else if (act === 'remove') {
			const backlog = c.kind === 'board' && !c.jobId && !c.hosted;
			if (!(await askDialog({ title: t('drawer.remove'), body: backlog ? t('drawer.confirmDelete') : t('drawer.confirmRemove', { name: c.title || c.name }), confirm: t('drawer.remove'), danger: true }))) return;
			if (await removeSession(c)) closeDetails();
		} else {
			await api(`/api/cards/${encodeURIComponent(c.key)}/${act}`, { method: 'POST' });
			toast(t(act === 'archive' ? 'drawer.archived' : 'drawer.unarchived'));
		}
	} catch (err) {
		toast(err.message);
	}
	refresh();
}

/** `claude rm`, then at most one override the CLI itself offered, each behind its own confirm. True when removed. */
/** Cards Remove works on: Claude background sessions, Codex sessions (with the CLI), board cards. */
function removable(c) {
	if (c.kind === 'board' || c.hosted) return true;
	if (c.agent === 'codex') return !!(board.clis && board.clis.codex);
	if (observedUi(c)) return false; // their own delete commands delete the conversation (Phase 5: observed only)
	return !!(c.jobId && c.kind === 'background');
}
async function removeSession(c) {
	let force;
	let writerUnknown = false;
	for (;;) {
		try {
			const r = await api(`/api/cards/${encodeURIComponent(c.key)}/remove`, { method: 'POST', body: { ...(force ? { force } : {}), ...(writerUnknown ? { writerUnknown } : {}) } });
			toast(r.output || t('drawer.removed'));
			return true;
		} catch (err) {
			const d = err.data || {};
			if (d.code === 'writer-unknown' && !writerUnknown) {
				if (!(await askDialog({ title: t('drawer.remove'), body: t('pane.writerUnknown'), confirm: t('dlg.continue'), danger: true }))) return false;
				writerUnknown = true;
				continue;
			}
			if (d.code !== 'rm-refused' || force) throw err;
			// Claude names discard/worktree overrides; a Codex task offers deleting ignored files, or keeping the worktree.
			force = d.offer.discard ? 'discard' : d.offer.worktree ? 'worktree' : d.offer.ignored ? 'ignored' : d.offer.keep ? 'keep' : null;
			if (!force) {
				await askDialog({ title: t('drawer.remove'), body: t('drawer.removeRefused', { output: d.output }), cancel: null });
				return false;
			}
			const ask = { discard: 'drawer.confirmDiscard', worktree: 'drawer.confirmForceWt', ignored: 'drawer.confirmIgnored', keep: 'drawer.confirmKeepWt' }[force];
			const sure = (key) => askDialog({ title: t('drawer.remove'), body: t(key, { output: d.output }), confirm: t('dlg.continue'), danger: true });
			if (!(await sure(ask))) {
				// Not deleting the ignored files: offer the other way out, keeping the worktree.
				if (force !== 'ignored' || !d.offer.keep || !(await sure('drawer.confirmKeepWt'))) return false;
				force = 'keep';
			}
		}
	}
}

// ---------- modal dialogs: focus trap, Esc and focus return (CR-44) ----------
// Declared before closeModal, which ends an edit (feature U, below New task).
let taskEdit = null; // { key, before } while the New task dialog edits a card
let newDraft = null; // the New task form as it was before the edit
const modalStack = []; // open modals, the top one last: only the top one takes Tab and Esc
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
/**
 * Shows a .modal-backdrop as a modal dialog. Tab stays inside it; Esc calls onEscape (default: closeModal);
 * onKey sees the other keys first. closeModal returns the focus to the element that had it before.
 */
function openModal(el, { onEscape, onKey } = {}) {
	if (modalStack.some((m) => m.el === el)) return;
	const entry = { el, opener: document.activeElement };
	entry.keys = (e) => {
		if (modalStack[modalStack.length - 1] !== entry || e.isComposing) return;
		if (e.key === 'Escape') {
			// An open label list closes first (labelInput handles that Esc).
			if (document.activeElement && document.activeElement.matches('.li-text[aria-expanded="true"]')) return;
			e.preventDefault();
			e.stopPropagation();
			return onEscape ? onEscape() : closeModal(el);
		}
		if (onKey && onKey(e)) return;
		if (e.key !== 'Tab') return;
		const items = [...el.querySelectorAll(FOCUSABLE)].filter((x) => !x.hidden && !x.disabled && x.offsetParent);
		if (!items.length) return;
		const at = items.indexOf(document.activeElement);
		const next = e.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : at < 0 || at === items.length - 1 ? 0 : at + 1;
		e.preventDefault();
		items[next].focus();
	};
	// Capture on the document: the board's own shortcuts and Esc handlers must not see keys meant for the dialog.
	document.addEventListener('keydown', entry.keys, true);
	modalStack.push(entry);
	el.hidden = false;
}
function closeModal(el) {
	el.hidden = true;
	if (el.id === 'newModal' && taskEdit) endTaskEdit(); // Save, Cancel, ✕ and Esc all end an edit here
	const at = modalStack.findIndex((m) => m.el === el);
	if (at < 0) return;
	const [entry] = modalStack.splice(at, 1);
	document.removeEventListener('keydown', entry.keys, true);
	// The opener may be gone by now (a re-rendered list).
	if (entry.opener && entry.opener.isConnected && entry.opener.focus) entry.opener.focus();
}

// ---------- in-app dialog: replaces the browser's prompt, confirm and alert (UX-13) ----------
let dialogQueue = Promise.resolve();
/**
 * One modal for every question. Options: title, body, input { label, placeholder, value, multiline, required },
 * fields [{ name, label, value, required, maxlength }] (more labelled one-line boxes), checks [{ name, label, checked }],
 * choices [{ value, label }] (+ `choice`: the preselected value), remember { key, label }, confirm, cancel (null: no
 * Cancel button, an alert), danger.
 * Resolves null on cancel; true when it only confirms; the text for an input; the value for choices; { input, choice }
 * for both; { fields, checks, choice } when fields or checks are given (fields and checks keyed by name).
 * `remember`: a ticked box stores `key` and later calls resolve true without showing.
 * Dialogs queue, so two asked at once (several panes restoring) appear one after the other.
 */
function askDialog(opts) {
	if (opts.remember && store.get(opts.remember.key, false)) return Promise.resolve(true);
	const run = () =>
		new Promise((resolve) => {
			const m = $('#askModal');
			const form = $('#askForm');
			const input = opts.input && (opts.input.multiline ? $('#askMulti') : $('#askText'));
			const required = !opts.input || opts.input.required !== false;
			$('#askTitle').textContent = opts.title || t('dlg.confirmTitle');
			$('#askBody').textContent = opts.body || '';
			$('#askBody').hidden = !opts.body;
			$('#askText').hidden = $('#askMulti').hidden = true;
			// UX4: a visible label names the box; a box without one keeps the title as its name.
			const label = $('#askLabel');
			label.hidden = !(input && opts.input.label);
			label.textContent = (input && opts.input.label) || '';
			$('#askText').removeAttribute('aria-label');
			$('#askMulti').removeAttribute('aria-label');
			if (input) {
				input.hidden = false;
				input.value = opts.input.value || '';
				input.placeholder = opts.input.placeholder || '';
				label.htmlFor = input.id;
				if (!opts.input.label) input.setAttribute('aria-label', opts.title || '');
			}
			const fieldBox = $('#askFields');
			fieldBox.innerHTML = (opts.fields || [])
				.map((x, i) => `<label for="askField${i}">${esc(x.label)}</label><input class="input h10 ask-field" id="askField${i}" data-ask-field="${esc(x.name)}" autocomplete="off"${x.maxlength ? ` maxlength="${x.maxlength}"` : ''} />`)
				.join('');
			fieldBox.hidden = !(opts.fields && opts.fields.length);
			const fields = [...fieldBox.querySelectorAll('[data-ask-field]')];
			fields.forEach((el, i) => (el.value = opts.fields[i].value || ''));
			const checkBox = $('#askChecks');
			checkBox.innerHTML = (opts.checks || []).map((x) => `<label class="toggle"><input type="checkbox" data-ask-check="${esc(x.name)}"${x.checked ? ' checked' : ''} /> <span>${esc(x.label)}</span></label>`).join('');
			checkBox.hidden = !(opts.checks && opts.checks.length);
			const structured = !!(opts.fields || opts.checks);
			const box = $('#askChoices');
			box.hidden = !(opts.choices && opts.choices.length);
			box.querySelectorAll('label').forEach((x) => x.remove());
			$('#askChoicesLabel').textContent = opts.choicesLabel || opts.title || '';
			(opts.choices || []).forEach((ch, i) => {
				const l = document.createElement('label');
				l.className = 'toggle';
				const r = document.createElement('input');
				r.type = 'radio';
				r.name = 'askChoice';
				r.value = ch.value;
				r.checked = opts.choice !== undefined ? ch.value === opts.choice : i === 0;
				l.append(r, ' ', document.createTextNode(ch.label));
				box.append(l);
			});
			$('#askRemember').hidden = !opts.remember;
			$('#askRememberBox').checked = false;
			if (opts.remember) $('#askRemember span').textContent = opts.remember.label;
			const ok = $('#askOk');
			const cancel = $('#askCancel');
			ok.textContent = opts.confirm || t('dlg.ok');
			ok.classList.toggle('danger', !!opts.danger);
			ok.classList.toggle('primary', !opts.danger);
			cancel.textContent = opts.cancel || t('misc.cancel');
			cancel.hidden = opts.cancel === null;
			const sync = () => (ok.disabled = (!!input && required && !input.value.trim()) || fields.some((el, i) => opts.fields[i].required !== false && !el.value.trim()));
			sync();
			const done = (v) => {
				form.removeEventListener('submit', onSubmit);
				cancel.removeEventListener('click', onCancel);
				if (input) input.removeEventListener('input', sync);
				fieldBox.removeEventListener('input', sync);
				closeModal(m);
				resolve(v);
			};
			const onSubmit = (e) => {
				e.preventDefault();
				if (ok.disabled) return;
				if (opts.remember && $('#askRememberBox').checked) store.set(opts.remember.key, true);
				const choice = opts.choices && opts.choices.length ? (box.querySelector('input:checked') || {}).value : undefined;
				const text = input ? input.value.trim() : undefined;
				if (structured)
					return done({
						fields: Object.fromEntries(fields.map((el) => [el.dataset.askField, el.value.trim()])),
						checks: Object.fromEntries([...checkBox.querySelectorAll('[data-ask-check]')].map((el) => [el.dataset.askCheck, el.checked])),
						choice,
					});
				done(input && choice !== undefined ? { input: text, choice } : input ? text : choice !== undefined ? choice : true);
			};
			const onCancel = () => done(null);
			const onKey = (e) => {
				if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target === input) {
					e.preventDefault();
					form.requestSubmit();
					return true;
				}
			};
			form.addEventListener('submit', onSubmit);
			cancel.addEventListener('click', onCancel);
			if (input) input.addEventListener('input', sync);
			fieldBox.addEventListener('input', sync);
			openModal(m, { onEscape: onCancel, onKey });
			if (input) input.focus();
			else if (fields.length) fields[0].focus();
			// A confirm that destroys something gets no default focus on its confirm button.
			else if (opts.choices && opts.choices.length) (box.querySelector('input:checked') || box.querySelector('input')).focus();
			else (opts.danger && opts.cancel !== null ? cancel : ok).focus();
		});
	const next = dialogQueue.then(run);
	dialogQueue = next;
	return next;
}

/** `action` = { label, run }: one button in the toast, for a message the user may want to follow up. */
function toast(text, action) {
	const el = document.createElement('div');
	el.className = 'toast';
	el.textContent = text;
	if (action) {
		const b = document.createElement('button');
		b.type = 'button';
		b.textContent = action.label;
		b.onclick = () => (el.remove(), action.run());
		el.append(' ', b);
	}
	document.body.appendChild(el);
	setTimeout(() => el.remove(), action ? 8000 : 4000);
}

$('#dTabs').addEventListener('click', (e) => {
	const b = e.target.closest('[data-tab]');
	if (b) showTab(b.dataset.tab);
});
// UX18: a tablist; arrows, Home and End move between tabs and open them (automatic activation).
$('#dTabs').addEventListener('keydown', (e) => {
	const tabs = [...$('#dTabs').querySelectorAll('[role="tab"]')].filter((b) => b.offsetParent);
	const at = tabs.indexOf(document.activeElement);
	if (at < 0) return;
	const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
	if (to === undefined) return;
	e.preventDefault();
	const b = tabs[(to + tabs.length) % tabs.length];
	showTab(b.dataset.tab);
	b.focus();
});
function showTab(tab) {
	activeTab = tab;
	$('#dTabs')
		.querySelectorAll('[role="tab"]')
		.forEach((b) => {
			const on = b.dataset.tab === tab;
			b.classList.toggle('active', on);
			b.setAttribute('aria-selected', String(on));
			b.tabIndex = on ? 0 : -1;
		});
	for (const t of ['overview', 'spec', 'agents', 'timeline', 'changes']) $('#tab-' + t).hidden = t !== tab;
	const c = cardByKey(detailKey);
	if (!c) return;
	if (tab === 'overview') renderOverview(c);
	if (tab === 'spec') renderSpec(c);
	if (tab === 'agents' || tab === 'timeline') renderDetail(c, tab);
	if (tab === 'changes') renderChanges(c);
}

// Changes tab (plan changes-view P1). Board polls re-read the open tab, but only after CHANGES_TTL.
const CHANGES_TTL = 10000;
let changesPolling = false;
let changesMode = store.get('cb_changes_mode', 'branch');
let changesView = { key: null, mode: null, repo: null, at: 0, data: null, error: null };
async function renderChanges(c, force) {
	const el = $('#tab-changes');
	if (c.kind === 'board' && !c.jobId) return (el.innerHTML = `<div class="muted">${esc(t('misc.afterStart'))}</div>`);
	if (changesView.key !== c.key) changesView = { key: null, mode: null, repo: null, at: 0, data: null, error: null };
	const same = changesView.key === c.key && changesView.mode === changesMode;
	if (same && !force && Date.now() - changesView.at < CHANGES_TTL) return drawChanges(el);
	if (!same) el.innerHTML = `<div class="muted">${esc(t('misc.loading'))}</div>`;
	const key = c.key;
	const mode = changesMode;
	const repo = changesView.repo;
	let data = null;
	let error = null;
	let repos = null;
	try {
		data = await api(`/api/cards/${encodeURIComponent(key)}/changes?mode=${mode}${repo ? '&repo=' + encodeURIComponent(repo) : ''}`);
		repos = data.repos;
	} catch (e) {
		error = e.message;
		repos = e.data && e.data.repos;
	}
	if (detailKey !== key || changesMode !== mode || changesView.repo !== repo) return; // the user moved on while git ran
	changesView = { key, mode, repo: (data && data.repo) || repo, repos, at: Date.now(), data, error };
	drawChanges(el);
}
function drawChanges(el) {
	const { data, error } = changesView;
	const tabs = repoTabsHtml(changesView.repos, changesView.repo || (data && data.repo), 'data-crepo');
	const seg = `<div class="seg" role="group" aria-label="${esc(t('changes.mode'))}">${['uncommitted', 'branch']
		.map((m) => `<button type="button" class="seg-btn" data-cmode="${m}" aria-pressed="${m === changesMode}" title="${esc(t('changes.' + m + 'Tip'))}">${esc(t('changes.' + m))}</button>`)
		.join('')}</div>`;
	const head = (extra) =>
		`<div class="changes-head">${seg}${extra || ''}<span class="spacer"></span><button class="btn small" data-crefresh>${esc(t('changes.refresh'))}</button><button class="btn small primary" data-cpane>${esc(t('changes.openPane'))}</button></div>`;
	if (error) return (el.innerHTML = tabs + head() + `<div class="form-error">${esc(error)}</div>`);
	const d = data;
	const sum = baseLabelHtml(d);
	if (!d.files.length) return (el.innerHTML = tabs + head(sum) + `<div class="muted" style="margin-top:12px">${esc(t('changes.none'))}</div>`);
	const groups = new Map();
	for (const f of d.files) {
		const i = f.path.lastIndexOf('/');
		const dir = i < 0 ? '' : f.path.slice(0, i + 1);
		if (!groups.has(dir)) groups.set(dir, []);
		groups.get(dir).push(f);
	}
	const row = (f) => {
		const name = f.path.slice(f.path.lastIndexOf('/') + 1);
		const from = f.oldPath ? `<span class="muted"> ← ${esc(f.oldPath)}</span>` : '';
		const nums = f.binary ? `<span class="muted">${esc(t('changes.binary'))}</span>` : `${f.add ? `<span class="add">+${f.add}</span>` : ''} ${f.del ? `<span class="del">−${f.del}</span>` : ''}`;
		return `<button type="button" class="cfile" data-cfile="${esc(f.path)}" title="${esc(t('changes.fileTip', { path: f.path }))}"><span class="cst cst-${f.status === '?' ? 'u' : f.status.toLowerCase()}" title="${esc(t('changes.st.' + (f.status === '?' ? 'u' : f.status)))}">${f.status === '?' ? 'U' : esc(f.status)}</span><span class="cname" title="${esc(f.path)}">${esc(name)}${from}</span><span class="cnum">${nums}</span></button>`;
	};
	el.innerHTML =
		tabs +
		head(sum) +
		`<div class="changes-total mono"><span class="add">+${d.totals.add}</span> <span class="del">−${d.totals.del}</span> · ${esc(tn('changes.files', d.totals.files))}</div>` +
		[...groups].map(([dir, fs]) => `<div class="cdir mono">${esc(dir || './')}</div>${fs.map(row).join('')}`).join('') +
		(d.untrackedCut ? `<div class="muted" style="margin-top:8px">${esc(t('changes.cut'))}</div>` : '');
}
$('#tab-changes').addEventListener('click', (e) => {
	const c = cardByKey(detailKey);
	if (!c) return;
	const m = e.target.closest('[data-cmode]');
	if (m && m.dataset.cmode !== changesMode) {
		changesMode = m.dataset.cmode;
		store.set('cb_changes_mode', changesMode);
		return renderChanges(c);
	}
	if (e.target.closest('[data-crefresh]')) renderChanges(c, true);
	const bb = e.target.closest('[data-base]');
	if (bb) return openBasePicker(c.key, changesView.repo || (changesView.data && changesView.data.repo), bb, () => renderChanges(c, true));
	if (e.target.closest('[data-cpane]')) openChangesPane(c.key, changesView.repo);
	const cf = e.target.closest('[data-cfile]');
	if (cf) openChangesPane(c.key, changesView.repo || (changesView.data && changesView.data.repo), { file: cf.dataset.cfile, mode: changesMode });
	const r = e.target.closest('[data-crepo]');
	if (r && r.dataset.crepo !== changesView.repo) {
		changesView.repo = r.dataset.crepo;
		renderChanges(c, true);
	}
});

function list(items) {
	return items && items.length ? `<ul class="clean">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<div class="muted">—</div>';
}
function copyable(text) {
	return `<span class="copy mono" data-copy="${esc(text)}" title="${esc(t('misc.copyTip'))}">${esc(text)}</span>`;
}
document.addEventListener('click', (e) => {
	const el = e.target.closest('[data-copy]');
	if (el) navigator.clipboard.writeText(el.dataset.copy).then(() => toast(t('misc.copied')));
});

/** PM-F13: the card's "Done when" lines as checkboxes. A tick saves at once, keyed by the line's text. */
function checklist(c) {
	const items = (c.spec && c.spec.done) || [];
	if (!items.length) return '<span class="muted">—</span>';
	const on = (c.checks && c.checks.items) || {};
	return `<ul class="checklist" data-ckey="${esc(c.key)}">${items.map((x) => `<li><label class="toggle"><input type="checkbox" data-check="${esc(x)}" ${on[x] ? 'checked' : ''} /> <span>${esc(x)}</span></label></li>`).join('')}</ul>`;
}
document.addEventListener('change', async (e) => {
	const box = e.target.closest && e.target.closest('input[data-check]');
	if (!box) return;
	const key = box.closest('[data-ckey]').dataset.ckey;
	try {
		await api(`/api/cards/${encodeURIComponent(key)}/check`, { method: 'POST', body: { item: box.dataset.check, checked: box.checked } });
		refresh();
	} catch (err) {
		box.checked = !box.checked;
		toast(err.message);
	}
});
function renderOverview(c) {
	const s = c.spec || {};
	const how = [];
	if (s.verify && s.verify.length) how.push(...s.verify.map((v) => `<li>${esc(v)}</li>`));
	for (const l of c.links || []) how.push(`<li><a href="${esc(l)}" target="_blank" rel="noopener">${esc(l)}</a></li>`);
	// Commands and files belong to the session info, not to "How to verify" (that list is the user's checks).
	const resume = [];
	if (c.jobId) resume.push(`${copyable('claude attach ' + c.jobId)} · ${copyable('claude logs ' + c.jobId)}`);
	if (c.sessionId) resume.push(copyable(`cd ${short(c.cwd)} && ${c.agent === 'codex' ? 'codex resume' : observedUi(c) ? observedUi(c).resume : 'claude --resume'} ${c.sessionId}`));
	$('#tab-overview').innerHTML = `
		${c.needs.length ? `<div class="sec"><h3>${esc(t('drawer.needsSec'))}</h3>${c.needs.map((n) => `<div class="card-needs" style="-webkit-line-clamp:unset;max-height:none">${esc(needsLabel(n.kind))} · ${esc(needText(n))}</div>`).join('<br>')}</div>` : ''}
		${c.result ? `<div class="sec"><h3>${esc(t('drawer.result'))}</h3><div class="card-result" style="-webkit-line-clamp:unset;max-height:none">${esc(c.result)}</div></div>` : ''}
		${c.failed ? `<div class="sec"><h3>${esc(t('drawer.failed'))}</h3><div class="chip failed">${esc(c.failed)}</div></div>` : ''}
		${autoSecHtml(c)}
		<div class="sec"><h3>${esc(t('drawer.doing'))}</h3><div>${esc(s.doing || c.detail || c.lastPrompt || '—')}</div></div>
		<div class="sec"><h3>${esc(t('drawer.progress'))}</h3>${
			c.tasks && c.tasks.length
				? `<div class="progress" style="margin-bottom:8px"><div style="width:${Math.round((100 * c.progress.done) / c.progress.total)}%"></div></div>
				<table class="list"><tr><th>#</th><th>${esc(t('drawer.thTask'))}</th><th>${esc(t('drawer.status'))}</th></tr>${c.tasks.map((tk) => `<tr><td>${esc(tk.id)}</td><td>${esc(tk.subject)}</td><td>${esc(valueLabel(tk.status))}</td></tr>`).join('')}</table>`
				: `<div class="muted">${esc(t('drawer.noTasks'))}</div>`
		}</div>
		<div class="sec"><h3>${esc(t('spec.tab'))}</h3>${
			c.spec
				? `<div class="kv"><div>${esc(t('spec.dosShort'))}</div><div>${list(s.dos)}</div><div>${esc(t('spec.donts'))}</div><div>${list(s.donts)}</div><div>${esc(t('spec.done'))}</div><div>${checklist(c)}</div></div>`
				: `<div class="muted">${esc(t('drawer.noSpec'))}</div>`
		}</div>
		<div class="sec"><h3>${esc(t('spec.verify'))}</h3><ul class="clean">${how.join('') || '<li class="muted">—</li>'}</ul></div>
		<div class="sec"><h3>${esc(t('drawer.intent'))}</h3><pre>${esc(c.intent || '—')}</pre></div>
		<div class="sec"><h3>${esc(t('drawer.lastReply'))}</h3><pre>${esc(c.lastText || '—')}</pre></div>
		<div class="sec"><h3>${esc(t('drawer.info'))}</h3><div class="kv">
			<div>${esc(t('drawer.kind'))}</div><div>${
				c.hosted
					? esc(t(c.hosted.via === 'board' ? 'drawer.hostedBoard' : 'drawer.hostedTmux'))
					: c.agent === 'codex'
						? esc(`Codex · ${originLabel(c.origin, c.originator)}`) + esc(t('drawer.codexObserved'))
						: observedUi(c)
							? esc(agentLabel(c.agent)) + esc(t('drawer.observed', { source: observedUi(c).source }))
							: esc(kindLabel(c)) + esc(t(c.live ? 'drawer.running' : 'drawer.noProcess'))
			}</div>
			<div>${esc(t('drawer.agent'))}</div><div>${esc([c.agent === 'codex' ? `Codex (${originLabel(c.origin, c.originator)})` : observedUi(c) ? agentLabel(c.agent) : 'Claude Code', c.model, c.version && 'v' + c.version].filter(Boolean).join(' · '))}</div>
			<div>${esc(t('drawer.status'))}</div><div>${esc([c.state, observedUi(c) ? null : c.status].filter(Boolean).map(valueLabel).join(' / ') || '—')}</div>
			<div>${esc(t('drawer.started'))}</div><div>${esc(c.startedAt ? new Date(c.startedAt).toLocaleString(LANG) : '—')}</div>
			<div>${esc(t('drawer.lastChange'))}</div><div>${esc(c.updatedAt ? new Date(c.updatedAt).toLocaleString(LANG) : '—')}</div>
			<div>${esc(t('drawer.folder'))}</div><div class="mono">${esc(short(c.cwd))}</div>
			${resume.length ? `<div>${esc(t('drawer.resumeCmd'))}</div><div>${resume.join('<br>')}</div>` : ''}
			${c.transcript ? `<div>${esc(t('drawer.transcriptRow'))}</div><div>${copyable(short(c.transcript))}</div>` : ''}
			<div>${esc(t('instr.title'))}</div><div id="ovInstr" class="muted">…</div>
		</div></div>`;
	fillOverviewInstructions(c);
}
/** The card's own repository: what each agent reads there (Phase 1b). Filled after the overview renders. */
async function fillOverviewInstructions(c) {
	const home = (c.repos || []).find((r) => r.home);
	const el = $('#ovInstr');
	if (!el) return;
	if (!home) return (el.textContent = '—');
	try {
		const x = await api('/api/instructions?repo=' + encodeURIComponent(home.top));
		const cur = $('#ovInstr');
		if (cur && detailKey === c.key) {
			cur.className = '';
			cur.innerHTML = `<span class="chip ${INSTR_CHIP[x.state] || ''}">${esc(t('instr.state.' + x.state))}</span>${x.nearLimit ? ` <span class="chip failed">${esc(t('instr.nearLimit'))}</span>` : ''}`;
		}
	} catch {
		el.textContent = '—';
	}
}

// ---------- spec ----------
const SPEC_FIELDS = [
	['goal', 'spec.goal', 3],
	['doing', 'spec.doing', 2],
	['dos', 'spec.dos', 5],
	['donts', 'spec.donts', 5],
	['done', 'spec.done', 5],
	['verify', 'spec.verify', 4],
];

// Same split as lib/spec.js specUpdateMessage: the lead is typed (the user's own words), the card is pasted.
const UPDATE_LEAD =
	'Board update: treat the pasted task card below as the current contract for this session. Confirm in one or two lines what changes in your plan, then continue.';
function specBody(s) {
	const sec = (t, a) => (a && a.length ? `## ${t}\n${a.map((x) => `- ${x}`).join('\n')}\n` : '');
	return [s.goal ? s.goal + '\n' : '', sec('Do', s.dos), sec("Don't", s.donts), sec('Done when', s.done), sec('How the user will verify', s.verify)]
		.filter(Boolean)
		.join('\n');
}
function specMessage(s) {
	return `${UPDATE_LEAD}\n\n${specBody(s)}`;
}
function formSpec() {
	const f = Object.fromEntries(new FormData($('#specForm')));
	const lines = (v) =>
		String(v || '')
			.split('\n')
			.map((x) => x.replace(/^\s*[-*]\s*/, '').trim())
			.filter(Boolean);
	return { goal: f.goal.trim(), doing: f.doing.trim(), dos: lines(f.dos), donts: lines(f.donts), done: lines(f.done), verify: lines(f.verify) };
}

function deliveryOf(c) {
	// Where an edited spec can go. The answer to "what happens when I edit a running session's card".
	if (c.kind === 'board' && !c.jobId) return { kind: 'start', note: t('spec.noteStart') };
	if (c.jobId)
		return {
			kind: 'type',
			note: t('spec.noteType'),
		};
	// A live hosted task: the board owns its terminal, so it types into it as it does for a background session.
	if (c.hosted && c.hosted.alive) return { kind: 'type', note: t('spec.noteHosted') };
	if (c.live)
		return { kind: 'copy', note: t('spec.noteCopyLive', { pid: c.pid }) };
	// Codex and the observed agents report no process state: say what we do not know, not "ended".
	if (c.live !== false && !c.hosted && c.agent && c.agent !== 'claude') return { kind: 'copy', note: t('spec.noteObserved') };
	return { kind: 'copy', note: t('spec.noteEnded') };
}

// `quiet` re-renders unsaved edits (language switch) without the "this is a draft" notice.
function renderSpec(c, draft, quiet) {
	const s = draft || c.spec || {};
	const val = (k) => (Array.isArray(s[k]) ? s[k].join('\n') : s[k] || '');
	const d = deliveryOf(c);
	$('#tab-spec').innerHTML = `
		<div class="notice" style="margin-bottom:10px">${esc(d.note)}</div>
		<div class="row" style="margin-bottom:12px">
			${c.kind !== 'board' && board.drafter ? `<button class="btn" id="specDraft" title="${esc(t('spec.draftTip', { name: board.drafter === 'codex' ? 'Codex' : 'Claude (haiku)' }))}">${esc(t('spec.draftBtn'))}</button>` : ''}
			<span class="muted small" id="specMsg">${esc(quiet ? '' : draft ? t('spec.draftNote') : c.spec ? '' : t('spec.none'))}</span>
			<span class="spacer"></span>
			<button class="btn" id="specSave">${esc(t('spec.save'))}</button>
			${d.kind === 'type' ? `<button class="btn primary" id="specSend">${esc(t('spec.send'))}</button>` : ''}
			${d.kind === 'copy' ? `<button class="btn" id="specCopy">${esc(t('spec.copy'))}</button>` : ''}
		</div>
		${c.spec && c.spec.done && c.spec.done.length && !draft ? `<div class="sec"><h3>${esc(t('spec.done'))}</h3>${checklist(c)}<div class="muted small">${esc(t('spec.checksHint'))}</div></div>` : ''}
		<form id="specForm">${SPEC_FIELDS.map(([k, labelKey, rows]) => `<label>${esc(t(labelKey))}<textarea name="${k}" rows="${rows}">${esc(val(k))}</textarea></label>`).join('')}</form>`;
	const save = async () => {
		await api(`/api/cards/${encodeURIComponent(c.jobId || c.key)}/spec`, { method: 'PUT', body: formSpec() });
		refresh();
	};
	$('#specSave').onclick = () =>
		save().then(
			() => ($('#specMsg').textContent = t('spec.savedBoard')),
			(e) => ($('#specMsg').textContent = e.message),
		);
	if ($('#specSend'))
		$('#specSend').onclick = async () => {
			try {
				await save();
				$('#specMsg').textContent = t('spec.sending');
				const pane = [...panes.values()].find((p) => (p.key === c.key || cardByKey(p.key) === c) && p.ws && p.ws.readyState === 1);
				if (pane) {
					// Visible path: type into the pane that is already attached.
					// Claude takes the lead as typed text and the card as a paste; other agents get all of it as one paste.
					const data = c.agent && c.agent !== 'claude' ? `\x1b[200~${UPDATE_LEAD}\n\n${specBody(formSpec())}\x1b[201~` : `${UPDATE_LEAD}\x1b\r\x1b[200~${specBody(formSpec())}\x1b[201~`;
					pane.ws.send(JSON.stringify({ type: 'in', data }));
					setTimeout(() => pane.ws && pane.ws.send(JSON.stringify({ type: 'in', data: '\r' })), 400);
					focusPane(pane.id);
				} else if (c.hosted) {
					// No terminal attached yet: open it, so the user can press the button again once it is connected.
					openCardPane(c.key);
					return ($('#specMsg').textContent = t('spec.openFirst'));
				} else await api(`/api/cards/${encodeURIComponent(c.key)}/send`, { method: 'POST' });
				$('#specMsg').textContent = t('spec.sent');
			} catch (e) {
				$('#specMsg').textContent = t('spec.sendFail', { msg: e.message });
			}
		};
	if ($('#specCopy'))
		$('#specCopy').onclick = async () => {
			// The copy still helps when the save fails, but the user must see that the board kept the old spec (CR-49).
			const saveErr = await save().then(() => null, (e) => e);
			try {
				await navigator.clipboard.writeText(specMessage(formSpec()));
			} catch (e) {
				return ($('#specMsg').textContent = t('spec.copyFail', { msg: e.message }));
			}
			$('#specMsg').textContent = saveErr ? t('spec.copiedNotSaved', { msg: saveErr.message }) : t('spec.copied');
		};
	const dr = $('#specDraft');
	if (dr)
		dr.onclick = async () => {
			dr.disabled = true;
			$('#specMsg').textContent = t('spec.summarizing');
			try {
				renderSpec(c, await api(`/api/cards/${encodeURIComponent(c.key)}/draft-spec`, { method: 'POST' }));
			} catch (e) {
				$('#specMsg').textContent = t('spec.draftFail', { msg: e.message });
				dr.disabled = false;
			}
		};
}

// ---------- agents & timeline ----------
async function renderDetail(c, tab) {
	const el = $('#tab-' + tab);
	if (c.kind === 'board') return (el.innerHTML = `<div class="muted">${esc(t('misc.afterStart'))}</div>`);
	el.innerHTML = `<div class="muted">${esc(t('misc.loading'))}</div>`;
	let d;
	try {
		d = await api(`/api/cards/${encodeURIComponent(c.key)}/detail`);
	} catch (e) {
		return (el.innerHTML = `<div class="form-error">${esc(e.message)}</div>`);
	}
	if (tab === 'timeline') {
		el.innerHTML = d.timeline.length
			? `<table class="list"><tr><th>${esc(t('misc.time'))}</th><th>${esc(t('timeline.thState'))}</th><th>${esc(t('timeline.thDetail'))}</th></tr>${d.timeline
					.slice()
					.reverse()
					.map((e) => `<tr><td class="mono">${esc(new Date(e.at).toLocaleString(LANG))}</td><td>${esc(e.state)}</td><td>${esc(e.detail)}</td></tr>`)
					.join('')}</table>`
			: `<div class="muted">${esc(t('timeline.empty'))}</div>`;
		return;
	}
	const peers = d.messageList.filter((m) => m.scope === 'session');
	const subs = d.subagentList;
	const counts = Object.fromEntries(['running', 'failed', 'stopped', 'stale', 'done'].map((k) => [k, subs.filter((a) => a.status === k).length]));
	const shown = subs.filter((a) => subFilter === 'all' || a.status === subFilter || (subFilter === 'stopped' && a.status === 'stale'));
	const chip = (k, label, n) => `<span class="chip ${subFilter === k ? 'on' : ''}" data-filter="${k}">${label} ${n}</span>`;
	const dur = (a) => {
		const end = a.endedAt || (a.status === 'running' ? new Date().toISOString() : a.lastActivity);
		if (!a.startedAt || !end) return '';
		const m = Math.round((Date.parse(end) - Date.parse(a.startedAt)) / 60000);
		return m < 1 ? t('agents.durLt') : t('agents.durMin', { m });
	};
	el.innerHTML = `
		<div class="sec" data-subs><h3>${esc(t('agents.title'))}</h3>
		<div class="filter-chips">${chip('all', t('agents.fAll'), subs.length)}${chip('running', t('state.sub.running'), counts.running)}${chip('failed', t('state.sub.failed'), counts.failed)}${chip('stopped', t('agents.fStopped'), counts.stopped + counts.stale)}${chip('done', t('state.sub.done'), counts.done)}</div>
		${
			shown.length
				? `<table class="list"><tr><th></th><th>${esc(t('agents.thType'))}</th><th>${esc(t('agents.thDesc'))}</th><th>${esc(t('agents.thModel'))}</th><th>${esc(t('agents.thWhere'))}</th><th>${esc(t('drawer.started'))}</th><th>${esc(t('agents.thTook'))}</th></tr>${shown
						.map(
							(a) => `<tr class="sub-main ${a.toolUseId === highlightTool ? 'highlight' : ''}" data-tool="${esc(a.toolUseId)}" title="${esc(t('agents.rowTip'))}">
								<td><span class="dot ${a.status}" title="${esc(subLabel(a.status))}"></span></td><td>${esc(a.type)}${a.background ? ' <span class="muted small">bg</span>' : ''}</td>
								<td>${esc(a.description)}${a.status === 'failed' || a.status === 'stopped' || a.status === 'stale' ? ` <span class="chip ${a.status === 'failed' ? 'failed' : ''}">${esc(subLabel(a.status))}</span>` : ''}</td>
								<td>${esc(a.model || '')}</td>
								<td>${a.worktree ? `<span class="chip wt" title="${esc(short(a.cwd))}">⑂ ${esc(t('card.worktree'))}</span>` : a.cwd && a.cwd !== c.cwd ? `<span class="mono small" title="${esc(t('agents.otherDirTip'))}">${esc(short(a.cwd))}</span>` : `<span class="muted">${esc(t('agents.sessionDir'))}</span>`}${a.branch && a.branch !== c.branch ? ` <span class="mono small">${esc(a.branch)}</span>` : ''}</td>
								<td class="mono">${esc(ago(a.startedAt || a.lastActivity))}</td><td class="mono">${esc(dur(a))}</td></tr>
							<tr class="sub-more" data-more="${esc(a.toolUseId)}" ${a.toolUseId === highlightTool ? '' : 'hidden'}><td></td><td colspan="6">${a.summary ? `<div class="muted small">${esc(a.summary)}</div>` : ''}${a.error ? `<div class="card-needs" style="-webkit-line-clamp:unset;max-height:none;background:var(--failed-bg);color:var(--failed)">${esc(t('agents.failReason', { msg: a.error }))}</div>` : ''}${a.lastText || !a.error ? `<pre class="pre">${esc(a.lastText || t('agents.noLast'))}</pre>` : ''}</td></tr>`,
						)
						.join('')}</table>`
				: `<div class="muted">${esc(t('agents.none'))}</div>`
		}</div>
		<div class="sec"><h3>${esc(t('agents.peers', { n: peers.length }))}</h3>${
			peers.length
				? `<table class="list"><tr><th>${esc(t('agents.thDir'))}</th><th>${esc(t('agents.thPeerSession'))}</th><th>${esc(t('agents.thSummary'))}</th><th>${esc(t('misc.time'))}</th></tr>${peers.map(msgRow).join('')}</table>`
				: `<div class="muted">${esc(t('agents.noPeers'))}</div>`
		}${canConverse(c) ? `<div style="margin-top:8px"><button class="btn small" data-converse="${esc(c.key)}">${esc(t('drawer.converse'))}</button></div>` : ''}</div>
		<div class="sec"><h3>${esc(t('agents.inner', { n: d.messageList.length - peers.length }))}</h3>${
			d.messageList.length - peers.length
				? `<table class="list"><tr><th>${esc(t('agents.thDir'))}</th><th>${esc(t('agents.thPeer'))}</th><th>${esc(t('agents.thSummary'))}</th><th>${esc(t('misc.time'))}</th></tr>${d.messageList
						.filter((m) => m.scope !== 'session')
						.map(msgRow)
						.join('')}</table>`
				: `<div class="muted">${esc(t('col.empty'))}</div>`
		}</div>`;
	// Only Claude has subagents; for other agents the section and its filters would always read 0.
	if (c.agent && c.agent !== 'claude') el.querySelector('[data-subs]').remove();
	el.onclick = (e) => {
		const f = e.target.closest('[data-filter]');
		if (f) {
			subFilter = f.dataset.filter;
			return renderDetail(c, 'agents');
		}
		const row = e.target.closest('tr.sub-main');
		if (row) {
			const more = el.querySelector(`tr[data-more="${CSS.escape(row.dataset.tool)}"]`);
			if (more) more.hidden = !more.hidden;
		}
	};
	const hl = el.querySelector('tr.highlight');
	if (hl) hl.scrollIntoView({ block: 'center' });
	highlightTool = null;
}
function msgRow(m) {
	return `<tr><td>${esc(t(m.dir === 'out' ? 'agents.out' : 'agents.in'))}</td><td class="mono">${esc(m.peer)}</td><td title="${esc(m.text || '')}">${esc(m.text || m.summary)}</td><td class="mono">${esc(ago(m.at))}</td></tr>`;
}

// =====================================================================================
// Terminal panel: a split tree of panes. node = {t:'pane', id} | {t:'split', dir:'row'|'col', r, a, b}
// =====================================================================================
const panes = new Map();
// Terminal panes only: a Changes pane carries a card key too, but it is not that card's terminal.
const termPanes = () => [...panes.values()].filter((p) => p.kind !== 'changes');
let layout = null;
let focusedId = null;
let maxedId = null;
let paneSeq = 0;
const panel = Object.assign({ size: 45, dock: 'bottom', max: false, shown: false }, store.get('cb_panel', {}));
// Per browser: Changes view and card numbers on/off (plan changes-view P4).
const view = Object.assign({ changes: true, numbers: true }, store.get('cb_view', {}));
// Terminal window: the same page with ?view=terminals shows only the terminal panel (see "terminal window" below).
const POPOUT = new URLSearchParams(location.search).get('view') === 'terminals';
if (POPOUT) {
	document.body.classList.add('popout');
	Object.assign(panel, { shown: true, max: false });
}
let popped = false; // board window: the terminals live in the terminal window
let remoteKeys = []; // board window: cards open in the terminal window

function terminalOptions(c) {
	if (!c) return { mode: null, note: t('pane.noCard') };
	// Phase 2b: a hosted task attaches by itself while it runs; an ended one continues in a new hosted terminal.
	if (c.hosted && c.hosted.alive) return { mode: 'hosted', label: t('pane.reconnect'), auto: true, note: c.hosted.via === 'board' ? t('pane.hostedHeld') : null };
	if (c.hosted)
		return c.sessionId && c.resumable !== false
			? {
					mode: 'resume',
					label: observedUi(c) ? t('pane.labelResumeObserved', { cmd: observedUi(c).resume }) : t('pane.labelResumeCodex'),
					auto: false,
					note: t('pane.hostedEnded', { cmd: observedUi(c) ? observedUi(c).resume : 'codex resume' }),
				}
			: { mode: null, note: t('pane.hostedGone') };
	if (c.kind === 'board')
		return c.jobId
			? { mode: null, note: t('pane.starting') }
			: { mode: 'start', label: t('pane.labelStart'), auto: false, note: t('pane.noteStart') };
	// Codex: resume needs the Codex CLI; never automatic, the Desktop app may still hold the session.
	if (c.agent === 'codex')
		return c.resumable ? { mode: 'resume', label: t('pane.labelResumeCodex'), auto: false, note: t('pane.noteCodex') } : { mode: null, note: t('pane.codexNoCli') };
	if (observedUi(c)) {
		const o = observedUi(c);
		const agent = agentLabel(c.agent);
		return c.resumable ? { mode: 'resume', label: t('pane.labelResumeObserved', { cmd: o.resume }), auto: false, note: t('pane.noteObserved', { agent }) } : { mode: null, note: t('pane.observedNoCli', { agent, install: o.install }) };
	}
	if (c.kind === 'background' && c.jobId) return { mode: 'attach', label: t('pane.reconnect'), auto: true };
	if (c.kind === 'interactive' && c.live)
		return {
			mode: 'resume',
			label: t('pane.labelCopy'),
			auto: false,
			note: t('pane.noteLive', { pid: c.pid }),
		};
	return { mode: 'resume', label: t('pane.labelResume'), auto: true };
}

function paneTitle(p) {
	if (p.kind === 'shell') return t('pane.shellTitle', { cwd: short(p.cwd || '~') });
	if (p.kind === 'update') return 'claude update';
	if (p.kind === 'respawn') return 'claude respawn --all';
	if (p.kind === 'empty') return t('pane.empty');
	const c = cardByKey(p.key);
	if (p.kind === 'changes') return t(p.pin ? 'pane.changesPinned' : 'pane.changesTitle', { name: c ? c.title || c.name : p.key });
	return c ? c.title || c.name : p.key;
}

function createPane(spec) {
	const id = 'p' + ++paneSeq;
	const el = document.createElement('div');
	el.className = 'pane';
	el.dataset.pane = id;
	el.innerHTML = `<div class="pane-head">
			<span class="pane-avatar"></span><span class="pane-chip"></span><span class="pane-title" data-i18n-title="pane.detailTip"></span><span class="spacer"></span>
			<button class="pane-btn pane-done" data-pa="done" data-i18n-title="review.doneTip" hidden></button>
			<button class="pane-btn pane-more" data-pa="more" aria-haspopup="menu" aria-expanded="false" data-i18n-title="pane.more" data-i18n-aria-label="pane.more">⋯</button>
			<button class="pane-btn" data-pa="close" data-i18n-aria-label="pane.closePane">✕</button>
		</div>
		<div class="pane-body"><div class="pane-term"></div><div class="pane-changes"></div><div class="pane-overlay" hidden></div></div>`;
	applyI18n(el);
	const p = { id, kind: spec.kind || 'empty', key: spec.key || null, cwd: spec.cwd || null, mode: spec.mode || null, repo: spec.repo || null, sel: spec.sel || null, pin: !!spec.pin, jobId: null, el, term: null, fit: null, ws: null };
	panes.set(id, p);
	el.addEventListener('mousedown', () => focusPane(id, false));
	el.querySelector('.pane-head').addEventListener('click', (e) => {
		const a = e.target.dataset.pa;
		if (a === 'more') return togglePaneMenu(p, e.target);
		if (a) paneAction(p, a);
		else if (e.target.classList.contains('pane-title') && p.key) openDetails(p.key);
	});
	wireDrop(el, id);
	wirePaneDrag(el, id);
	return p;
}

function paneAction(p, a) {
	const id = p.id;
	if (a === 'right' || a === 'down') splitPane(id, a === 'right' ? 'row' : 'col', true, { kind: 'empty' });
	else if (a === 'close') closePaneByUser(id);
	else if (a === 'max') toggleMax(id);
	else if (a === 'reconnect') p.kind === 'changes' ? loadChangesPane(p, true) : connectPane(p, false, true);
	else if (a === 'changes') openChangesPane(p.key);
	else if (a === 'pin') togglePin(p);
	else if (a === 'each') changesForEach(p);
	else if (a === 'converse') openConverse(p.key);
	else if (a === 'done') reviewMain(p.key);
	else if (a === 'move') startMove(p);
}

// ---------- pane menu (UX-25): the pane head's small actions in one ⋯ menu ----------
let paneMenuFor = null;
function paneMenuItems(p) {
	const c = p.kind === 'card' ? cardByKey(p.key) : null;
	const live = p.kind !== 'empty';
	return [
		['right', t('pane.splitRight')],
		['down', t('pane.splitDown')],
		['max', t('pane.maxTip')],
		live && ['changes', t('pane.changesTip')],
		['pin', t(p.pin ? 'pane.unpinTip' : 'pane.pinTip'), p.pin],
		['each', t('pane.eachTip')],
		p.kind === 'card' && canConverse(c) && ['converse', t('pane.converseTip')],
		live && ['reconnect', t('pane.reconnect')],
		panes.size > 1 && ['move', t('pane.move')],
	].filter(Boolean);
}
function closePaneMenu(refocus) {
	const menu = $('#paneMenu');
	const btn = paneMenuFor && paneMenuFor.el.isConnected ? $('.pane-more', paneMenuFor.el) : null;
	menu.hidden = true;
	if (btn) {
		btn.setAttribute('aria-expanded', 'false');
		if (refocus) btn.focus();
	}
	paneMenuFor = null;
}
function togglePaneMenu(p, btn) {
	if (paneMenuFor === p && !$('#paneMenu').hidden) return closePaneMenu(true);
	closePaneMenu(false);
	const menu = $('#paneMenu');
	menu.innerHTML = paneMenuItems(p)
		.map(([a, label, on]) => `<button type="button" class="menu-item" role="${a === 'pin' ? 'menuitemcheckbox' : 'menuitem'}"${a === 'pin' ? ` aria-checked="${!!on}"` : ''} data-pa="${a}">${esc(label)}</button>`)
		.join('');
	paneMenuFor = p;
	btn.setAttribute('aria-expanded', 'true');
	menu.hidden = false;
	const r = btn.getBoundingClientRect();
	menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
	menu.style.top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - menu.offsetHeight - 8)) + 'px';
	menu.querySelector('.menu-item').focus();
}
$('#paneMenu').addEventListener('click', (e) => {
	const a = e.target.closest('[data-pa]');
	const p = paneMenuFor;
	if (!a || !p) return;
	closePaneMenu(false);
	paneAction(p, a.dataset.pa);
});
$('#paneMenu').addEventListener('keydown', (e) => {
	const items = [...$('#paneMenu').querySelectorAll('.menu-item')];
	const at = items.indexOf(document.activeElement);
	if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
		e.preventDefault();
		items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
	} else if (e.key === 'Tab') {
		e.preventDefault();
		closePaneMenu(true);
	}
});
document.addEventListener('mousedown', (e) => {
	if (!$('#paneMenu').hidden && !e.target.closest('#paneMenu') && !e.target.closest('.pane-more')) closePaneMenu(false);
});

// ---------- tree operations ----------
function replaceNode(node, id, fn) {
	if (!node) return node;
	if (node.t === 'pane') return node.id === id ? fn(node) : node;
	const a = replaceNode(node.a, id, fn);
	const b = replaceNode(node.b, id, fn);
	if (a === null) return b;
	if (b === null) return a;
	return { ...node, a, b };
}
function splitPane(targetId, dir, after, spec) {
	const p = createPane(spec);
	const leaf = { t: 'pane', id: p.id };
	if (!layout) layout = leaf;
	else if (!targetId || !panes.has(targetId)) layout = { t: 'split', dir, r: 0.5, a: layout, b: leaf };
	else layout = replaceNode(layout, targetId, (n) => ({ t: 'split', dir, r: spec.r || 0.5, a: after ? n : leaf, b: after ? leaf : n }));
	maxedId = null;
	renderLayout();
	focusPane(p.id);
	if (p.kind !== 'empty') connectPane(p, false, p.kind === 'update' || p.kind === 'respawn');
	else showPicker(p);
	return p;
}
function closePane(id) {
	const p = panes.get(id);
	if (!p) return;
	disconnect(p);
	if (p.resizer) p.resizer.disconnect();
	if (p.term) p.term.dispose();
	panes.delete(id);
	layout = replaceNode(layout, id, () => null);
	if (maxedId === id) maxedId = null;
	if (focusedId === id) focusedId = panes.keys().next().value || null;
	renderLayout();
	if (focusedId) focusPane(focusedId);
	renderBoard();
}
/** The user's X on a pane: closing the last one folds the whole panel away (Gini, 2026-12-09). */
async function closePaneByUser(id) {
	const p = panes.get(id);
	// Closing ends the process of a running shell or of a card that is working: ask first (UX-2).
	const c = p && p.kind === 'card' ? cardByKey(p.key) : null;
	const ends = p && closeEndsProcess(p) === true;
	const shell = ends && p.kind === 'shell' && p.ws && p.exitCode === null;
	if (shell || (ends && c && c.column === 'working')) {
		const body = shell ? t('pane.confirmCloseShell') : t('pane.confirmCloseTask', { name: c.title || c.name });
		if (!(await askDialog({ title: t('pane.closePane'), body, confirm: t('pane.closePane'), danger: true }))) return;
	}
	closePane(id);
	if (!panes.size) showPanel(false);
}
function toggleMax(id) {
	maxedId = maxedId === id ? null : id;
	renderLayout();
}

function renderPaneCount() {
	$('#paneCount').textContent = panes.size ? t('pane.count', { n: panes.size }) : '';
}
function renderLayout() {
	const root = $('#layoutRoot');
	root.textContent = '';
	root.classList.toggle('empty', !layout);
	root.classList.toggle('has-max', !!maxedId);
	const shown = maxedSet();
	if (layout) root.appendChild(buildNode(layout, shown));
	for (const p of panes.values()) p.el.classList.toggle('maxed', shown.has(p.id));
	renderPaneCount();
	if (panes.size) showPanel(true);
	saveLayout();
	updatePaneHeads();
	requestAnimationFrame(fitAll);
}
/** Panes a maximized pane keeps on screen: itself, and for a terminal the Changes panes showing its session (P3 focus mode). */
function maxedSet() {
	const m = panes.get(maxedId);
	if (!m) return new Set();
	const out = new Set([m.id]);
	if (m.kind === 'card') for (const p of panes.values()) if (p.kind === 'changes' && p.key === m.key) out.add(p.id);
	return out;
}
/** UX10: the width a subtree needs so each Changes pane in it gets CHANGES_MIN_W; 0 when it holds none. */
const CHANGES_MIN_W = 320;
function changesMinWidth(n) {
	if (n.t === 'pane') return (panes.get(n.id) || {}).kind === 'changes' ? CHANGES_MIN_W : 0;
	const a = changesMinWidth(n.a);
	const b = changesMinWidth(n.b);
	if (!a && !b) return 0;
	return n.dir === 'row' ? (a || 60) + (b || 60) + 4 : Math.max(a, b);
}
const holds = (node, ids) => (node.t === 'pane' ? ids.has(node.id) : holds(node.a, ids) || holds(node.b, ids));
function buildNode(node, shown) {
	if (node.t === 'pane') return panes.get(node.id).el;
	const el = document.createElement('div');
	el.className = 'split split-' + node.dir;
	const a = document.createElement('div');
	const b = document.createElement('div');
	a.className = b.className = 'slot';
	a.style.flex = `${node.r} 1 0`;
	b.style.flex = `${1 - node.r} 1 0`;
	// UX10: a Changes pane beside terminals keeps a readable width (also inside nested splits); terminals give up the space.
	for (const [slot, n] of [[a, node.a], [b, node.b]]) {
		const w = changesMinWidth(n);
		slot.style.minWidth = w ? `min(${w}px, 75%)` : '';
	}
	// Maximized: a side without a shown pane hides; a split showing both sides keeps its ratio and divider.
	if (shown.size) {
		const inA = holds(node.a, shown);
		const inB = holds(node.b, shown);
		a.classList.toggle('max-hide', !inA);
		b.classList.toggle('max-hide', !inB);
		el.classList.toggle('max-one', inA !== inB);
	}
	a.appendChild(buildNode(node.a, shown));
	b.appendChild(buildNode(node.b, shown));
	const div = document.createElement('div');
	div.className = 'divider';
	div.addEventListener('mousedown', (e) => dragDivider(e, node, el, a, b, div));
	el.append(a, div, b);
	return el;
}
function dragDivider(e, node, el, a, b, div) {
	e.preventDefault();
	div.classList.add('dragging');
	const rect = el.getBoundingClientRect();
	const row = node.dir === 'row';
	const move = (ev) => {
		const pos = row ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
		node.r = Math.min(0.92, Math.max(0.08, pos));
		a.style.flex = `${node.r} 1 0`;
		b.style.flex = `${1 - node.r} 1 0`;
		requestAnimationFrame(fitAll);
	};
	const up = () => {
		div.classList.remove('dragging');
		window.removeEventListener('mousemove', move);
		window.removeEventListener('mouseup', up);
		saveLayout();
	};
	window.addEventListener('mousemove', move);
	window.addEventListener('mouseup', up);
}

/** The split tree as saved: pane kinds and what they show, no live objects. */
function serialize(n) {
	if (!n) return null;
	if (n.t === 'split') return { t: 'split', dir: n.dir, r: n.r, a: serialize(n.a), b: serialize(n.b) };
	const p = panes.get(n.id);
	const keep = p.kind === 'card' || p.kind === 'shell' || p.kind === 'changes';
	const cv = p.kind === 'changes' ? p.cv || {} : null;
	return { t: 'pane', kind: keep ? p.kind : 'empty', key: p.key, cwd: p.cwd, mode: cv ? cv.mode || p.mode : undefined, repo: cv ? cv.repo || p.repo : undefined, pin: p.pin || undefined };
}
function saveLayout() {
	if (popped) return; // the terminal window owns the layout
	store.set('cb_layout', serialize(layout));
	if (POPOUT) termChan.postMessage({ type: 'alive', keys: openPaneKeys() });
	else store.set('cb_panel', panel);
}
function restoreLayout() {
	applyPanel();
	const saved = store.get('cb_layout', null);
	if (!saved) return;
	const build = (n) => {
		if (n.t === 'pane') {
			const p = createPane((n.kind === 'card' || n.kind === 'changes') && !cardByKey(n.key) ? { kind: 'empty' } : n);
			return { t: 'pane', id: p.id };
		}
		return { t: 'split', dir: n.dir, r: n.r, a: build(n.a), b: build(n.b) };
	};
	layout = build(saved);
	renderLayout();
	for (const p of panes.values()) {
		if (p.kind === 'empty') showPicker(p);
		else connectPane(p, true);
	}
	focusPane(panes.keys().next().value, false);
	renderBoard();
}

function focusPane(id, focusTerm = true) {
	if (!panes.has(id)) return;
	const moved = focusedId !== id;
	focusedId = id;
	for (const p of panes.values()) p.el.classList.toggle('focused', p.id === id);
	const p = panes.get(id);
	if (focusTerm && p.term) p.term.focus();
	if (moved) claimSize(p);
	if (p.kind === 'card' && p.key) followFocus(p.key);
}
function focusNeighbor(dir) {
	const id = neighborOf(focusedId, dir);
	if (id) focusPane(id);
}
/** The pane nearest to `fromId` in an arrow direction; null when none lies that way. */
function neighborOf(fromId, dir) {
	const cur = panes.get(fromId);
	if (!cur) return null;
	const r0 = cur.el.getBoundingClientRect();
	const cx = r0.left + r0.width / 2;
	const cy = r0.top + r0.height / 2;
	let best = null;
	for (const p of panes.values()) {
		if (p.id === cur.id) continue;
		const r = p.el.getBoundingClientRect();
		if (!r.width) continue;
		const x = r.left + r.width / 2 - cx;
		const y = r.top + r.height / 2 - cy;
		const ok = { ArrowLeft: x < -5, ArrowRight: x > 5, ArrowUp: y < -5, ArrowDown: y > 5 }[dir];
		if (!ok) continue;
		const horizontal = dir === 'ArrowLeft' || dir === 'ArrowRight';
		const d = horizontal ? Math.abs(x) + Math.abs(y) * 2 : Math.abs(y) + Math.abs(x) * 2;
		if (!best || d < best.d) best = { d, id: p.id };
	}
	return best ? best.id : null;
}

function updatePaneHeads() {
	for (const p of panes.values()) {
		$('.pane-title', p.el).textContent = paneTitle(p);
		const own = p.kind === 'card' || p.kind === 'changes' ? cardByKey(p.key) : null;
		$('.pane-avatar', p.el).innerHTML = own ? avatarHtml(own, 18) : '';
		$('.pane-chip', p.el).innerHTML = own ? stateChip(own) : '';
		p.el.dataset.kind = p.kind;
		// Phase R: the review action in the pane's top bar while its card is In Review (UX1: Answer or Mark reviewed).
		const review = p.kind === 'card' ? reviewAction(cardByKey(p.key)) : null;
		const done = $('[data-pa="done"]', p.el);
		done.hidden = !review;
		done.textContent = review === 'answer' ? t('review.answer') : '✓ ' + t('review.done');
		done.title = t(review === 'answer' ? 'review.answerTip' : 'review.doneTip');
		const ends = closeEndsProcess(p);
		$('[data-pa="close"]', p.el).title = t(ends === null ? 'pane.closeTipPlain' : ends ? 'pane.closeTipEnds' : 'pane.closeTipKeeps');
	}
}
/** What the ✕ does to the process: a background job or tmux session keeps running; anything the board spawned itself ends. */
function closeEndsProcess(p) {
	if (p.kind === 'shell' || p.kind === 'update' || p.kind === 'respawn') return true;
	if (p.kind !== 'card') return null;
	const c = cardByKey(p.key);
	if (!c) return null;
	// Hosted terminals live in tmux when there is one; without tmux the board holds the process and the close ends it.
	if (c.hosted) return (c.hosted.alive ? c.hosted.via : board.hostedVia) !== 'tmux';
	if (c.kind === 'board') return c.agent !== 'claude' && board.hostedVia !== 'tmux';
	return c.agent === 'codex' || !!observedUi(c);
}
// A started backlog card reappears under its session id: follow it by job id.
function rekeyPanes() {
	for (const p of panes.values()) {
		if (p.kind !== 'card' || !(p.jobId || String(p.key).startsWith('card:'))) continue;
		const c = cardByKey(p.jobId || p.key);
		if (c && c.key !== p.key) {
			p.key = c.key;
			saveLayout();
		}
	}
}

/** UX1: the main review button: open the item that waits for an answer, or mark the results reviewed. */
function reviewMain(key) {
	const a = reviewAction(cardByKey(key));
	if (a === 'answer') openReviewItem(key);
	else if (a === 'done') markDone(key);
}
/** UX1: opens In Review at the card's first item that needs an answer and puts the focus in it. */
function openReviewItem(key) {
	const c = cardByKey(key);
	const item = c && (board.inbox || []).find((i) => i.key === c.key && i.kind !== 'result');
	// An archived card has no In Review items: its terminal is where the answer goes.
	if (!item) return c && openCardPane(c.key);
	showPanelSide('inbox');
	const el = [...$('#inboxList').querySelectorAll('.inbox-item')].find((x) => x.dataset.item === item.id);
	if (!el) return;
	el.scrollIntoView({ block: 'nearest' });
	el.classList.remove('tpl-flash');
	void el.offsetWidth; // restart the highlight when the same item opens twice
	el.classList.add('tpl-flash');
	(el.querySelector('textarea, .btn.primary, .btn') || el).focus();
}
/** Phase R: the card's results are seen; it leaves In Review when no question waits. */
async function markDone(key) {
	try {
		await api(`/api/cards/${encodeURIComponent(key)}/done`, { method: 'POST' });
		toast(t('review.doneToast'));
	} catch (err) {
		toast(err.message);
	}
	refresh();
}

// ---------- opening cards ----------
// where: undefined (auto) · {target, replace:true} · {target, dir, after}
function openCardPane(key, where) {
	const c = cardByKey(key);
	if (!c) return;
	if (popped) return toTerminals({ type: 'open', key: c.key });
	showPanel(true);
	const existing = termPanes().find((p) => p.key === c.key);
	if (existing && !where) {
		if (maxedId && maxedId !== existing.id) {
			maxedId = null;
			renderLayout();
		}
		focusPane(existing.id);
		return;
	}
	if (where && where.replace) return assignPane(panes.get(where.target), { kind: 'card', key: c.key });
	const focused = panes.get(focusedId);
	if (!where && focused && focused.kind === 'empty') return assignPane(focused, { kind: 'card', key: c.key });
	const target = where ? where.target : focusedId;
	let dir = where ? where.dir : null;
	if (!dir) {
		const t = target && panes.get(target);
		const r = t ? t.el.getBoundingClientRect() : { width: 2, height: 1 };
		dir = r.width > r.height * 1.6 ? 'row' : 'col';
	}
	splitPane(target, dir, where ? where.after : true, { kind: 'card', key: c.key });
	renderBoard();
}
function assignPane(p, spec) {
	disconnect(p);
	Object.assign(p, { kind: spec.kind, key: spec.key || null, cwd: spec.cwd || null, jobId: null });
	if (p.term) p.term.reset();
	saveLayout();
	updatePaneHeads();
	focusPane(p.id);
	connectPane(p);
	renderBoard();
}

function showPicker(p) {
	const ov = $('.pane-overlay', p.el);
	ov.hidden = false;
	ov.innerHTML = `<div class="picker">
		<div data-i18n="pane.pick"></div>
		<input class="input" data-i18n-placeholder="pane.search" />
		<div class="picker-list"></div>
		<div class="row"><button class="btn ghost" data-shell data-i18n="pane.openShell"></button><button class="btn ghost" data-close data-i18n="pane.closePane"></button></div>
	</div>`;
	applyI18n(ov);
	const input = $('input', ov);
	const draw = () => {
		const q = input.value.toLowerCase();
		const items = board.cards
			.filter((c) => !c.archived && (!q || `${c.name} ${c.cwd}`.toLowerCase().includes(q)))
			.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
			.slice(0, 40);
		$('.picker-list', ov).innerHTML = items
			.map(
				(c) =>
					`<button class="picker-item" data-key="${esc(c.key)}">${stateChip(c)}<span>${esc(c.title || c.name)}</span><span class="muted small">${esc(base(c.cwd))}</span></button>`,
			)
			.join('');
	};
	input.addEventListener('input', draw);
	input.addEventListener('mousedown', (e) => e.stopPropagation());
	ov.onclick = (e) => {
		const it = e.target.closest('[data-key]');
		if (it) assignPane(p, { kind: 'card', key: it.dataset.key });
		else if (e.target.closest('[data-shell]')) promptCwd().then((cwd) => cwd && assignPane(p, { kind: 'shell', cwd }));
		else if (e.target.closest('[data-close]')) closePaneByUser(p.id);
	};
	draw();
	p.redrawOverlay = draw;
}
/** The folder for a new shell; null when the user cancels, `~` when the field is left empty. */
async function promptCwd() {
	const got = await askDialog({ title: t('pane.shellPrompt'), input: { value: short(repoRoots[0]) || '~', required: false, label: t('pane.shellPrompt') }, confirm: t('pane.openShell') });
	return got === null ? null : got || '~';
}

// ---------- drag and drop: card → pane edge/centre ----------
let dropBox = null;
function dropZone(e, el) {
	const r = el.getBoundingClientRect();
	const x = (e.clientX - r.left) / r.width;
	const y = (e.clientY - r.top) / r.height;
	const edge = Math.min(x, 1 - x, y, 1 - y);
	if (edge > 0.25) return { zone: 'center', box: [0, 0, 1, 1] };
	if (edge === x) return { zone: 'left', box: [0, 0, 0.5, 1] };
	if (edge === 1 - x) return { zone: 'right', box: [0.5, 0, 0.5, 1] };
	if (edge === y) return { zone: 'top', box: [0, 0, 1, 0.5] };
	return { zone: 'bottom', box: [0, 0.5, 1, 0.5] };
}
function showDropBox(el, box) {
	if (!dropBox) {
		dropBox = document.createElement('div');
		dropBox.className = 'drop-indicator';
	}
	if (dropBox.parentNode !== el) el.appendChild(dropBox);
	Object.assign(dropBox.style, { left: box[0] * 100 + '%', top: box[1] * 100 + '%', width: box[2] * 100 + '%', height: box[3] * 100 + '%' });
}
function hideDropBox() {
	if (dropBox) dropBox.remove();
}
// A pane lands on one of four halves, split along the diagonals; there is no "replace" slot for a pane.
const SIDE_BOX = { left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5] };
function paneSide(e, el) {
	const r = el.getBoundingClientRect();
	const x = (e.clientX - r.left) / r.width - 0.5;
	const y = (e.clientY - r.top) / r.height - 0.5;
	return Math.abs(x) > Math.abs(y) ? (x < 0 ? 'left' : 'right') : y < 0 ? 'top' : 'bottom';
}
let dragPaneId = null;
function wirePaneDrag(el, id) {
	const head = $('.pane-head', el);
	// Only the title area drags: a press on a button leaves the head undraggable.
	head.addEventListener('mousedown', (e) => (head.draggable = !e.target.closest('button') && panes.size > 1));
	head.addEventListener('dragstart', (e) => {
		dragPaneId = id;
		e.dataTransfer.setData('text/x-pane-id', id);
		e.dataTransfer.effectAllowed = 'move';
		el.classList.add('dragging');
	});
	head.addEventListener('dragend', () => {
		dragPaneId = null;
		head.draggable = false;
		el.classList.remove('dragging');
		hideDropBox();
	});
}
const layoutShape = (n) => (n.t === 'pane' ? n.id : `${n.dir}(${layoutShape(n.a)},${layoutShape(n.b)})`);
/** Moves a pane's node in the layout tree. The pane's element, terminal and socket stay: only the layout is rebuilt. */
function movePane(srcId, targetId, side) {
	if (!layout || srcId === targetId || !panes.has(srcId) || !panes.has(targetId)) return false;
	const dir = side === 'left' || side === 'right' ? 'row' : 'col';
	const after = side === 'right' || side === 'bottom';
	const leaf = { t: 'pane', id: srcId };
	const next = replaceNode(replaceNode(layout, srcId, () => null), targetId, (n) => ({ t: 'split', dir, r: 0.5, a: after ? n : leaf, b: after ? leaf : n }));
	if (layoutShape(next) === layoutShape(layout)) return false; // already there
	layout = next;
	maxedId = null;
	renderLayout(); // fits every terminal on the next frame
	focusPane(srcId, false);
	return true;
}

// Keyboard way (UX-K3): ⋯ → Move pane…, arrows walk the drop spot, Enter drops, Esc cancels.
let moveMode = null;
function announceMove() {
	const tp = panes.get(moveMode.target);
	$('#moveLive').textContent = t('pane.moveAt', { side: t('pane.side.' + moveMode.side), title: paneTitle(tp) });
}
function showMoveBox() {
	const tp = panes.get(moveMode.target);
	showDropBox(tp.el, SIDE_BOX[moveMode.side]);
	announceMove();
}
function startMove(p) {
	const others = [...panes.values()].filter((x) => x.id !== p.id && x.el.offsetWidth);
	if (!others.length) return;
	moveMode = { src: p.id, target: others[0].id, side: 'right' };
	p.el.classList.add('move-source');
	showMoveBox();
	$('#moveLive').textContent = t('pane.moveStart', { title: paneTitle(p) }) + ' ' + $('#moveLive').textContent;
}
function endMove(drop) {
	if (!moveMode) return;
	const m = moveMode;
	moveMode = null;
	hideDropBox();
	const src = panes.get(m.src);
	if (src) src.el.classList.remove('move-source');
	if (drop && movePane(m.src, m.target, m.side)) $('#moveLive').textContent = t('pane.moved', { title: paneTitle(panes.get(m.src)) });
	else $('#moveLive').textContent = t(drop ? 'pane.moveSame' : 'pane.moveCancel');
	if (src && src.term) src.term.focus();
}
document.addEventListener(
	'keydown',
	(e) => {
		if (!moveMode) return;
		if (!panes.has(moveMode.src) || !panes.has(moveMode.target)) return endMove(false);
		e.preventDefault();
		e.stopImmediatePropagation();
		if (e.key === 'Escape') return endMove(false);
		if (e.key === 'Enter') return endMove(true);
		const side = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' }[e.key];
		if (!side) return;
		if (side !== moveMode.side) moveMode.side = side;
		else {
			// Same arrow again: walk to the pane beyond this one, landing on its near edge.
			let next = neighborOf(moveMode.target, e.key);
			if (next === moveMode.src) next = neighborOf(next, e.key);
			if (next) {
				moveMode.target = next;
				moveMode.side = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }[side];
			}
		}
		showMoveBox();
	},
	true,
);

function wireDrop(el, id) {
	el.addEventListener('dragover', (e) => {
		if (e.dataTransfer.types.includes('text/x-pane-id')) {
			if (dragPaneId === id) return; // on its own place: not a target
			e.preventDefault();
			e.stopPropagation();
			return showDropBox(el, SIDE_BOX[paneSide(e, el)]);
		}
		if (!e.dataTransfer.types.includes('text/x-card-key')) return;
		e.preventDefault();
		e.stopPropagation();
		showDropBox(el, dropZone(e, el).box);
	});
	el.addEventListener('dragleave', (e) => {
		if (!el.contains(e.relatedTarget)) hideDropBox();
	});
	el.addEventListener('drop', (e) => {
		const pid = e.dataTransfer.getData('text/x-pane-id');
		if (pid) {
			hideDropBox();
			e.preventDefault();
			e.stopPropagation();
			if (pid !== id) movePane(pid, id, paneSide(e, el));
			return;
		}
		const key = e.dataTransfer.getData('text/x-card-key');
		hideDropBox();
		if (!key) return;
		e.preventDefault();
		e.stopPropagation();
		dropCard(key, id, dropZone(e, el).zone);
	});
}
function dropCard(key, targetId, zone) {
	const c = cardByKey(key);
	if (!c) return;
	const existing = termPanes().find((p) => p.key === c.key);
	if (existing && existing.id === targetId) return;
	if (existing) closePane(existing.id); // moving a session to another spot
	if (!panes.has(targetId)) return openCardPane(key);
	if (zone === 'center') openCardPane(key, { target: targetId, replace: true });
	else openCardPane(key, { target: targetId, dir: zone === 'left' || zone === 'right' ? 'row' : 'col', after: zone === 'right' || zone === 'bottom' });
}
$('#layoutRoot').addEventListener('dragover', (e) => {
	if (!layout && e.dataTransfer.types.includes('text/x-card-key')) e.preventDefault();
});
$('#layoutRoot').addEventListener('drop', (e) => {
	const key = e.dataTransfer.getData('text/x-card-key');
	if (!layout && key) {
		e.preventDefault();
		openCardPane(key);
	}
});

// ---------- xterm per pane ----------
/** xterm colours from the --term-* tokens, read again on each theme change (UX25). */
function termTheme() {
	return { background: getComputedStyle(document.documentElement).getPropertyValue('--term-bg').trim() || '#0f0f10' };
}
function ensureTerm(p) {
	if (p.term) return;
	const term = new Terminal({
		fontFamily: 'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "DejaVu Sans Mono", "D2Coding", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans Mono CJK KR", monospace',
		fontSize: 13,
		cursorBlink: true,
		allowProposedApi: true,
		scrollback: 8000,
		theme: termTheme(),
	});
	const fit = new FitAddon.FitAddon();
	term.loadAddon(fit);
	term.open($('.pane-term', p.el));
	termLinks.attach(term, p);
	const send = (data) => p.ws && p.ws.readyState === 1 && p.ws.send(JSON.stringify({ type: 'in', data }));
	term.onData(send);
	term.onResize(({ cols, rows }) => p.ws && p.ws.readyState === 1 && p.ws.send(JSON.stringify({ type: 'resize', cols, rows })));
	term.attachCustomKeyEventHandler((e) => termKeys(e, p, send));
	term.textarea.addEventListener('focus', () => focusPane(p.id, false));
	const resizer = new ResizeObserver(() => requestAnimationFrame(() => fitPane(p)));
	resizer.observe($('.pane-term', p.el));
	Object.assign(p, { term, fit, resizer });
}

// Panel shortcuts use ⌘ on macOS and Ctrl elsewhere (⌘⌥ / Ctrl+Alt + arrows to move focus).
const primary = (e) => (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
function isPanelKey(e) {
	if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'Backquote') return 'toggle';
	if (!primary(e)) return null;
	if (e.code === 'Backslash' && !e.altKey) return e.shiftKey ? 'splitDown' : 'splitRight';
	if (e.altKey && !e.shiftKey && e.key.startsWith('Arrow')) return 'focus';
	if (e.shiftKey && !e.altKey && e.key === 'Enter') return 'max';
	if (e.shiftKey && !e.altKey && e.code === 'KeyE') return 'changes';
	return null;
}

// Editing keys → the readline keys Claude Code's input understands (verified: ^A ^E ^U ^W ESC-b ESC-f ESC-CR).
// macOS: ⌘ ←/→/⌫ and ⌥ ←/→/⌫. Windows/Linux: Home/End, Ctrl ←/→/⌫/Del, Ctrl+Shift+C/V, Ctrl+C copies a selection.
function termKeys(e, p, send) {
	if (e.type !== 'keydown') return true;
	if (isPanelKey(e)) return false; // handled by the document listener
	const only = (k) => ['metaKey', 'ctrlKey', 'altKey'].every((m) => !!e[m] === (m === k)) && !e.shiftKey;
	const map = IS_MAC
		? only('metaKey')
			? { ArrowLeft: '\x01', ArrowRight: '\x05', Backspace: '\x15', Delete: '\x0b' }
			: only('altKey')
				? { ArrowLeft: '\x1bb', ArrowRight: '\x1bf', Backspace: '\x17', Delete: '\x1bd' }
				: {}
		: only('ctrlKey')
			? { ArrowLeft: '\x1bb', ArrowRight: '\x1bf', Backspace: '\x17', Delete: '\x1bd' }
			: only(null)
				? { Home: '\x01', End: '\x05' }
				: {};
	if (map[e.key]) {
		e.preventDefault();
		send(map[e.key]);
		return false;
	}
	if (e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey && e.key === 'Enter') {
		e.preventDefault();
		send('\x1b\r'); // newline in Claude's input, as `/terminal-setup` binds it
		return false;
	}
	if (IS_MAC && only('metaKey')) {
		if (e.key === 'k') return e.preventDefault(), p.term.clear(), false;
		if (e.key === 'ArrowUp') return e.preventDefault(), p.term.scrollToTop(), false;
		if (e.key === 'ArrowDown') return e.preventDefault(), p.term.scrollToBottom(), false;
	}
	if (!IS_MAC) {
		const ctrlShift = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
		// Ctrl+C with a selection copies (like Windows Terminal); without one it reaches the session as an interrupt.
		if ((ctrlShift && e.code === 'KeyC') || (only('ctrlKey') && e.code === 'KeyC' && p.term.hasSelection())) {
			e.preventDefault();
			navigator.clipboard.writeText(p.term.getSelection()).catch(() => {});
			p.term.clearSelection();
			return false;
		}
		if (ctrlShift && e.code === 'KeyV') return false; // the browser pastes into the terminal
		if (only('ctrlKey') && e.key === 'Home') return e.preventDefault(), p.term.scrollToTop(), false;
		if (only('ctrlKey') && e.key === 'End') return e.preventDefault(), p.term.scrollToBottom(), false;
	}
	return true;
}

/** Shortcut table for the help panel, with the keys of this OS. */
function renderHelp() {
	const k = IS_MAC
		? { line: '⌘ ← / ⌘ →', word: '⌥ ← / ⌥ →', del: '⌘ ⌫ / ⌥ ⌫', clear: '⌘ K', scroll: '⌘ ↑ / ⌘ ↓', copy: '⌘ C / ⌘ V', right: '⌘ \\', down: '⌘ ⇧ \\', focus: '⌘ ⌥ ← ↑ → ↓', max: '⌘ ⇧ Enter', changes: '⌘ ⇧ E' }
		: { line: 'Home / End', word: 'Ctrl ← / Ctrl →', del: 'Ctrl ⌫', clear: null, scroll: 'Ctrl Home / Ctrl End', copy: 'Ctrl Shift C / Ctrl Shift V', right: 'Ctrl \\', down: 'Ctrl Shift \\', focus: 'Ctrl Alt ← ↑ → ↓', max: 'Ctrl Shift Enter', changes: 'Ctrl Shift E' };
	const head = (key) => `<tr><th colspan="2">${esc(t(key))}</th></tr>`;
	const row = (keys, key) => (keys ? `<tr><td class="mono">${esc(keys)}</td><td>${esc(t(key))}</td></tr>` : '');
	$('#helpTable').innerHTML = [
		head('help.inTerm'),
		row(k.line, 'help.lineEdge'),
		row(k.word, 'help.word'),
		row(k.del, 'help.delete'),
		row('Shift Enter', 'help.newline'),
		row(k.clear, 'help.clear'),
		row(k.scroll, 'help.scroll'),
		row(k.copy, 'help.copyPaste'),
		IS_MAC ? '' : row('Ctrl C', 'help.copyNote'),
		head('help.panel'),
		row(k.right, 'help.splitRight'),
		row(k.down, 'help.splitDown'),
		row(k.focus, 'help.focus'),
		row(k.max, 'help.max'),
		row(k.changes, 'help.changes'),
		row('Ctrl `', 'help.togglePanel'),
		row('Esc', 'help.esc'),
		head('help.board'),
		row('/', 'help.search'),
		row('n', 'help.newTask'),
		row('r', 'help.inbox'),
		row('?', 'help.showHelp'),
		row('j / k', 'help.moveCard'),
		row('Enter', 'help.openCard'),
		row('i', 'help.openDetails'),
		row('e', 'help.editCard'),
		head('help.session'),
		row('←', 'help.agentList'),
		row('Ctrl Z', 'help.detach'),
	].join('');
}

function fitPane(p) {
	if (!p.fit || !p.el.isConnected || !p.el.offsetWidth) return;
	try {
		p.fit.fit();
	} catch {}
}
/**
 * A session open in two places (the app window and a browser tab, two panes, your own `tmux attach`) takes the size
 * of the last active one, which cuts off the bottom of a smaller pane. The pane in view asks for its size again.
 */
function claimSize(p) {
	if (!p || !p.term || !p.ws || p.ws.readyState !== 1 || !p.el.offsetWidth) return;
	fitPane(p);
	p.ws.send(JSON.stringify({ type: 'resize', cols: p.term.cols, rows: p.term.rows, claim: true }));
}
function claimVisible() {
	if (document.hidden) return;
	// The focused pane goes last, so it wins when two panes here show the same session.
	for (const p of panes.values()) if (p.id !== focusedId) claimSize(p);
	claimSize(panes.get(focusedId));
}
window.addEventListener('focus', claimVisible);
document.addEventListener('visibilitychange', claimVisible);
function fitAll() {
	for (const p of panes.values()) fitPane(p);
}
// Cell size is measured with the font in use: re-fit once the fonts are ready (the first fit can use a fallback).
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => fitAll());

// text and buttonLabel are functions, so a language switch can redraw the overlay (p.redrawOverlay).
function overlay(p, text, buttonLabel, bottom) {
	const ov = $('.pane-overlay', p.el);
	p.redrawOverlay = null;
	// At the bottom the terminal output (the error) stays readable above it.
	ov.classList.toggle('bottom', !!bottom);
	if (!text) return (ov.hidden = true);
	ov.hidden = false;
	ov.onclick = (e) => {
		if (e.target.dataset.go) connectPane(p, false, true);
	};
	const draw = () => {
		const label = buttonLabel && buttonLabel();
		ov.innerHTML = `<div>${esc(text())}</div>${label ? `<button class="btn" data-go="1">${esc(label)}</button>` : ''}`;
	};
	draw();
	p.redrawOverlay = draw;
}

/** ADR 0004 A6: a question from the start path (allow the start command; go on after it failed), under the output. */
const PANE_CHOICES = { allow: [['once', 'auto.once'], ['always', 'auto.always'], ['skip', 'auto.skip']], failed: [['start', 'auto.startAnyway'], ['stop', 'auto.stop']] };
function paneChoice(p, sock, msg) {
	const opts = PANE_CHOICES[msg.kind];
	if (!opts) return;
	const ov = $('.pane-overlay', p.el);
	ov.classList.add('bottom');
	ov.hidden = false;
	ov.onclick = (e) => {
		const b = e.target.closest('[data-choice]');
		if (!b) return;
		if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'choice', id: msg.id, value: b.dataset.choice }));
		overlay(p, null);
		p.term.focus();
	};
	const draw = () => (ov.innerHTML = `<div>${esc(t(msg.kind === 'allow' ? 'auto.paneAllow' : 'auto.paneFailed'))}</div>${opts.map(([v, k], i) => `<button type="button" class="btn${i ? ' ghost' : ''}" data-choice="${v}">${esc(t(k))}</button>`).join('')}`);
	draw();
	p.redrawOverlay = draw;
	$('[data-choice]', ov).focus();
}

/** Claude refused an untrusted folder: show Claude's own trust question in this pane; the task starts once it is accepted. */
function trustOverlay(p) {
	const dir = p.trustDir;
	const ov = $('.pane-overlay', p.el);
	ov.classList.remove('bottom');
	ov.hidden = false;
	ov.onclick = (e) => {
		const b = e.target.closest('[data-trust]');
		if (!b) return;
		p.trustDir = null;
		p.trustStep = b.dataset.trust === 'here';
		connectPane(p, false, true);
	};
	const draw = () =>
		(ov.innerHTML = `<div>${esc(t('pane.trust', { dir: tildeOf(dir) }))}</div><div class="row"><button type="button" class="btn" data-trust="here">${esc(t('pane.trustHere'))}</button><button type="button" class="btn ghost" data-trust="again">${esc(t('pane.startAgain'))}</button></div>`);
	draw();
	p.redrawOverlay = draw;
}
const tildeOf = (d) => String(d || '').replace(/^\/(Users|home)\/[^/]+/, '~');

function disconnect(p) {
	if (p.ws) {
		p.ws.onclose = null;
		p.ws.close();
		p.ws = null;
	}
}

/**
 * The confirms before a card session opens, in order: a second Codex writer, an observed session open elsewhere, an
 * agent's proposed task. Returns { force, proposed }, or null after it drew the pane's stop or error overlay.
 */
async function preflight(p, c, mode) {
	const opts = () => terminalOptions(cardByKey(p.key));
	const stop = () => (overlay(p, () => opts().note || t('pane.notConnected'), () => opts().label), null);
	let force = false;
	let proposed = false;
	if (!c) return { force, proposed };
	// Phase 2b ownership: before continuing a Codex thread, ask whether another process writes it now.
	if (mode === 'resume' && c.agent === 'codex') {
		let r;
		try {
			r = await api(`/api/cards/${encodeURIComponent(c.key)}/writer`);
		} catch (err) {
			// Fail closed (CR-42): a failed check never becomes force=1; Reconnect runs the check again.
			overlay(p, () => t('pane.writerCheckFailed', { msg: err.message }), () => t('pane.reconnect'));
			return null;
		}
		if (r.writer) {
			const ok = await askDialog({
				title: t('pane.observedTitle'),
				body: r.writer.unknown ? t('pane.writerUnknown') : t('pane.twoWriters', { who: r.writer.pid ? `${r.writer.command || 'codex'} (pid ${r.writer.pid})` : 'Codex' }),
				confirm: t('pane.observedOpen'),
				danger: true,
			});
			if (!ok) return stop();
			force = true;
		}
	}
	// PM-F11: opencode and Antigravity have no writer lock to read, so the board asks once whether another terminal has it open.
	if (mode === 'resume' && observedUi(c)) {
		const ok = await askDialog({
			title: t('pane.observedTitle'),
			body: t('pane.observedWriters'),
			confirm: t('pane.observedOpen'),
			remember: { key: 'cb_ack_observed_resume', label: t('dlg.dontAsk') },
		});
		if (!ok) return stop();
	}
	// Review R2: an agent wrote this task. Show its spec before it becomes the new session's first prompt.
	if (mode === 'start' && c.proposedBy) {
		const sp = c.spec || {};
		const spec = [sp.goal, ...(sp.dos || []), ...(sp.done || [])].filter(Boolean).join('\n').slice(0, 1500);
		const ok = await askDialog({ title: t('pane.labelStart'), body: t('pane.startProposed', { name: c.proposedBy.name, title: c.title || c.name, spec }), confirm: t('pane.labelStart') });
		if (!ok) return stop();
		proposed = true;
	}
	return { force, proposed };
}

async function connectPane(p, restoring, confirmed) {
	await signedIn;
	if (p.kind === 'empty') return showPicker(p);
	if (p.kind === 'changes') {
		overlay(p, null);
		return loadChangesPane(p, true);
	}
	let mode = p.kind;
	let force = false;
	let proposed = false;
	if (p.kind === 'card') {
		const c = cardByKey(p.key);
		const o = terminalOptions(c);
		const opts = () => terminalOptions(cardByKey(p.key));
		if (!o.mode) return overlay(p, () => opts().note);
		if (!o.auto && !confirmed) return overlay(p, () => opts().note || t('pane.notConnected'), () => opts().label);
		mode = p.trustStep ? 'trust' : o.mode;
		// A newer connect, or a closed pane, wins over a confirm still open from this one.
		const seq = (p.connectSeq = (p.connectSeq || 0) + 1);
		const pre = await preflight(p, c, mode);
		if (!pre || p.connectSeq !== seq || panes.get(p.id) !== p) return;
		({ force, proposed } = pre);
	}
	disconnect(p);
	ensureTerm(p);
	p.exitCode = null;
	overlay(p, null);
	fitPane(p);
	const q = new URLSearchParams({ mode, cols: p.term.cols, rows: p.term.rows });
	if (p.key) q.set('key', p.key);
	if (p.kind === 'shell') q.set('cwd', p.cwd || '~');
	if (force) q.set('force', '1');
	if (proposed) q.set('proposed', '1');
	q.set('k', signKey());
	const sock = new WebSocket(`ws://${location.host}/pty?${q}`);
	p.ws = sock;
	sock.onopen = () => {
		// The pane may have changed size between the query and now (an app window settling, a late font): a resize
		// before the socket opened was dropped, and a pty taller than the screen hides the agent's input line.
		fitPane(p);
		sock.send(JSON.stringify({ type: 'resize', cols: p.term.cols, rows: p.term.rows }));
		if (!restoring) p.term.focus();
	};
	sock.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.type === 'out') {
			p.term.write(msg.data);
			// Verify buttons type a command into a new shell once its startup output settles (earlier input can be
			// discarded by the shell's init). Enter stays with the user.
			if (p.pendingInput) {
				clearTimeout(p.pendingTimer);
				p.pendingTimer = setTimeout(() => {
					if (p.pendingInput && sock.readyState === 1) sock.send(JSON.stringify({ type: 'in', data: p.pendingInput }));
					p.pendingInput = null;
				}, 400);
			}
		}
		else if (msg.type === 'trust') p.trustDir = p.trustDirLast = msg.dir;
		else if (msg.type === 'trusted') p.trusted = true;
		else if (msg.type === 'job') p.jobId = msg.id;
		else if (msg.type === 'choice') paneChoice(p, sock, msg);
		else if (msg.type === 'exit') (p.exitCode = msg.code), p.term.write(`\r\n\x1b[2m${t('pane.exit', { code: msg.code })}\x1b[0m\r\n`);
	};
	sock.onclose = () => {
		if (p.ws !== sock) return;
		p.ws = null;
		if (mode === 'update') {
			setTimeout(() => loadAgents(true), 500);
			return toast(t('version.updated'));
		}
		if (mode === 'respawn') return toast(t('version.respawned'));
		if (mode === 'start') setTimeout(refresh, 1500);
		if (p.trustDir) return trustOverlay(p);
		// After Claude's trust question: start the task when the trust was recorded; otherwise offer the choice again.
		if (mode === 'trust') {
			p.trustStep = false;
			if (p.trusted) return (p.trusted = false), connectPane(p, false, true);
			p.trustDir = p.trustDirLast;
			return trustOverlay(p);
		}
		// A failed start says why; "keeps running" would hide the error and is false when the process exited.
		if (typeof p.exitCode === 'number' && p.exitCode !== 0) return overlay(p, () => t('pane.exitedCode', { code: p.exitCode }), () => t('pane.reconnect'), true);
		overlay(p, () => t(p.kind === 'card' ? 'pane.lost' : 'pane.ended'), () => t('pane.reconnect'));
	};
}

// ---------- Changes pane (plan changes-view P2, design A) ----------
// A pane kind next to the terminals: done criteria, mode switch, file list, line diff, verify buttons.
const CHANGE_MODES = ['turn', 'uncommitted', 'branch'];
const CHANGES_PANE_TTL = 4000; // board polls reload a Changes pane at most this often
const TURN_PANE_IDLE_MS = 15000; // "last turn" of a session that did not move: reloaded only this often (CR-18)

/** `at` = { file, mode }: open at that file in that mode (UX8: a file row of the drawer's Changes tab). */
function openChangesPane(key, repo, at) {
	const c = cardByKey(key);
	if (!c || !view.changes) return;
	if (popped) return toTerminals({ type: 'open', key: c.key, kind: 'changes', repo });
	showPanel(true);
	const goTo = (p) => {
		if (!at || !p.cv) return;
		Object.assign(p.cv, { sel: at.file, all: false, mode: at.mode || p.cv.mode });
		p.mode = p.cv.mode;
		drawChangesPane(p);
		loadChangesPane(p, true);
	};
	const existing = [...panes.values()].find((p) => p.kind === 'changes' && p.key === c.key);
	if (existing) {
		if (repo && existing.cv && existing.cv.repo !== repo) {
			existing.cv.repo = repo;
			if (!at) loadChangesPane(existing, true);
		}
		goTo(existing);
		return focusPane(existing.id);
	}
	// One Changes pane per window by default (rule 6): an unpinned one moves to this session.
	const follower = [...panes.values()].find((p) => p.kind === 'changes' && !p.pin);
	if (follower) {
		retarget(follower, c.key, repo);
		goTo(follower);
		return focusPane(follower.id);
	}
	const term = termPanes().find((p) => p.key === c.key);
	splitPane(term ? term.id : focusedId, 'row', true, { kind: 'changes', key: c.key, repo, ...(at ? { sel: at.file, mode: at.mode } : {}) });
	renderBoard();
}

/** Shows another session in a Changes pane; the diff mode stays, the repository goes back to the default. */
function retarget(p, key, repo) {
	if (p.key === key && !repo) return;
	p.key = key;
	p.repo = repo || null;
	if (p.cv) Object.assign(p.cv, { repo: repo || null, repos: null, data: null, error: null, diff: null, sel: null, all: false, seen: null });
	if (maxedId) renderLayout(); // focus mode shows the Changes pane of the maximized terminal
	else {
		updatePaneHeads();
		saveLayout();
	}
	drawChangesPane(p);
	loadChangesPane(p, true);
}
/** Unpinned Changes panes follow the focused terminal, unless a pane already shows that session (plan P3). */
function followFocus(key) {
	const all = [...panes.values()].filter((p) => p.kind === 'changes');
	if (!cardByKey(key) || all.some((p) => p.key === key)) return;
	for (const p of all) if (!p.pin) retarget(p, key);
}
function togglePin(p) {
	p.pin = !p.pin;
	updatePaneHeads();
	saveLayout();
	// Unpinned again: catch up with the focused terminal.
	const f = panes.get(focusedId);
	if (!p.pin && f && f.kind === 'card' && f.key) followFocus(f.key);
}
/** A pinned Changes pane beside every terminal that has none; the pane clicked is pinned to its session too. */
function changesForEach(p) {
	const back = focusedId;
	p.pin = true;
	for (const term of termPanes()) {
		if (term.kind !== 'card' || !term.key || !cardByKey(term.key)) continue;
		if ([...panes.values()].some((x) => x.kind === 'changes' && x.key === term.key)) continue;
		splitPane(term.id, 'row', true, { kind: 'changes', key: term.key, pin: true, mode: p.cv && p.cv.mode, r: 0.6 });
	}
	updatePaneHeads();
	saveLayout();
	if (panes.has(back)) focusPane(back, false);
}

/** Two pinned Changes panes side by side, branch mode, on the same file (P5 "view both diffs"). */
function openBothDiffs(aKey, aRepo, bKey, bRepo, file) {
	if (!view.changes) return;
	if (popped) return toTerminals({ type: 'both', a: [aKey, aRepo], b: [bKey, bRepo], file });
	showPanel(true);
	const show = (key, repo, beside) => {
		let p = [...panes.values()].find((x) => x.kind === 'changes' && x.key === key);
		if (!p) p = splitPane(beside ? beside.id : focusedId, 'row', true, { kind: 'changes', key, repo, mode: 'branch', pin: true });
		p.pin = true;
		p.key = key;
		p.cv = p.cv || { mode: 'branch', repo, repos: null, data: null, error: null, sel: null, diff: null, at: 0, seen: null, seq: 0 };
		Object.assign(p.cv, { mode: 'branch', repo, sel: file || null, all: false, data: null, diff: null, error: null });
		loadChangesPane(p, true);
		return p;
	};
	const a = show(aKey, aRepo, null);
	show(bKey, bRepo, a);
	updatePaneHeads();
	saveLayout();
}

async function loadChangesPane(p, force) {
	const c = cardByKey(p.key);
	p.cv = p.cv || { mode: CHANGE_MODES.includes(p.mode) ? p.mode : 'turn', repo: p.repo || null, repos: null, data: null, error: null, sel: p.sel || null, diff: null, at: 0, seen: null, seq: 0 };
	const cv = p.cv;
	if (!c) return drawChangesPane(p);
	// A poll reloads only when the session moved. "Last turn" also reloads every TURN_PANE_IDLE_MS: the user may edit files
	// while the agent waits. Each reload snapshots the repository on the server (CR-18).
	if (!force && Date.now() - cv.at < CHANGES_PANE_TTL) return;
	if (!force && cv.seen === c.updatedAt && (cv.mode !== 'turn' || Date.now() - cv.at < TURN_PANE_IDLE_MS)) return;
	const seq = ++cv.seq;
	cv.at = Date.now();
	cv.seen = c.updatedAt;
	const base = `/api/cards/${encodeURIComponent(c.key)}`;
	const rq = () => (cv.repo ? '&repo=' + encodeURIComponent(cv.repo) : '');
	let data = null;
	let error = null;
	try {
		data = await api(`${base}/changes?mode=${cv.mode}${rq()}`);
	} catch (e) {
		error = { msg: e.message, code: e.data && e.data.code };
		if (e.data && e.data.repos) Object.assign(cv, { repos: e.data.repos, repo: e.data.repo });
	}
	if (seq !== cv.seq) return;
	Object.assign(cv, { data, error });
	if (data) Object.assign(cv, { repo: data.repo, repos: data.repos });
	if (data && !data.files.some((f) => f.path === cv.sel)) cv.sel = data.files.length ? data.files[0].path : null;
	if (data && cv.sel) {
		try {
			const d = await api(`${base}/diff?mode=${cv.mode}&file=${encodeURIComponent(cv.sel)}${cv.all ? '&all=1' : ''}${rq()}`);
			if (seq !== cv.seq) return;
			cv.diff = d;
		} catch (e) {
			cv.diff = { error: e.message };
		}
	} else cv.diff = null;
	drawChangesPane(p);
}

/** Old/new line numbers from the hunk headers, so each diff line shows where it is. */
function diffRows(lines) {
	let o = 0;
	let n = 0;
	return lines.map((l) => {
		const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
		if (h) {
			o = +h[1];
			n = +h[2];
			return { cls: 'hunk', num: '', text: l };
		}
		if (l.startsWith('+')) return { cls: 'add', num: n++, text: l.slice(1), sign: '+' };
		if (l.startsWith('-')) return { cls: 'del', num: o++, text: l.slice(1), sign: '−' };
		if (l.startsWith('\\') || l.startsWith('Binary files ')) return { cls: 'meta', num: '', text: l };
		if (l === '' ) return null;
		o++;
		return { cls: 'ctx', num: n++, text: l.slice(1), sign: '' };
	}).filter(Boolean);
}

function drawChangesPane(p) {
	const box = $('.pane-changes', p.el);
	const c = cardByKey(p.key);
	const cv = p.cv;
	if (!c || !cv) return (box.innerHTML = `<div class="cp-empty muted">${esc(t('pane.noCard'))}</div>`);
	const spec = c.spec || {};
	const done = (spec.done || []).filter(Boolean);
	const criteria = done.length
		? `<div class="cp-criteria"><span class="cp-label">${esc(t('changes.criteria'))}</span>${done.map((d) => `<span class="cp-crit" title="${esc(d)}">${esc(d)}</span>`).join('')}</div>`
		: '';
	const seg = `<div class="seg" role="group" aria-label="${esc(t('changes.mode'))}">${CHANGE_MODES.map(
		(m) => `<button type="button" class="seg-btn" data-pmode="${m}" aria-pressed="${m === cv.mode}" title="${esc(t('changes.' + m + 'Tip'))}">${esc(t('changes.' + m))}</button>`,
	).join('')}</div>`;
	const d = cv.data;
	let sum = '';
	const notes = [];
	if (d) {
		sum = `<span class="mono"><span class="add">+${d.totals.add}</span> <span class="del">−${d.totals.del}</span> · ${esc(tn('changes.files', d.totals.files))}</span>`;
		if (d.mode === 'turn') {
			const at = new Date(d.turnAt);
			const today = at.toDateString() === new Date().toDateString();
			const time = at.toLocaleString(LANG, today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
			sum += `<span class="muted">${esc(t('changes.sinceTurn', { time }))}</span>`;
			if (d.late) notes.push(['needs', t('changes.late')]);
			if (d.skipped) notes.push(['info', tn('changes.skipped', d.skipped)]);
			if (d.others && d.others.length) notes.push(['needs', t('changes.mixed', { names: d.others.join(', ') })]);
		} else sum += baseLabelHtml(d);
	}
	let body;
	if (cv.error && cv.error.code === 'no-turn')
		body = `<div class="cp-empty"><div>${esc(t('changes.noTurn'))}</div><button class="btn small" data-pmode="uncommitted">${esc(t('changes.showUncommitted'))}</button></div>`;
	else if (cv.error) body = `<div class="cp-empty form-error">${esc(cv.error.msg)}</div>`;
	else if (!d) body = `<div class="cp-empty muted">${esc(t('misc.loading'))}</div>`;
	else if (!d.files.length) body = `<div class="cp-empty muted">${esc(t('changes.none'))}</div>`;
	else {
		const anyAgent = d.files.some((f) => f.byAgent);
		const files = d.files
			.map(
				(f) =>
					`<button type="button" class="cp-file ${f.path === cv.sel ? 'sel' : ''}" data-pfile="${esc(f.path)}" title="${esc(f.oldPath ? f.oldPath + ' → ' + f.path : f.path)}"><span class="cst cst-${f.status === '?' ? 'u' : f.status.toLowerCase()}">${f.status === '?' ? 'U' : esc(f.status)}</span><span class="cname">${esc(f.path)}</span>${f.byAgent ? `<span class="cp-agent" title="${esc(t('changes.byAgentTip'))}">●</span>` : anyAgent ? '<span></span>' : ''}<span class="cnum">${f.binary ? esc(t('changes.binary')) : `<span class="add">${f.add ? '+' + f.add : ''}</span> <span class="del">${f.del ? '−' + f.del : ''}</span>`}</span></button>`,
			)
			.join('');
		let diff = '';
		const dd = cv.diff;
		if (dd && dd.error) diff = `<div class="cp-empty form-error">${esc(dd.error)}</div>`;
		else if (dd && dd.file) {
			const rows = diffRows(dd.lines);
			diff =
				(rows.length
					? rows.map((r) => `<div class="dl dl-${r.cls}"><span class="dn">${r.num}</span><span class="ds">${r.sign || ''}</span><span class="dt">${esc(r.text)}</span></div>`).join('')
					: `<div class="cp-empty muted">${esc(t(dd.file.binary ? 'changes.binary' : 'changes.noLines'))}</div>`) +
				(dd.cut ? `<div class="cp-cut"><button class="btn small" data-pall>${esc(t('changes.showAll', { n: dd.cut }))}</button></div>` : '');
		}
		body = `<div class="cp-files">${files}</div><div class="cp-diffhead mono">${esc(cv.sel || '')}</div><div class="cp-diff mono">${diff}</div>`;
	}
	const verify = (spec.verify || []).filter(Boolean);
	const foot = `<div class="cp-verify"><span class="cp-label">${esc(t('changes.verify'))}</span>${verify
		.map((v) => `<button type="button" class="btn small" data-pverify="${esc(v)}" title="${esc(t('changes.verifyTip'))}">${esc(v.length > 48 ? v.slice(0, 47) + '…' : v)}</button>`)
		.join('')}<button type="button" class="btn small" data-pshell>${esc(t('changes.openShell'))}</button><button type="button" class="btn small" data-peditor title="${esc(t('editor.tip'))}">${esc(t('editor.open'))}</button></div>`;
	const tabs = repoTabsHtml(cv.repos, cv.repo, 'data-prepo');
	box.innerHTML = `${criteria}${tabs ? `<div class="cp-repos">${tabs}</div>` : ''}<div class="cp-bar">${seg}${sum}</div>${notes.map(([k, x]) => `<div class="cp-note cp-${k}">${esc(x)}</div>`).join('')}<div class="cp-main">${body}</div>${foot}`;
	box.onclick = (e) => changesPaneClick(p, e);
	const sel = box.querySelector('.cp-file.sel');
	if (sel) sel.scrollIntoView({ block: 'nearest' });
}

function changesPaneClick(p, e) {
	const cv = p.cv;
	const c = cardByKey(p.key);
	const m = e.target.closest('[data-pmode]');
	if (m) {
		cv.mode = m.dataset.pmode;
		Object.assign(cv, { data: null, error: null, diff: null, all: false });
		saveLayout();
		drawChangesPane(p);
		return loadChangesPane(p, true);
	}
	const r = e.target.closest('[data-prepo]');
	if (r) {
		if (r.dataset.prepo === cv.repo) return;
		Object.assign(cv, { repo: r.dataset.prepo, data: null, error: null, diff: null, sel: null, all: false });
		saveLayout();
		drawChangesPane(p);
		return loadChangesPane(p, true);
	}
	const bb = e.target.closest('[data-base]');
	if (bb) return openBasePicker(p.key, cv.repo, bb, () => loadChangesPane(p, true));
	const f = e.target.closest('[data-pfile]');
	if (f) {
		cv.sel = f.dataset.pfile;
		cv.all = false;
		return loadChangesPane(p, true);
	}
	if (e.target.closest('[data-pall]')) {
		cv.all = true;
		return loadChangesPane(p, true);
	}
	const v = e.target.closest('[data-pverify]');
	if (v && c) {
		const text = v.dataset.pverify;
		if (/^https?:\/\//.test(text)) return window.open(text, '_blank', 'noopener');
		return openVerifyShell(p, c, text);
	}
	if (e.target.closest('[data-pshell]') && c) openVerifyShell(p, c, null);
	if (e.target.closest('[data-peditor]') && c) openEditor(c, cv.repo);
}

/** A shell in the session's folder under the Changes pane; a verify item is typed in, not run. */
function openVerifyShell(p, c, text) {
	let sh = [...panes.values()].find((x) => x.kind === 'shell' && x.verifyFor === c.key);
	if (!sh) {
		sh = splitPane(p.id, 'col', true, { kind: 'shell', cwd: c.cwd, r: 0.65 }); // the diff keeps most of the height
		sh.verifyFor = c.key;
		if (text) sh.pendingInput = text;
	} else if (text && sh.ws && sh.ws.readyState === 1) sh.ws.send(JSON.stringify({ type: 'in', data: text }));
	focusPane(sh.id);
}

// ---------- view settings, layout presets, editor (plan changes-view P4, design D) ----------
// Per browser: the Changes view and card numbers can be turned off. Presets only rearrange open panes: closing a
// terminal pane ends its process (server.js), so a preset never closes or starts a terminal.
const PRESETS = ['one', 'two', 'editor', 'custom'];

function applyView() {
	document.body.classList.toggle('no-changes', !view.changes);
	if (!view.changes) {
		const had = [...panes.values()].filter((p) => p.kind === 'changes');
		had.forEach((p) => closePane(p.id));
		if (had.length && !panes.size) showPanel(false);
		if (activeTab === 'changes' && detailKey) showTab('overview');
	}
}
function setView(patch) {
	Object.assign(view, patch);
	store.set('cb_view', view);
	applyView();
	renderBoard();
	renderViewSettings();
}

/** ⌘⇧E: closes the Changes panes, or opens one for the focused (else first) terminal. */
function toggleChangesPane() {
	const open = [...panes.values()].filter((p) => p.kind === 'changes');
	if (open.length) {
		open.forEach((p) => closePane(p.id));
		if (!panes.size) showPanel(false);
		return;
	}
	const f = panes.get(focusedId);
	const term = f && f.kind === 'card' ? f : termPanes().find((p) => p.kind === 'card');
	if (term) openChangesPane(term.key);
	else toast(t('layout.noTerminal'));
}

/** n panes in one direction, equal sizes. */
function stack(ids, dir) {
	if (!ids.length) return null;
	if (ids.length === 1) return { t: 'pane', id: ids[0] };
	return { t: 'split', dir, r: 1 / ids.length, a: { t: 'pane', id: ids[0] }, b: stack(ids.slice(1), dir) };
}
/** Open terminals in a stack, with one following Changes pane beside them (D1, D2) or none (D3). */
function arrange(withChanges) {
	for (const p of [...panes.values()]) if (p.kind === 'empty' && panes.size > 1) closePane(p.id);
	const terms = termPanes().filter((p) => p.kind !== 'empty');
	let ch = [...panes.values()].filter((p) => p.kind === 'changes').sort((a, b) => a.pin - b.pin);
	for (const p of ch.slice(withChanges ? 1 : 0)) closePane(p.id);
	ch = withChanges && view.changes ? ch[0] || null : null;
	const f = panes.get(focusedId);
	const card = f && f.kind === 'card' ? f : terms.find((p) => p.kind === 'card');
	if (withChanges && view.changes && !ch && card) {
		ch = createPane({ kind: 'changes', key: card.key });
		connectPane(ch);
	}
	if (ch) ch.pin = false;
	const left = stack(terms.map((p) => p.id), withChanges ? 'col' : 'row');
	layout = ch && left ? { t: 'split', dir: 'row', r: 0.55, a: left, b: { t: 'pane', id: ch.id } } : left || (ch ? { t: 'pane', id: ch.id } : layout);
	maxedId = null;
	renderLayout();
	if (card) focusPane(card.id, false);
}
/** The saved custom layout, built from the panes open now (matched by kind and session); missing terminals are left out. */
function arrangeCustom(saved) {
	const pool = [...panes.values()];
	const take = (n) => {
		const i = pool.findIndex((p) => p.kind === n.kind && (p.key || null) === (n.key || null) && (n.kind !== 'shell' || p.cwd === n.cwd));
		return i < 0 ? null : pool.splice(i, 1)[0];
	};
	const build = (n) => {
		if (!n) return null;
		if (n.t === 'split') {
			const a = build(n.a);
			const b = build(n.b);
			return a && b ? { t: 'split', dir: n.dir, r: n.r, a, b } : a || b;
		}
		let p = take(n);
		if (!p && n.kind === 'changes' && view.changes && cardByKey(n.key)) {
			p = createPane(n);
			connectPane(p);
		}
		return p ? { t: 'pane', id: p.id } : null;
	};
	let tree = build(saved);
	// Panes open now but not in the custom layout stay, in a column on the right.
	const rest = pool.filter((p) => p.kind !== 'empty' && !(p.kind === 'changes' && !view.changes));
	for (const p of pool) if (!rest.includes(p)) closePane(p.id);
	const extra = stack(rest.map((p) => p.id), 'col');
	layout = tree && extra ? { t: 'split', dir: 'row', r: 0.7, a: tree, b: extra } : tree || extra;
	maxedId = null;
	renderLayout();
}

/** Applies a preset in this window. The board forwards it to the terminal window while that window owns the panes. */
function applyPreset(name) {
	if (!PRESETS.includes(name)) return;
	const custom = store.get('cb_custom_layout', null);
	if (name === 'custom' && !custom) return toast(t('layout.noCustom'));
	const inWindow = name === 'two' || (name === 'custom' && custom.window);
	if (!POPOUT) {
		if (name === 'custom') Object.assign(panel, { dock: custom.dock || panel.dock, size: custom.size || panel.size });
		else panel.dock = 'bottom';
		panel.max = false;
		store.set('cb_panel', panel);
		applyPanel();
	}
	if (popped) {
		termChan.postMessage({ type: 'preset', name });
		if (inWindow) focusTerminals();
		return;
	}
	if (name === 'custom') arrangeCustom(custom.tree);
	else arrange(name !== 'editor');
	if (POPOUT) {
		saveLayout();
		if (!inWindow) window.close(); // the board takes the panes back from the saved layout
		return;
	}
	showPanel(true);
	if (inWindow && panes.size) popOut();
	toast(t('layout.applied', { name: t('layout.' + name) }));
}
function saveCustom() {
	// While the terminal window owns the panes, its last saved tree is the current layout.
	const tree = popped ? store.get('cb_layout', null) : serialize(layout);
	if (!tree) return toast(t('layout.nothing'));
	store.set('cb_custom_layout', { tree, window: popped, dock: panel.dock, size: panel.size, at: new Date().toISOString() });
	renderViewSettings();
	toast(t('layout.saved'));
}
function renderViewSettings() {
	const box = $('#setLayout');
	if (!box) return;
	const custom = store.get('cb_custom_layout', null);
	box.innerHTML = PRESETS.map(
		(n) => `<button type="button" class="btn small" data-preset="${n}" ${n === 'custom' && !custom ? 'disabled' : ''} title="${esc(t('layout.' + n + 'Tip'))}">${esc(t('layout.' + n))}</button>`,
	).join('');
	$('#setCustomInfo').textContent = custom ? t('layout.customAt', { time: new Date(custom.at).toLocaleString(LANG) }) : t('layout.customNone');
	$('#setViewChanges').checked = view.changes;
	$('#setViewNumbers').checked = view.numbers;
}

async function openEditor(c, repo) {
	try {
		const r = await api(`/api/cards/${encodeURIComponent(c.key)}/editor`, { method: 'POST', body: repo ? { repo } : {} });
		toast(t('editor.opened', { folder: r.folder }));
	} catch (e) {
		toast(e.data && e.data.code === 'editor-missing' ? t('editor.missing', { error: e.message }) : e.message);
	}
}

applyView();

// ---------- terminal window ----------
// One window owns the terminals at a time. The board window and the terminal window talk over a BroadcastChannel:
// the board forwards "open this card" / "run claude update"; the terminal window sends a heartbeat with its open
// cards, and "closed" when it goes away, so the board takes the terminals back from the saved layout.
const TERM_WIN = 'kanbash-terminals';
const termChan = new BroadcastChannel(TERM_WIN);
let lastAlive = 0;
const openPaneKeys = () => termPanes().map((p) => p.key).filter(Boolean);

function toTerminals(msg) {
	termChan.postMessage(msg);
	focusTerminals();
}
function focusTerminals() {
	// An empty URL returns the open window with that name without reloading it.
	const w = window.open('', TERM_WIN);
	if (w) w.focus();
}
function probeTerminals(ms = 500) {
	return new Promise((resolve) => {
		const start = Date.now();
		termChan.postMessage({ type: 'ping' });
		setTimeout(() => resolve(lastAlive >= start), ms);
	});
}
/** Board window: close the local panes without touching the saved layout. */
function dropLocalPanes() {
	for (const p of panes.values()) {
		disconnect(p);
		if (p.resizer) p.resizer.disconnect();
		if (p.term) p.term.dispose();
	}
	panes.clear();
	layout = null;
	maxedId = focusedId = null;
	$('#layoutRoot').textContent = '';
}
function setPopped(on) {
	if (popped === on) return;
	if (on) dropLocalPanes();
	popped = on;
	if (!on) remoteKeys = [];
	applyPanel();
	renderBoard();
}
function popOut() {
	saveLayout();
	setPopped(true);
	const w = window.open('/?view=terminals', TERM_WIN, 'popup=yes,width=1280,height=820');
	if (!w) {
		setPopped(false);
		restoreLayout();
		toast(t('pane.popupBlocked'));
	}
}
function dockBack() {
	if (POPOUT) return window.close();
	setPopped(false);
	restoreLayout();
	showPanel(true);
}

termChan.onmessage = ({ data: m }) => {
	if (!m || typeof m !== 'object') return;
	if (POPOUT) {
		if (m.type === 'ping') termChan.postMessage({ type: 'alive', keys: openPaneKeys() });
		else if (m.type === 'preset') applyPreset(m.name);
		else if (m.type === 'both' && Array.isArray(m.a) && Array.isArray(m.b)) openBothDiffs(m.a[0], m.a[1], m.b[0], m.b[1], m.file);
		else if (m.type === 'open' && m.kind === 'changes' && cardByKey(m.key)) openChangesPane(m.key, m.repo);
		else if (m.type === 'open' && cardByKey(m.key)) {
			openCardPane(m.key);
			const p = termPanes().find((x) => x.key === m.key);
			if (m.start && p) connectPane(p, false, true);
		} else if (m.type === 'run' && (m.kind === 'update' || m.kind === 'respawn')) splitPane(focusedId, 'row', true, { kind: m.kind });
		return;
	}
	if (m.type === 'alive' || m.type === 'opened') {
		lastAlive = Date.now();
		remoteKeys = Array.isArray(m.keys) ? m.keys : [];
		if (!popped) {
			// A terminal window came up on its own (e.g. reopened from history): it takes the terminals.
			if (m.type === 'opened') {
				saveLayout();
				setPopped(true);
			}
		} else renderBoard();
	} else if (m.type === 'closed' && popped) {
		// A reload of the terminal window also sends "closed": take the terminals back only if it stays silent.
		setTimeout(() => probeTerminals().then((alive) => !alive && dockBack()), 700);
	}
};

if (POPOUT) {
	termChan.postMessage({ type: 'opened', keys: [] });
	setInterval(() => termChan.postMessage({ type: 'alive', keys: openPaneKeys() }), 2000);
	window.addEventListener('pagehide', () => termChan.postMessage({ type: 'closed' }));
} else {
	// The terminal window can die without "closed" (crash, killed browser process): fall back after 8 s of silence.
	setInterval(() => popped && Date.now() - lastAlive > 8000 && probeTerminals().then((alive) => !alive && dockBack()), 4000);
}
$('#btnPopout').addEventListener('click', popOut);
$('#btnDockBack').addEventListener('click', () => window.close());

// ---------- panel chrome ----------
function applyPanel() {
	const main = $('#main');
	if (popped) {
		$('#termPanel').hidden = true;
		$('#panelSplitter').hidden = true;
		$('#btnTerm').classList.add('primary');
		$('#btnTerm').textContent = t('pane.termWindow');
		return;
	}
	$('#btnTerm').textContent = t('top.terminal');
	if (POPOUT) {
		$('#termPanel').hidden = false;
		$('#termPanel').style.flex = '1 1 auto';
		requestAnimationFrame(fitAll);
		return;
	}
	main.classList.toggle('dock-right', panel.dock === 'right');
	main.classList.toggle('panel-max', panel.max);
	$('#termPanel').hidden = !panel.shown;
	$('#panelSplitter').hidden = !panel.shown;
	$('#termPanel').style.flex = `0 1 ${panel.size}%`;
	$('#btnDock').textContent = t(panel.dock === 'right' ? 'pane.dockBottom' : 'pane.dockRight');
	$('#btnPanelMax').textContent = t(panel.max ? 'pane.restore' : 'pane.maxPanel');
	$('#btnTerm').classList.toggle('primary', panel.shown);
	requestAnimationFrame(fitAll);
}
function showPanel(on) {
	if (popped || POPOUT || panel.shown === on) return;
	panel.shown = on;
	if (!on) panel.max = false;
	applyPanel();
	saveLayout();
}
$('#btnTerm').addEventListener('click', () => (popped ? focusTerminals() : showPanel(!panel.shown)));
$('#btnPanelHide').addEventListener('click', () => showPanel(false));
$('#btnPanelMax').addEventListener('click', () => {
	panel.max = !panel.max;
	applyPanel();
	saveLayout();
});
$('#btnDock').addEventListener('click', () => {
	panel.dock = panel.dock === 'right' ? 'bottom' : 'right';
	applyPanel();
	saveLayout();
});
$('#btnShell').addEventListener('click', async () => {
	const cwd = await promptCwd();
	if (!cwd) return; // cancelled
	const f = panes.get(focusedId);
	if (f && f.kind === 'empty') return assignPane(f, { kind: 'shell', cwd });
	splitPane(focusedId, 'row', true, { kind: 'shell', cwd });
});
$('#panelSplitter').addEventListener('mousedown', (e) => {
	e.preventDefault();
	const sp = e.currentTarget;
	sp.classList.add('dragging');
	const rect = $('#main').getBoundingClientRect();
	const move = (ev) => {
		const frac = panel.dock === 'right' ? (rect.right - ev.clientX) / rect.width : (rect.bottom - ev.clientY) / rect.height;
		panel.size = Math.round(Math.min(90, Math.max(12, frac * 100)));
		$('#termPanel').style.flex = `0 1 ${panel.size}%`;
		requestAnimationFrame(fitAll);
	};
	const up = () => {
		sp.classList.remove('dragging');
		window.removeEventListener('mousemove', move);
		window.removeEventListener('mouseup', up);
		saveLayout();
	};
	window.addEventListener('mousemove', move);
	window.addEventListener('mouseup', up);
});
window.addEventListener('resize', () => requestAnimationFrame(fitAll));
/** UX11: shows a shadow on each side of the board where columns are scrolled out of sight. */
function syncBoardEdges() {
	const b = $('#board');
	const l = $('#boardEdgeL');
	const r = $('#boardEdgeR');
	const off = b.hidden || !b.clientWidth;
	l.hidden = off || b.scrollLeft <= 1;
	r.hidden = off || b.scrollLeft + b.clientWidth >= b.scrollWidth - 1;
	for (const e of [l, r]) Object.assign(e.style, { top: b.offsetTop + 'px', height: b.clientHeight + 'px' });
	l.style.left = b.offsetLeft + 'px';
	r.style.left = b.offsetLeft + b.clientWidth - 14 + 'px';
}
$('#board').addEventListener('scroll', syncBoardEdges, { passive: true });
new ResizeObserver(syncBoardEdges).observe($('#board'));

// ---------- global shortcuts ----------
document.addEventListener(
	'keydown',
	(e) => {
		if (!$('#askModal').hidden) return; // askDialog has its own key handling
		if (e.key === 'Escape' && modalStack.length) return; // the open modal closes first (openModal)
		const k = isPanelKey(e);
		if (k === 'toggle') {
			e.preventDefault();
			if (popped) return focusTerminals();
			if (POPOUT) return;
			return showPanel(!panel.shown);
		}
		if (k === 'splitRight' || k === 'splitDown') {
			e.preventDefault();
			showPanel(true);
			return splitPane(focusedId, k === 'splitDown' ? 'col' : 'row', true, { kind: 'empty' });
		}
		if (k === 'focus') {
			e.preventDefault();
			return focusNeighbor(e.key);
		}
		if (k === 'max' && focusedId) {
			e.preventDefault();
			return toggleMax(focusedId);
		}
		if (k === 'changes') {
			e.preventDefault();
			return toggleChangesPane();
		}
		if (e.key === 'Escape' && !$('#paneMenu').hidden) return closePaneMenu(true);
		if (e.key === 'Escape' && !$('#colMenu').hidden) return closeColMenu(true);
		if (e.key === 'Escape' && !$('#drawerMenu').hidden) return closeDrawerMenu(true);
		if (e.key === 'Escape' && !$('#filterPop').hidden) return closeFilterPop(true);
		if (e.key === 'Escape' && document.activeElement && document.activeElement.matches('.li-text[aria-expanded="true"]')) return; // the label list closes first
		if (e.key === 'Escape' && document.activeElement && document.activeElement.id === 'setSearch' && document.activeElement.value) return; // the first Esc clears the search
		if (e.key === 'Escape' && !(document.activeElement && document.activeElement.closest('.pane'))) {
			for (const id of ['basePop', 'overlapPop', 'comms', 'inbox', 'help', 'settings', 'agentsMenu', 'moreMenu']) if (!$('#' + id).hidden) return closePanelSide(id);
			if (!$('#drawer').hidden) closeDetails();
		}
	},
	true,
);

// Board shortcuts (PM-B12): only while no field, terminal or dialog has the keys.
document.addEventListener('keydown', (e) => {
	if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !['/', 'n', 'j', 'k', 'r', '?'].includes(e.key)) return;
	const a = document.activeElement;
	if (a && a.closest('input, textarea, select, [contenteditable], .pane, .xterm')) return;
	if ([...document.querySelectorAll('.modal-backdrop')].some((m) => !m.hidden)) return;
	if (e.key === '/') {
		e.preventDefault();
		return $('#filter').focus();
	}
	if (e.key === 'n') {
		e.preventDefault();
		return $('#btnNew').click();
	}
	if (e.key === 'r') {
		e.preventDefault();
		return openInbox();
	}
	if (e.key === '?') {
		e.preventDefault();
		return $('#btnHelp').click();
	}
	if (!$('#drawer').hidden) return;
	const cards = [...document.querySelectorAll('#board .card')].filter((x) => x.offsetParent);
	if (!cards.length) return;
	e.preventDefault();
	const at = cards.indexOf(a && a.closest('.card'));
	cards[at < 0 ? 0 : Math.max(0, Math.min(cards.length - 1, at + (e.key === 'j' ? 1 : -1)))].focus();
});

// =====================================================================================
// Inbox, comms, help
// =====================================================================================
let inboxHtml = '';
let inboxComposing = false;
$('#inboxList').addEventListener('compositionstart', () => (inboxComposing = true));
$('#inboxList').addEventListener('compositionend', () => (inboxComposing = false));
/** UX20: an In Review item's place as repository and branch; the full path is the tooltip. */
function inboxWhere(i) {
	const c = cardByKey(i.key);
	const repo = (c && c.repoName) || base(i.cwd);
	const branch = c && c.branch && c.branch !== 'HEAD' ? c.branch : '';
	return branch ? `${repo} · ${branch}` : repo;
}
function renderInbox() {
	const items = board.inbox || [];
	const badge = $('#inboxCount');
	badge.textContent = items.length;
	badge.classList.toggle('hot', items.length > 0);
	$('#btnInbox').title = t('top.inboxTip', { n: items.length });
	$('#btnInbox').setAttribute('aria-label', `${t('top.inbox')} ${items.length}`);
	document.title = POPOUT ? `${t('pane.termWindow')} · Kanbash` : items.length ? `(${items.length}) Kanbash` : 'Kanbash';
	const ids = new Set(items.map((i) => i.id));
	if (!POPOUT && seenInbox && notifyOn && 'Notification' in window && Notification.permission === 'granted') {
		for (const i of items)
			if (!seenInbox.has(i.id)) {
				// Title and kind only, never the session's text: screens and notification centres get shared (plan 6a).
				const n = new Notification(t('inbox.notif', { name: i.name }), { body: needsLabel(i.kind), tag: i.id, icon: '/icons/icon-192.png' });
				n.onclick = () => {
					window.focus();
					openCardPane(i.key);
				};
			}
	}
	seenInbox = ids;
	// Dock / taskbar badge of the installed app (6a): the In Review count. Browsers without it skip silently.
	if (!POPOUT && navigator.setAppBadge) (items.length ? navigator.setAppBadge(items.length) : navigator.clearAppBadge()).catch(() => {});
	// UX5: one action set per type. Question: answer here or in the terminal; permission: the board's buttons, or the
	// terminal when only the terminal can answer; result: view the changes, mark reviewed.
	const acts = (i) =>
		i.run
			? `<div class="muted small">${esc(t('auto.inboxTip'))}</div><div class="row">${autoActs(i.key, { id: i.run, state: 'waiting' })}</div>`
			: i.kind === 'approval'
			? `<div class="row"><button class="btn primary small" data-open="${esc(i.key)}">${esc(t('inbox.approveTerm'))}</button><button class="btn small" data-dismiss="${esc(i.id)}">${esc(t('inbox.close'))}</button></div>`
			: i.msg && i.kind === 'ask'
			? `<textarea class="answer" rows="2" data-answer-text="${esc(i.msg)}" placeholder="${esc(t('inbox.answerPh'))}"></textarea>
			<div class="row"><button class="btn primary small" data-answer="${esc(i.msg)}">${esc(t('inbox.answer'))}</button><button class="btn small" data-open="${esc(i.key)}">${esc(t('inbox.reply'))}</button><button class="btn small" data-dismiss="${esc(i.id)}" data-ask="1">${esc(t('inbox.closeQ'))}</button></div>`
			: i.msg
				? `<div class="muted small">${esc(t('inbox.contactTip'))}</div>
			<div class="row"><button class="btn primary small" data-allow="${esc(i.msg)}">${esc(t('inbox.allow'))}</button><button class="btn small" data-block="${esc(i.msg)}">${esc(t('inbox.block'))}</button></div>`
				: i.kind === 'result'
					? `<div class="row">${view.changes ? `<button class="btn small" data-changes-of="${esc(i.key)}">${esc(t('inbox.viewChanges'))}</button>` : ''}<button class="btn primary small" data-dismiss="${esc(i.id)}">${esc(t('inbox.done'))}</button></div>`
					: `<div class="row"><button class="btn primary small" data-open="${esc(i.key)}">${esc(t('inbox.reply'))}</button><button class="btn small" data-dismiss="${esc(i.id)}" data-ask="0">${esc(t('inbox.closeQ'))}</button></div>`;
	const html =
		items
			.map(
				(i) => `<div class="inbox-item" data-item="${esc(i.id)}" tabindex="-1">
			<div class="row"><span class="chip needs">${esc(needsLabel(i.kind))}</span><b>${esc(i.name)}</b><span class="spacer"></span><span class="muted small">${esc(ago(i.at))}</span></div>
			<div class="muted small mono inbox-where" title="${esc(short(i.cwd))}">${esc(inboxWhere(i))}</div>
			<div class="text${i.run ? ' mono' : ''}">${esc(needText(i))}</div>
			${acts(i)}
		</div>`,
			)
			.join('') || `<div class="empty">${esc(t('inbox.empty'))}</div>`;
	const list = $('#inboxList');
	// A rebuild under the user's typing moves the caret and breaks Korean IME composition (CR-41): wait until they leave the box.
	const typing = inboxComposing || (document.activeElement && list.contains(document.activeElement) && document.activeElement.matches('textarea'));
	if (html !== inboxHtml && !typing) {
		// Keep a half-typed answer across the rebuild (Phase 4 ask_user).
		const typed = new Map([...list.querySelectorAll('textarea[data-answer-text]')].map((x) => [x.dataset.answerText, x.value]));
		list.innerHTML = inboxHtml = html;
		for (const x of list.querySelectorAll('textarea[data-answer-text]')) x.value = typed.get(x.dataset.answerText) || '';
	}
	$('#btnNotify').textContent = t(notifyOn ? 'inbox.notifyOff' : 'inbox.notifyOn');
}
$('#inboxList').addEventListener('click', async (e) => {
	if (e.target.dataset.changesOf) {
		// UX7: the result's diff, in the drawer's Changes tab.
		$('#inbox').hidden = true;
		openDetails(e.target.dataset.changesOf, 'changes');
	} else if (e.target.dataset.open) {
		$('#inbox').hidden = true;
		openCardPane(e.target.dataset.open);
	} else if (e.target.dataset.dismiss) {
		// UX1: closing a question without an answer is a deliberate act, so it asks first.
		const ask = e.target.dataset.ask;
		if (ask && !(await askDialog({ title: t('inbox.closeQTitle'), body: t(ask === '1' ? 'inbox.closeAskBody' : 'inbox.closeSessionBody'), confirm: t('inbox.closeQ'), danger: true }))) return;
		try {
			await api(`/api/inbox/${encodeURIComponent(e.target.dataset.dismiss)}/dismiss`, { method: 'POST' });
			if (ask) toast(t(ask === '1' ? 'inbox.closedAsk' : 'inbox.closedSession'));
		} catch (err) {
			toast(err.message);
		}
		refresh();
	} else if (e.target.dataset.allow || e.target.dataset.block || e.target.dataset.answer) {
		// Phase 4: the user's side of agent messages. An answer goes to the asking session only.
		const d = e.target.dataset;
		const id = d.allow || d.block || d.answer;
		const box = d.answer && $('#inboxList').querySelector(`textarea[data-answer-text="${CSS.escape(id)}"]`);
		if (box && !box.value.trim()) return box.focus();
		e.target.disabled = true;
		try {
			await api(`/api/messages/${encodeURIComponent(id)}/${d.allow ? 'allow' : d.block ? 'block' : 'answer'}`, { method: 'POST', body: box ? { text: box.value } : {} });
			if (box) toast(t('inbox.answered'));
		} catch (err) {
			toast(err.message);
		}
		refresh();
	}
});
// UX17: the element that opened a side panel gets the focus back when the panel closes.
const panelOpener = new Map();
const PANEL_BUTTON = { inbox: 'btnInbox', comms: 'btnComms', help: 'btnHelp', settings: 'btnSettings', agentsMenu: 'btnAgents', moreMenu: 'btnMore' };
function togglePanelSide(id) {
	for (const x of ['inbox', 'comms', 'help', 'settings']) if (x !== id) $('#' + x).hidden = true;
	const open = $('#' + id).hidden;
	if (open) panelOpener.set(id, document.activeElement);
	$('#' + id).hidden = !open;
}
/** Closes a side panel or menu and returns the focus to its opener (or its top bar button) when the focus was inside. */
function closePanelSide(id) {
	const el = $('#' + id);
	const inside = el.contains(document.activeElement) || document.activeElement === document.body;
	el.hidden = true;
	if (PANEL_BUTTON[id]) $('#' + PANEL_BUTTON[id]).setAttribute('aria-expanded', 'false');
	if (!inside) return;
	const back = panelOpener.get(id);
	const btn = PANEL_BUTTON[id] && $('#' + PANEL_BUTTON[id]);
	(back && back.isConnected && back !== document.body && back.offsetParent ? back : btn && btn.offsetParent ? btn : $('#btnMore')).focus();
}
/** UX17: the R key: In Review opens with the focus on its first item. */
function openInbox() {
	showPanelSide('inbox');
	const first = $('#inboxList .inbox-item');
	(first ? first.querySelector('textarea, .btn.primary, .btn') || first : $('#inbox [data-close]')).focus();
}
/** Opens one side panel (never closes it), closing the others. */
function showPanelSide(id) {
	if ($('#' + id).hidden) togglePanelSide(id);
}
$('#btnInbox').addEventListener('click', () => togglePanelSide('inbox'));
$('#btnHelp').addEventListener('click', () => togglePanelSide('help'));

// ---------- settings: groups and search (decision U17) ----------
// One entry per group; a section joins a group with data-group in index.html. Adding a group is one entry here.
const SET_GROUPS = [
	{ id: 'general', key: 'settings.g.general' },
	{ id: 'agents', key: 'settings.g.agents' },
	{ id: 'repos', key: 'settings.g.repos' },
	{ id: 'templates', key: 'settings.g.templates' },
	{ id: 'automations', key: 'settings.g.automations' },
	{ id: 'app', key: 'settings.g.app' },
];
let setGroup = (SET_GROUPS.find((g) => g.id === store.get('cb_set_group', '')) || SET_GROUPS[0]).id;
const setSections = () => [...$('#setMain').querySelectorAll(':scope > section[data-group]')];
// Search text of a section: its title and help text in both languages, so "worktree" finds it in Korean too.
const secText = new Map();
function sectionText(sec) {
	if (secText.has(sec)) return secText.get(sec);
	const g = SET_GROUPS.find((x) => x.id === sec.dataset.group);
	const keys = [g && g.key];
	for (const el of sec.querySelectorAll('h3, h4, p')) keys.push(el.dataset.i18n || el.dataset.i18nHtml);
	const text = keys
		.filter(Boolean)
		.flatMap((k) => [I18N.ko[k], I18N.en[k]])
		.filter(Boolean)
		.join(' ')
		.replace(/<[^>]*>/g, ' ')
		.toLowerCase();
	secText.set(sec, text);
	return text;
}
const setQuery = () => lc($('#setSearch').value.trim());
const groupHasMatch = (gid, q) => setSections().some((s) => s.dataset.group === gid && sectionText(s).includes(q));
function renderSettingsFrame() {
	const q = setQuery();
	$('#setNav').innerHTML = SET_GROUPS.map((g) => `<button type="button" class="set-nav-btn${q && !groupHasMatch(g.id, q) ? ' dim' : ''}" data-g="${g.id}" tabindex="${g.id === setGroup ? 0 : -1}"${g.id === setGroup && !q ? ' aria-current="true"' : ''}>${esc(t(g.key))}</button>`).join('');
	let shown = 0;
	for (const sec of setSections()) {
		let head = sec.querySelector(':scope > .set-gname');
		if (!head) {
			head = document.createElement('div');
			head.className = 'set-gname';
			sec.prepend(head);
		}
		head.textContent = t(SET_GROUPS.find((g) => g.id === sec.dataset.group).key);
		head.hidden = !q;
		sec.hidden = q ? !sectionText(sec).includes(q) : sec.dataset.group !== setGroup;
		if (!sec.hidden) shown++;
	}
	$('#setNone').hidden = !q || shown > 0;
}
function openSettingsGroup(id) {
	setGroup = id;
	store.set('cb_set_group', id);
	$('#setSearch').value = '';
	renderSettingsFrame();
	$('#setMain').scrollTop = 0;
}
$('#setNav').addEventListener('click', (e) => {
	const b = e.target.closest('[data-g]');
	if (b) {
		openSettingsGroup(b.dataset.g);
		$('#setNav').querySelector(`[data-g="${b.dataset.g}"]`).focus();
	}
});
// Roving focus: arrows move between the buttons, Enter or Space opens the focused one (a plain button click).
$('#setNav').addEventListener('keydown', (e) => {
	const keys = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
	const btns = [...$('#setNav').querySelectorAll('[data-g]')];
	const at = btns.indexOf(document.activeElement);
	if (at < 0) return;
	let to = null;
	if (keys[e.key]) to = (at + keys[e.key] + btns.length) % btns.length;
	else if (e.key === 'Home') to = 0;
	else if (e.key === 'End') to = btns.length - 1;
	if (to === null) return;
	e.preventDefault();
	for (const b of btns) b.tabIndex = -1;
	btns[to].tabIndex = 0;
	btns[to].focus();
});
$('#setSearch').addEventListener('input', renderSettingsFrame);
$('#setSearch').addEventListener('keydown', (e) => {
	if (e.key === 'Escape' && $('#setSearch').value) {
		e.preventDefault();
		$('#setSearch').value = '';
		renderSettingsFrame();
	}
});

// ---------- settings: language, repository folders ----------
let settingsData = null;
function renderSettings() {
	const d = settingsData;
	if (!d) return;
	$('#setScope').value = d.sessionsScope || 'all';
	const ta = $('#setRoots');
	if (document.activeElement !== ta) ta.value = d.roots.join('\n');
	ta.placeholder = d.auto.join('\n');
	ta.disabled = d.source === 'env';
	$('#setEnv').hidden = d.source !== 'env';
	$('#setAuto').textContent = d.auto.length ? t('settings.auto', { list: d.auto.join(', ') }) : t('settings.autoNone');
	$('#setEffective').textContent = `${t('settings.effective', { source: t('settings.src.' + d.source), n: d.repoCount })}: ${d.effective.join(', ')}`;
	$('#setData').textContent = d.dataDir;
	if (d.snapshots) $('#setSnap').textContent = t('snap.stats', { size: fmtBytes(d.snapshots.bytes), n: d.snapshots.repos });
	const ed = $('#setEditor');
	if (document.activeElement !== ed) ed.value = d.editor;
	ed.placeholder = d.editorDefault;
	renderViewSettings();
}

// ---------- Settings → Hosting (plan changes-view P8, ADR 0001) ----------
// Off per host until the user turns it on; the board never sees a token (the user writes the keychain item).
let hostsData = null;
async function loadHosts(check) {
	try {
		hostsData = (await api('/api/hosting' + (check ? '?check=1' : ''))).hosts;
		renderHosts();
	} catch (e) {
		$('#setHosts').innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
	}
}
// Where each service makes a token; self-hosted servers use the same paths on their own host.
const TOKEN_PAGE = {
	bitbucket: () => 'https://id.atlassian.com/manage-profile/security/api-tokens',
	github: (host) => (host === 'github.com' ? 'https://github.com/settings/personal-access-tokens' : `https://${host}/settings/tokens`),
	gitlab: (host) => `https://${host}/-/user_settings/personal_access_tokens`,
};
/** Numbered steps to put a token in the keychain: make it (link), store it (command, click copies), check. */
function hostSteps(h) {
	const page = TOKEN_PAGE[h.service](h.host);
	return `<ol class="host-steps small">
		<li>${esc(t('host.step.make.' + h.service))}<br /><a href="${esc(page)}" target="_blank" rel="noopener">${esc(page)}</a></li>
		<li>${esc(t('host.step.store'))}<div>${copyable(h.command)}</div>${esc(t('host.step.type', { format: t('host.format.' + h.service) }))}</li>
		<li>${esc(t('host.step.check'))}</li>
	</ol>`;
}
function hostStatus(h) {
	if (!h.on) return `<div class="muted small">${esc(t('host.off'))}</div>`;
	if (h.service === 'none') return `<div class="muted small">${esc(t('host.pick'))}</div>`;
	const err = h.error && h.error.code !== 'no-auth' ? `<div class="form-error small">${esc(t('host.failed', { msg: h.error.message }))}</div>` : '';
	if (h.error && h.error.code === 'denied') {
		// 401/403 bodies say nothing useful (Bitbucket sends none): the reason per service, then the same steps.
		const why = t(`host.denied${h.error.status === 403 ? '403' : '401'}.${h.service}`);
		return `${err}<div class="small">${esc(why)}</div>${hostSteps(h)}`;
	}
	if (h.via) return `<div class="small">${esc(t('host.signedIn', { via: t('host.via.' + h.via) }))}</div>${err}`;
	const cli = h.cli ? `<div class="muted small">${esc(t('host.cli', { cli: h.cli }))} ${copyable(`${h.cli} auth login --hostname ${h.host}`)}</div>` : '';
	return `<div class="small needs-text">${esc(t('host.signIn'))}</div>${cli}${hostSteps(h)}`;
}
function renderHosts() {
	const el = $('#setHosts');
	if (!hostsData) return;
	if (!hostsData.length) return (el.innerHTML = `<div class="muted small">${esc(t('host.none'))}</div>`);
	el.innerHTML = hostsData
		.map(
			(h) => `<div class="host-row">
			<div class="host-head"><span class="mono">${esc(h.host)}</span><span class="muted small">${esc(t('host.repos', { n: h.repos }))}</span></div>
			<div class="host-ctrl">
				<select class="input" data-hsvc="${esc(h.host)}" aria-label="${esc(t('host.service'))}">${['github', 'gitlab', 'bitbucket', 'none']
					.map((s) => `<option value="${s}" ${s === h.service ? 'selected' : ''}>${esc(t('host.svc.' + s))}${s === h.detected && s !== 'none' ? ' ✓' : ''}</option>`)
					.join('')}</select>
				<label class="toggle"><input type="checkbox" data-hon="${esc(h.host)}" ${h.on ? 'checked' : ''} /> <span>${esc(t('host.on'))}</span></label></div>
			${hostStatus(h)}
		</div>`,
		)
		.join('');
}
async function putHost(body) {
	try {
		hostsData = (await api('/api/hosting', { method: 'PUT', body })).hosts;
		renderHosts();
	} catch (e) {
		toast(e.message);
		loadHosts();
	}
}
$('#setHosts').addEventListener('change', (e) => {
	const svc = e.target.closest('[data-hsvc]');
	if (svc) return putHost({ host: svc.dataset.hsvc, service: svc.value });
	const on = e.target.closest('[data-hon]');
	if (on) putHost({ host: on.dataset.hon, on: on.checked });
});
$('#setHostsCheck').addEventListener('click', () => loadHosts(true));

// ---------- Settings → Agents (plan multi-agent Phase 1b) ----------
// Read-only: versions, models, sign-in, usage and the instruction files each agent reads. Fixes are text to copy.
let agentsData = null;
const fmtTokens = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0));
// Repositories that need a look come first.
const INSTR_ORDER = ['differ', 'claude-only', 'codex-only', 'same', 'linked', 'none'];
const INSTR_CHIP = { linked: 'done', same: 'done', differ: 'needs', 'claude-only': 'needs', 'codex-only': 'needs', none: '' };
// ---------- Settings → Agents → Connect status (plan 3, D1) ----------
let hookData = null;
const hookOpen = new Set(); // agents whose diff is shown
async function loadHooks() {
	try {
		hookData = await api('/api/hooks');
		renderHooks();
	} catch (e) {
		$('#setHooks').innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
	}
}
function diffHtml(d) {
	return `<pre class="hook-diff">${d.map((e) => `<span class="d${e.op === '+' ? 'add' : e.op === '-' ? 'del' : ''}">${esc(e.op === '…' ? '…' : e.op + ' ' + e.line)}</span>`).join('\n')}</pre>`;
}
function renderHooks() {
	$('#setHooks').innerHTML = hookData.agents
		.map((h) => {
			const name = agentLabel(h.agent);
			const state = h.error ? `<span class="chip needs">${esc(t('hook.parse'))}</span>` : `<span class="chip ${h.installed ? 'done' : ''}">${esc(t(h.installed ? 'hook.on' : 'hook.off'))}</span>`;
			const step = h.installed ? h.remove : h.install;
			const acts = h.error ? '' : `<button class="btn small" data-hook-show="${esc(h.agent)}">${esc(t('hook.show'))}</button><button class="btn small ${h.installed ? '' : 'primary'}" data-hook="${esc(h.agent)}" data-action="${h.installed ? 'remove' : 'install'}">${esc(t(h.installed ? 'hook.remove' : 'hook.apply'))}</button>`;
			return `<div class="agent-row"><div class="host-head"><b>${esc(name)}</b>${state}<span class="muted small mono">${esc(short(h.file))}</span></div>
			<div class="muted small">${esc(t('hook.command', { events: (h.events || []).join(', ') }))}</div>${copyable(h.command)}
			${h.agent === 'codex' && !h.error ? `<div class="muted small">${esc(t('hook.codexTrust'))}</div>` : ''}
			${hookOpen.has(h.agent) && step ? diffHtml(step.diff) : ''}
			<div class="row-end">${acts}</div></div>`;
		})
		.join('') + `<div class="muted small">${esc(t('hook.agentsNote'))}</div>`;
}
/** Two-click buttons (D1, W9): the first click arms one; it disarms after ARM_MS or when it loses the focus (CR-48). */
const ARM_MS = 4000;
function arm(b, label, danger) {
	const before = { text: b.textContent, danger: b.classList.contains('danger') };
	b.dataset.armed = '1';
	b.textContent = label;
	if (danger) b.classList.add('danger');
	const disarm = () => {
		clearTimeout(timer);
		b.removeEventListener('blur', disarm);
		// A button that runs now, or a list drawn again, has nothing to restore.
		if (!b.isConnected || b.disabled || !b.dataset.armed) return;
		delete b.dataset.armed;
		b.textContent = before.text;
		b.classList.toggle('danger', before.danger);
	};
	const timer = setTimeout(disarm, ARM_MS);
	b.addEventListener('blur', disarm);
}
$('#setHooks').addEventListener('click', async (e) => {
	const show = e.target.closest('[data-hook-show]');
	if (show) {
		const a = show.dataset.hookShow;
		hookOpen.has(a) ? hookOpen.delete(a) : hookOpen.add(a);
		return renderHooks();
	}
	const b = e.target.closest('[data-hook]');
	if (!b) return;
	// D1: first click shows the change and arms the button; the second writes.
	if (!b.dataset.armed) {
		hookOpen.add(b.dataset.hook);
		renderHooks();
		const again = $(`#setHooks [data-hook="${b.dataset.hook}"]`);
		again.focus(); // the redraw replaced the clicked button
		arm(again, t('hook.confirm'));
		return;
	}
	b.disabled = true;
	try {
		await api('/api/hooks', { method: 'POST', body: { agent: b.dataset.hook, action: b.dataset.action } });
		hookOpen.delete(b.dataset.hook);
		toast(t('hook.done'));
	} catch (err) {
		toast(err.message);
	}
	loadHooks();
});

// ---------- Settings → Agents → Connect messages (plan 4, D1, S4) ----------
let mcpData = null;
async function loadMcp() {
	try {
		mcpData = await api('/api/mcpconfig');
		renderMcp();
	} catch (e) {
		$('#setMcp').innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
	}
}
function renderMcp() {
	$('#setMcp').innerHTML = mcpData.agents
		.map((m) => {
			const on = m.state === 'on';
			const chip = `<span class="chip ${on ? 'done' : m.state === 'other' ? 'needs' : ''}">${esc(t('mcp.' + m.state))}</span>`;
			const acts = m.cli
				? `<button class="btn small ${on ? '' : 'primary'}" data-mcp="${esc(m.agent)}" data-action="${on ? 'remove' : 'install'}">${esc(t(on ? 'hook.remove' : 'hook.apply'))}</button>`
				: `<span class="muted small">${esc(t('mcp.noCli'))}</span>`;
			return `<div class="agent-row"><div class="host-head"><b>${esc(agentLabel(m.agent))}</b>${chip}<span class="muted small mono">${esc(short(m.file))}</span></div>
			<div class="muted small">${esc(t('mcp.tools', { tools: m.tools.join(', ') }))}</div>
			<div class="muted small">${esc(t('mcp.command'))}</div>${copyable(m.shell)}
			<div class="row-end">${acts}</div></div>`;
		})
		.join('') + `<div class="muted small">${esc(t('mcp.agentsNote'))}</div>`;
}
$('#setMcp').addEventListener('click', async (e) => {
	const b = e.target.closest('[data-mcp]');
	if (!b) return;
	// D1: the first click arms the button (the command is shown above); the second runs the agent's CLI.
	if (!b.dataset.armed) return arm(b, t('hook.confirm'));
	b.disabled = true;
	try {
		await api('/api/mcpconfig', { method: 'POST', body: { agent: b.dataset.mcp, action: b.dataset.action } });
		toast(t('mcp.done'));
	} catch (err) {
		toast(err.message);
	}
	loadMcp();
});

// ---------- Settings → Worktrees (plan 2a) ----------
const WT_CHIP = { merged: 'done', pushed: '', unpushed: 'needs', dirty: 'needs', locked: '', missing: '' };
let wtData = null;
async function loadWorktrees() {
	try {
		wtData = await api('/api/worktrees');
		renderWorktrees();
	} catch (e) {
		$('#setWorktrees').innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
	}
}
function renderWorktrees(note = {}) {
	$('#setWtCount').textContent = wtData.removable ? t('wt.removable', { n: wtData.removable }) : '';
	if (!wtData.repos.length) return ($('#setWorktrees').innerHTML = `<div class="muted">${esc(t('wt.none'))}</div>`);
	$('#setWorktrees').innerHTML = wtData.repos
		.map(
			(r) => `<div class="agent-row"><div class="host-head"><b>${esc(tail2(short(r.repo)))}</b><span class="muted small mono">${esc(t('wt.base', { base: r.base || '—' }))}</span></div>
		${r.worktrees
			.map((w) => {
				const n = note[w.path] || {};
				let act = '';
				if (w.kind === 'claude') act = `<span class="muted small">${esc(t('wt.viaClaude'))}</span>`;
				else if (n.ignored) act = `<button class="btn small" data-wt="${esc(w.path)}" data-repo="${esc(r.repo)}" data-ignored-ok="1" data-confirm="${w.confirm ? 1 : ''}">${esc(t('wt.removeAnyway'))}</button>`;
				else if (w.safe || w.confirm) act = `<button class="btn small" data-wt="${esc(w.path)}" data-repo="${esc(r.repo)}" data-confirm="${w.confirm ? 1 : ''}">${esc(t('wt.remove'))}</button>`;
				return `<div class="wt-row"><span class="chip ${WT_CHIP[w.state] || ''}">${esc(t('wt.state.' + w.state))}</span><span class="chip">${esc(t('wt.kind.' + w.kind))}</span>
				<span class="mono small wt-path" title="${esc(w.path)}">${esc(short(w.path))}</span>${w.branch ? `<span class="mono small muted">${esc(w.branch)}</span>` : ''}<span class="spacer"></span>${act}
				${w.reason ? `<div class="muted small wt-reason">${esc(w.reason)}</div>` : ''}${n.ignored ? `<div class="form-error wt-reason">${esc(t('wt.ignored', { list: n.ignored.map((x) => x.path).join(', ') }))}</div>` : ''}</div>`;
			})
			.join('')}</div>`,
		)
		.join('');
}
$('#setWorktrees').addEventListener('click', async (e) => {
	// Two clicks: the first arms the button, the second removes (W9: never by itself, never by one stray click).
	const b = e.target.closest('[data-wt]');
	if (!b) return;
	if (!b.dataset.armed) return arm(b, t(b.dataset.ignoredOk ? 'wt.removeAnyway' : b.dataset.confirm ? 'wt.confirmPushed' : 'wt.confirm'), true);
	b.disabled = true;
	try {
		await api('/api/worktrees/remove', { method: 'POST', body: { repo: b.dataset.repo, path: b.dataset.wt, confirm: !!b.dataset.confirm, ignoredOk: !!b.dataset.ignoredOk } });
		toast(t('wt.removed'));
		loadWorktrees();
	} catch (err) {
		// W7: git would delete ignored files with the worktree: show them and offer the explicit button.
		if (err.data && err.data.code === 'ignored') return renderWorktrees({ [b.dataset.wt]: { ignored: err.data.ignored } });
		toast(err.message);
		loadWorktrees();
	}
});
$('#setWtFresh').addEventListener('click', loadWorktrees);

// ---------- Settings → Automations, and the repository commands (ADR 0004) ----------
let autoData = null;
async function loadAutomations() {
	try {
		autoData = await api('/api/automations');
		renderAutomations();
		renderScripts();
	} catch (e) {
		$('#setRuns').innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
	}
}
function renderAutomations() {
	const d = autoData;
	if (!d) return;
	$('#setAutoOn').checked = d.enabled;
	$('#setAllowed').innerHTML = d.allowed.length
		? d.allowed.map((h) => `<div class="wt-row"><span class="${d.texts[h] ? 'mono small' : 'muted small'} auto-cmd">${esc(d.texts[h] || t('auto.gone', { sha: h.slice(0, 12) }))}</span><span class="spacer"></span><button type="button" class="btn small" data-forget="${esc(h)}">${esc(t('auto.forget'))}</button></div>`).join('')
		: `<div class="muted small">${esc(t('auto.noneAllowed'))}</div>`;
	$('#setRuns').innerHTML = d.runs.length
		? `<table class="list auto-runs"><tr><th>${esc(t('auto.thTask'))}</th><th>${esc(t('auto.thTrigger'))}</th><th>${esc(t('drawer.status'))}</th><th>${esc(t('auto.thTime'))}</th><th></th></tr>${d.runs
				.map((r) => `<tr><td title="${esc(r.cmd)}">${esc(r.name)}</td><td>${esc(autoTrig(r))}</td><td>${autoStateChip(r)}</td><td>${esc(ago(r.at))}</td><td><div class="auto-acts">${r.startedAt ? `<button type="button" class="btn small" data-key="${esc(r.cardKey)}" data-run="${esc(r.id)}" data-runlog="1">${esc(t('auto.viewLog'))}</button>` : ''}</div></td></tr>`)
				.join('')}</table>`
		: `<div class="muted small">${esc(t('auto.noRuns'))}</div>`;
}
function renderScripts() {
	const d = autoData;
	if (!d) return;
	const roots = [...new Set([...d.known, ...Object.keys(d.repos)])];
	if (!roots.length) return ($('#setScripts').innerHTML = `<div class="muted small">${esc(t('auto.noRepos'))}</div>`);
	const got = (root) => d.repos[root] || { start: '', cleanup: '' };
	$('#setScripts').innerHTML = roots
		.map(
			(root, i) => `<div class="agent-row" data-sroot="${esc(root)}"><div class="host-head script-head"><b>${esc(base(root))}</b><span class="muted small mono" title="${esc(root)}">${esc(short(root))}</span></div>
			<label><span>${esc(t('auto.start'))}</span><textarea class="mono" rows="2" spellcheck="false" maxlength="2000" data-skind="start" placeholder="${esc(t('auto.startPh'))}" id="sstart${i}">${esc(got(root).start)}</textarea></label>
			<label><span>${esc(t('auto.cleanup'))}</span><textarea class="mono" rows="2" spellcheck="false" maxlength="2000" data-skind="cleanup" placeholder="${esc(t('auto.cleanupPh'))}">${esc(got(root).cleanup)}</textarea></label>
			<div class="row-between"><span class="form-error small" data-serr></span><button type="button" class="btn primary small" data-ssave="1">${esc(t('settings.save'))}</button></div></div>`,
		)
		.join('');
}
$('#setScripts').addEventListener('click', async (e) => {
	const b = e.target.closest('[data-ssave]');
	if (!b) return;
	const row = b.closest('[data-sroot]');
	const v = (k) => row.querySelector(`[data-skind="${k}"]`).value;
	b.disabled = true;
	try {
		autoData = await api('/api/automations', { method: 'PUT', body: { repo: row.dataset.sroot, start: v('start'), cleanup: v('cleanup') } });
		row.querySelector('[data-serr]').textContent = '';
		toast(t('auto.scriptsSaved'));
		renderAutomations();
	} catch (err) {
		row.querySelector('[data-serr]').textContent = err.message;
	}
	b.disabled = false;
});
$('#setAutoOn').addEventListener('change', async (e) => {
	try {
		autoData = await api('/api/automations', { method: 'PUT', body: { enabled: e.target.checked } });
		renderAutomations();
		refresh();
	} catch (err) {
		toast(err.message);
		e.target.checked = !e.target.checked;
	}
});
$('#setAllowed').addEventListener('click', async (e) => {
	const b = e.target.closest('[data-forget]');
	if (!b) return;
	try {
		autoData = await api('/api/automations', { method: 'PUT', body: { forget: b.dataset.forget } });
		renderAutomations();
	} catch (err) {
		toast(err.message);
	}
});

async function loadAgents(fresh) {
	try {
		agentsData = await api('/api/agents' + (fresh ? '?fresh=1' : ''));
		renderAgents();
		// Usage is counted in the background on the first open: ask again once it is ready.
		if (agentsData.agents.some((a) => a.usage && !a.usage.ready)) setTimeout(() => !$('#settings').hidden && loadAgents(), 2500);
	} catch (e) {
		$('#setAgents').innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
	}
}
function agentRow(a) {
	const kv = [];
	const where = [];
	if (a.cli) where.push(`${esc(t('inv.cli'))} <span class="mono">${esc(short(a.cli.path))}</span> ${esc(a.cli.version || '?')}`);
	// "? ?" rows are sessions whose file names no origin: nothing to show.
	for (const o of a.apps.filter((x) => !(x.origin === 'other' && x.originator === '?'))) where.push(`<span title="${esc([o.originator, o.source].filter(Boolean).join(' / '))}">${esc(originLabel(o.origin, o.originator))}</span> ×${o.count}`); // UX12: raw ids only in the tooltip
	kv.push([t('inv.where'), where.join('<br />') || esc(t('inv.noCli'))]);
	const old = a.cli && a.cli.version ? a.seen.filter((s) => s.version !== a.cli.version) : [];
	if (old.length) kv.push([t('inv.lag'), esc(t('inv.lagText', { n: old.reduce((n, s) => n + s.count, 0), versions: old.map((s) => s.version).join(', ') }))]);
	kv.push([t('inv.model'), esc([a.model.default || t('inv.modelDefault'), a.model.effort && `effort ${a.model.effort}`].filter(Boolean).join(' · '))]);
	// Files only: an expired login still looks present (found 2026-12-08), so say how to sign in again.
	const relogin = a.id === 'codex' ? 'codex logout && codex login' : OBSERVED_UI[a.id] ? OBSERVED_UI[a.id].relogin : 'claude auth login';
	kv.push([t('inv.auth'), `${esc(a.auth.signedIn ? t('inv.signedIn', { mode: a.auth.mode || '?' }) : a.auth.signedIn === null ? t('inv.signInUnknown') : t('inv.signedOut'))}<div class="muted small">${esc(t('inv.signInNote'))}</div>${copyable(relogin)}`]);
	const u = a.usage || { ready: false };
	let use = !a.usage ? t('inv.noUsage') : u.ready ? t('inv.usageText', { dIn: fmtTokens(u.day.in), dOut: fmtTokens(u.day.out), wIn: fmtTokens(u.week.in), wOut: fmtTokens(u.week.out) }) : t('inv.counting');
	if (a.limits) {
		const w = (x) => x && x.usedPercent !== null && t('inv.limit', { pct: x.usedPercent, h: Math.round((x.windowMinutes || 0) / 60) });
		use += ` · ${[w(a.limits.primary), w(a.limits.secondary)].filter(Boolean).join(', ')} ${t('inv.asOf', { at: new Date(a.limits.at).toLocaleString(LANG) })}`;
	}
	kv.push([t('inv.usage'), esc(use)]);
	if (a.upgrade) kv.push([t('inv.upgrade'), copyable(a.upgrade)]);
	return `<div class="agent-row"><div class="host-head"><b>${esc(a.label)}</b><span class="muted small mono">${esc(short(a.configDir))}</span></div>
		<div class="kv small">${kv.map(([k, v]) => `<div class="muted">${esc(k)}</div><div>${v}</div>`).join('')}</div></div>`;
}
function renderAgents() {
	const d = agentsData;
	if (!d) return;
	renderAgentsMenu();
	const user = [];
	if (d.user.claude) user.push(`Claude: <span class="mono">${esc(short(d.user.claude.file))}</span> (${fmtBytes(d.user.claude.bytes)})`);
	if (d.user.codex) user.push(`Codex: <span class="mono">${esc(short(d.user.codex.file))}</span> (${fmtBytes(d.user.codex.bytes)})`);
	const codexOn = d.agents.some((a) => a.id === 'codex');
	const userWarn = codexOn && d.user.claude && !d.user.codex ? `<div class="small needs-text">${esc(t('instr.userNoCodex'))}</div>` : '';
	$('#setAgents').innerHTML = `${d.agents.map(agentRow).join('')}
		<div class="agent-row"><div class="host-head"><b>${esc(t('instr.title'))}</b></div>
			<div class="small">${esc(t('instr.user'))}: ${user.join(' · ') || esc(t('instr.none'))}</div>${userWarn}
			<div class="instr-list">${[...d.repos]
				.sort((a, b) => INSTR_ORDER.indexOf(a.state) - INSTR_ORDER.indexOf(b.state) || a.name.localeCompare(b.name))
				.map(
					(r) =>
						`<div class="instr-repo"><button type="button" class="link-btn" data-instr="${esc(r.top)}" title="${esc(r.top)}">${esc(r.name)}</button><span class="chip ${INSTR_CHIP[r.state] || ''}">${esc(t('instr.state.' + r.state))}</span>${
							r.nearLimit ? `<span class="chip failed">${esc(t('instr.nearLimit'))}</span>` : ''
						}<div class="instr-detail" hidden></div></div>`,
				)
				.join('')}</div></div>`;
}
function instrDetailHtml(x) {
	const side = (label, files) => `<div class="muted">${esc(label)}</div><div class="mono">${files.length ? files.map(esc).join('<br />') : '—'}</div>`;
	const rows = [side('Claude', [...x.claude.files, ...x.claude.imports.map((f) => '@' + short(f))]), side('Codex', x.codex.file ? [x.codex.file + (x.codex.viaFallback ? ' (fallback)' : '')] : [])];
	const out = [`<div class="kv small">${rows.join('')}</div>`];
	if (x.state === 'differ') out.push(`<div class="small">${esc(t('instr.diffCount', { a: x.onlyClaude, b: x.onlyCodex }))}</div>`);
	out.push(`<div class="small muted">${esc(t('instr.size', { used: fmtBytes(x.codex.bytes), max: fmtBytes(x.codex.maxBytes) }))}</div>`);
	if (x.fixes.length)
		out.push(`<div class="small">${esc(t('instr.fixIntro'))}</div><ol class="host-steps small">${x.fixes.map((f) => `<li>${esc(t('instr.fix.' + f.id))}${copyable(f.text)}</li>`).join('')}</ol>`);
	const only = (label, list) => (list.length ? `<div class="small muted">${esc(label)}: ${list.map(esc).join(', ')}</div>` : '');
	out.push(only(t('instr.skillsClaude'), x.skills.claudeOnly), only(t('instr.skillsCodex'), x.skills.codexOnly), only(t('instr.mcpClaude'), x.mcp.claudeOnly), only(t('instr.mcpCodex'), x.mcp.codexOnly));
	return out.join('');
}
$('#setAgents').addEventListener('click', async (e) => {
	const b = e.target.closest('[data-instr]');
	if (!b) return;
	const box = b.parentElement.querySelector('.instr-detail');
	if (!box.hidden) return (box.hidden = true);
	box.hidden = false;
	box.innerHTML = `<div class="muted small">…</div>`;
	try {
		box.innerHTML = instrDetailHtml(await api('/api/instructions?repo=' + encodeURIComponent(b.dataset.instr)));
	} catch (err) {
		box.innerHTML = `<div class="form-error small">${esc(err.message)}</div>`;
	}
});
$('#setAgentsFresh').addEventListener('click', () => loadAgents(true));
async function loadSettings() {
	try {
		settingsData = await api('/api/settings');
		renderSettings();
	} catch (e) {
		$('#setError').textContent = e.message;
	}
}
$('#btnSettings').addEventListener('click', () => {
	togglePanelSide('settings');
	$('#tplBack').hidden = true;
	if (!$('#settings').hidden) loadSettingsPanel();
});
/** Fills every Settings section; each loader draws its own section when its data arrives. */
function loadSettingsPanel() {
	$('#setError').textContent = '';
	renderSettingsFrame();
	loadTemplates();
	renderAppSettings();
	loadWorktrees();
	loadAutomations();
	loadHooks();
	loadMcp();
	loadSettings();
	loadHosts();
	loadAgents();
}
// T1: New task ↔ Settings → Templates. The form keeps what was typed; "Back to New task" reopens it.
$('#tplManage').addEventListener('click', () => {
	closeModal($('#newModal'));
	openSettingsGroup('templates');
	showPanelSide('settings');
	loadSettingsPanel();
	$('#tplBack').hidden = false;
	$('#tplBack').focus();
});
$('#tplBack').addEventListener('click', () => {
	$('#tplBack').hidden = true;
	$('#settings').hidden = true;
	$('#btnNew').click();
});
$('#settings').addEventListener('click', (e) => {
	const b = e.target.closest('[data-preset]');
	if (b) applyPreset(b.dataset.preset);
	if (e.target.closest('#setCustomSave')) saveCustom();
});
$('#setViewChanges').addEventListener('change', (e) => setView({ changes: e.target.checked }));
$('#setViewNumbers').addEventListener('change', (e) => setView({ numbers: e.target.checked }));
const fmtBytes = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
$('#setSnapClear').addEventListener('click', async () => {
	if (!(await askDialog({ title: t('settings.title'), body: t('snap.confirm'), confirm: t('dlg.continue'), danger: true }))) return;
	try {
		settingsData = await api('/api/snapshots/clear', { method: 'POST' });
		renderSettings();
		toast(t('snap.cleared'));
	} catch (e) {
		toast(e.message);
	}
});
$('#setScope').addEventListener('change', async (e) => {
	try {
		settingsData = await api('/api/settings', { method: 'PUT', body: { sessionsScope: e.target.value } });
		renderSettings();
		toast(t('settings.saved'));
	} catch (err) {
		toast(err.message);
	}
});
$('#setEditorSave').addEventListener('click', async () => {
	$('#setEditorError').textContent = '';
	try {
		settingsData = await api('/api/settings', { method: 'PUT', body: { editor: $('#setEditor').value } });
		renderSettings();
		toast(t('settings.saved'));
	} catch (e) {
		$('#setEditorError').textContent = e.message;
	}
});
$('#setSave').addEventListener('click', async () => {
	$('#setError').textContent = '';
	try {
		settingsData = await api('/api/settings', { method: 'PUT', body: { roots: $('#setRoots').value.split('\n') } });
		$('#setRoots').blur();
		renderSettings();
		toast(t('settings.saved'));
	} catch (e) {
		$('#setError').textContent = e.message;
	}
});
document.addEventListener('click', (e) => {
	const b = e.target.closest('[data-lang]');
	if (b) setLang(b.dataset.lang);
	const th = e.target.closest('[data-theme-choice]');
	if (th) setTheme(th.dataset.themeChoice);
});
// UX25: CSS tokens switch by themselves; open terminals take their colours from the tokens again.
window.addEventListener('themechange', () => {
	for (const p of panes.values()) if (p.term) p.term.options.theme = termTheme();
});
// Re-render everything built in JS; static markup is handled by applyI18n in i18n.js.
window.addEventListener('langchange', () => {
	for (const p of panes.values()) if (p.redrawOverlay) p.redrawOverlay();
	for (const p of panes.values()) if (p.kind === 'changes') drawChangesPane(p);
	renderHelp();
	renderSettings();
	renderSettingsFrame();
	// Settings sections drawn from data already loaded (CR-50); each renderer needs its data.
	renderAppSettings();
	if (hostsData) renderHosts();
	if (agentsData) renderAgents();
	if (hookData) renderHooks();
	if (mcpData) renderMcp();
	if (wtData) renderWorktrees();
	if (autoData) renderAutomations(), renderScripts();
	renderTemplates();
	renderTplChips();
	renderAgentsMenu();
	renderViewSettings();
	renderErrorBar();
	renderUpdated();
	applyPanel();
	renderPaneCount();
	renderFindRepoNote();
	syncMode();
	if (board) {
		renderBoard();
		renderInbox();
		updatePaneHeads();
		if (!$('#comms').hidden) renderComms();
		const c = cardByKey(detailKey);
		if (c) {
			renderDrawerHead(c);
			// Unsaved spec edits survive the re-render.
			if (activeTab === 'spec' && $('#specForm')) renderSpec(c, formSpec(), true);
			else showTab(activeTab);
		}
	}
	if (!$('#converseModal').hidden) {
		const [from, to] = [$('#cvFrom').value, $('#cvTo').value];
		fillConverseOptions(converseCandidates());
		$('#cvFrom').value = from;
		$('#cvTo').value = to;
		syncConverse();
	}
});
/** Turns notifications on or off; on asks the browser first. One switch in the inbox, one in Settings → App. */
async function setNotify(on) {
	if (on && 'Notification' in window && Notification.permission !== 'granted') await Notification.requestPermission();
	notifyOn = on && 'Notification' in window && Notification.permission === 'granted';
	store.set('cb_notify', notifyOn);
	if (on && !notifyOn) toast(t('app.notifyDenied'));
	renderInbox();
	renderAppSettings();
}
$('#btnNotify').addEventListener('click', () => setNotify(!notifyOn));
$('#setNotify').addEventListener('change', (e) => setNotify(e.target.checked));
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function renderAppSettings() {
	$('#setAppState').textContent = t(isInstalled() ? 'app.installed' : 'app.inBrowser');
	$('#setNotify').checked = notifyOn;
}

// Messages between sessions, grouped into one thread per pair of sessions.
function renderComms() {
	const cards = board.cards.filter((c) => c.kind !== 'board' && (c.subagents.total || c.messages.subagent || c.messages.session));
	const threads = new Map();
	for (const e of board.edges || []) {
		const k = [e.from, e.to].sort().join('|');
		if (!threads.has(k)) threads.set(k, { a: e.from, aName: e.fromName, b: e.to, bName: e.toName, msgs: [] });
		threads.get(k).msgs.push(e);
	}
	const list = [...threads.values()]
		.map((th) => ({ ...th, msgs: th.msgs.sort((x, y) => String(x.at).localeCompare(String(y.at))) }))
		.sort((x, y) => String(y.msgs.at(-1).at).localeCompare(String(x.msgs.at(-1).at)));
	const link = (key, name) => (cardByKey(key) ? `<a href="#" data-goto="${esc(key)}" data-tab="agents">${esc(name)}</a>` : esc(name));
	// Phase 4: messages through the board's tools, one thread per pair; questions to the user pair with "You".
	const kb = new Map();
	for (const m of board.agentMessages || []) {
		const a = m.kind === 'answer' ? m.to : m.from;
		const b = m.kind === 'message' ? m.to : 'user';
		const k = [a, b].sort().join('|');
		if (!kb.has(k)) kb.set(k, { a, b, aName: m.kind === 'answer' ? m.toName : m.fromName, bName: m.kind === 'message' ? m.toName : t('comms.you'), msgs: [] });
		kb.get(k).msgs.push(m);
	}
	const kbList = [...kb.values()].sort((x, y) => String(y.msgs.at(-1).at).localeCompare(String(x.msgs.at(-1).at)));
	const MSG_CHIP = { held: 'needs', open: 'needs', blocked: '', closed: '', delivered: 'working', read: 'done', answered: 'done' };
	const kbHtml = kbList
		.map(
			(th) => `<div class="convo"><div class="convo-head">${link(th.a, th.aName)} <span class="muted">⇄</span> ${th.b === 'user' ? esc(th.bName) : link(th.b, th.bName)}<span class="spacer"></span><span class="muted small">${esc(ago(th.msgs.at(-1).at))}</span></div>
			${th.msgs
				.map((m) => {
					const who = m.from === 'user' ? t('comms.you') : m.fromName;
					return `<div class="convo-msg state" title="${esc(m.text)}"><span class="who">${m.from === th.a ? '→' : '←'}</span><span><b>${esc(who)}</b>: ${esc(m.text)}</span><span class="chip ${MSG_CHIP[m.state] || ''}">${esc(t('msg.' + m.state))}</span><span class="muted small">${esc(ago(m.at))}</span></div>`;
				})
				.join('')}</div>`,
		)
		.join('');
	$('#commsBody').innerHTML = `
		<div class="sec"><h3>${esc(t('comms.kanbash', { n: kbList.length }))}</h3>${kbHtml || `<div class="muted">${esc(t('comms.noKanbash'))}</div>`}</div>
		<div class="sec"><h3>${esc(t('comms.threads', { n: list.length }))}</h3>${
			list.length
				? list
						.map((th) => {
							const last = th.msgs.at(-1);
							const waiting = th.msgs.every((m) => m.from === th.msgs[0].from);
							return `<div class="convo"><div class="convo-head">${link(th.a, th.aName)} <span class="muted">⇄</span> ${link(th.b, th.bName)}
								<span class="spacer"></span>${waiting ? `<span class="chip working">${esc(t('comms.waiting'))}</span>` : `<span class="chip done">${esc(t('comms.replied'))}</span>`}<span class="muted small">${esc(ago(last.at))}</span></div>
								${th.msgs.map((m) => `<div class="convo-msg" title="${esc(m.text)}"><span class="who">${m.from === th.a ? '→' : '←'}</span><span><b>${esc(m.fromName)}</b>: ${esc(m.text)}</span><span class="muted small">${esc(ago(m.at))}</span></div>`).join('')}</div>`;
						})
						.join('')
				: `<div class="muted">${esc(t('comms.noThreads'))}</div>`
		}</div>
		<div class="sec"><h3>${esc(t('comms.inside'))}</h3>${
			cards.length
				? `<table class="list"><tr><th>${esc(t('comms.thSession'))}</th><th>${esc(t('drawer.status'))}</th><th>${esc(t('agents.title'))}</th><th>${esc(t('comms.thInner'))}</th><th>${esc(t('comms.thCross'))}</th></tr>${cards
						.sort((a, b) => b.subagents.running - a.subagents.running || b.subagents.failed - a.subagents.failed || String(b.updatedAt).localeCompare(String(a.updatedAt)))
						.map(
							(c) =>
								`<tr><td><a href="#" data-goto="${esc(c.key)}" data-tab="agents">${esc(c.title || c.name)}</a></td><td>${stateChip(c)}</td>
								<td><span class="sub-sum">${c.subagents.running ? `<span class="run">${esc(t('card.subRun', { n: c.subagents.running }))}</span>` : ''}${c.subagents.failed ? `<span class="fail">${esc(t('card.subFail', { n: c.subagents.failed }))}</span>` : ''}<span>${esc(t('comms.total', { n: c.subagents.total }))}</span></span></td><td>${c.messages.subagent}</td><td>${c.messages.session}</td></tr>`,
						)
						.join('')}</table>`
				: `<div class="muted">${esc(t('col.empty'))}</div>`
		}</div>`;
}
// The same message is seen twice when both ends are on the board (sender's SendMessage + receiver's inbox).
$('#btnComms').addEventListener('click', () => {
	togglePanelSide('comms');
	if (!$('#comms').hidden) renderComms();
});
$('#commsBody').addEventListener('click', (e) => {
	const a = e.target.closest('[data-goto]');
	if (!a) return;
	e.preventDefault();
	if (!cardByKey(a.dataset.goto)) return;
	$('#comms').hidden = true;
	openDetails(a.dataset.goto, a.dataset.tab || 'overview');
});

// =====================================================================================
// Session ↔ session: the board asks the sender to use ListAgents + SendMessage
// =====================================================================================
/** Only a live Claude session can run ListAgents and SendMessage; a backlog card has no session yet. */
function canConverse(c) {
	return !!c && c.kind !== 'board' && (!c.agent || c.agent === 'claude') && !!c.live;
}
function converseCandidates() {
	return board.cards
		.filter((c) => c.kind !== 'board' && c.live && !c.archived)
		.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
function senderRoute(c) {
	if (!c) return null;
	const pane = [...panes.values()].find((p) => p.key === c.key && p.ws && p.ws.readyState === 1);
	if (pane) return { kind: 'pane', pane };
	if (c.jobId) return { kind: 'board' };
	return { kind: 'copy' };
}
function fillConverseOptions(list) {
	const opt = (c) => `<option value="${esc(c.key)}">${esc(c.title || c.name)} · ${esc(base(c.cwd))}${c.kind === 'interactive' ? esc(t('converse.otherWindow')) : ''}</option>`;
	$('#cvFrom').innerHTML = list.filter(canConverse).map(opt).join('');
	$('#cvTo').innerHTML = list.map(opt).join('');
}
function openConverse(fromKey, toKey, text) {
	const list = converseCandidates();
	// Never fall back to another sender: the user asked for this card, so say why it cannot send.
	if (fromKey && !canConverse(cardByKey(fromKey))) return toast(t('converse.cannotSend'));
	if (list.length < 2 || !list.some(canConverse)) return toast(t('converse.needTwo'));
	fillConverseOptions(list);
	const from = list.find((c) => c.key === fromKey) || list.find(canConverse);
	$('#cvFrom').value = from.key;
	$('#cvTo').value = (list.find((c) => c.key === toKey && c.key !== from.key) || list.find((c) => c.key !== from.key) || list[0]).key;
	$('#converseForm').message.value = text || '';
	$('#cvError').textContent = '';
	openModal($('#converseModal'));
	syncConverse();
	setTimeout(() => $('#converseForm').message.focus(), 0);
}
let previewTimer = null;
async function syncConverse() {
	const from = cardByKey($('#cvFrom').value);
	const to = cardByKey($('#cvTo').value);
	const route = senderRoute(from);
	const note = $('#cvNote');
	const same = from && to && from.key === to.key;
	note.hidden = !(route && route.kind !== 'board') && !same;
	note.textContent = same
		? t('converse.same')
		: route && route.kind === 'pane'
			? t('converse.notePane')
			: route && route.kind === 'copy'
				? t('converse.noteCopy', { pid: from.pid })
				: '';
	$('#cvSubmit').textContent = t(route && route.kind === 'copy' ? 'converse.copy' : 'converse.send');
	$('#cvSubmit').disabled = same;
	clearTimeout(previewTimer);
	previewTimer = setTimeout(async () => {
		const f = $('#converseForm');
		try {
			const r = await api('/api/converse', { method: 'POST', body: { from: f.from.value, to: f.to.value, message: f.message.value || t('converse.placeholderMsg'), reportBack: f.reportBack.checked, dryRun: true } });
			$('#cvPreview').textContent = `${r.lead}\n\n${t('converse.paste')}\n${r.body}`;
		} catch (e) {
			$('#cvPreview').textContent = e.message;
		}
	}, 250);
}
['change', 'input'].forEach((ev) => $('#converseForm').addEventListener(ev, syncConverse));
$('#cvSwap').addEventListener('click', () => {
	const a = $('#cvFrom').value;
	$('#cvFrom').value = $('#cvTo').value;
	$('#cvTo').value = a;
	syncConverse();
});
$('#converseForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const f = e.target;
	const from = cardByKey(f.from.value);
	const body = { from: f.from.value, to: f.to.value, message: f.message.value, reportBack: f.reportBack.checked };
	const route = senderRoute(from);
	const btn = $('#cvSubmit');
	const label = btn.textContent;
	btn.disabled = true;
	btn.textContent = t(route.kind === 'board' ? 'converse.sendingBoard' : 'converse.sending');
	$('#cvError').textContent = '';
	try {
		const msg = await api('/api/converse', { method: 'POST', body: { ...body, dryRun: true } });
		if (route.kind === 'copy') {
			await navigator.clipboard.writeText(`${msg.lead}\n\n${msg.body}`);
			toast(t('converse.copiedToast'));
		} else if (route.kind === 'pane') {
			const ws = route.pane.ws;
			ws.send(JSON.stringify({ type: 'in', data: `${msg.lead}\x1b\r\x1b[200~${msg.body}\x1b[201~` }));
			setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'in', data: '\r' })), 400);
			focusPane(route.pane.id);
			toast(t('converse.sentToast'));
		} else {
			await api('/api/converse', { method: 'POST', body });
			toast(t('converse.sentToast'));
		}
		closeModal($('#converseModal'));
	} catch (err) {
		$('#cvError').textContent = err.message;
	} finally {
		btn.disabled = false;
		btn.textContent = label;
	}
});
document.addEventListener('click', (e) => {
	const b = e.target.closest('[data-converse]');
	if (b) openConverse(b.dataset.converse || detailKey);
});

// =====================================================================================
// Agents menu (top bar): version, older sessions, update command per agent; Claude keeps update / respawn
// =====================================================================================
function renderAgentsMenu() {
	const d = agentsData;
	const m = $('#agentsMenu');
	if (!d) return (m.innerHTML = `<div class="muted small">${esc(t('misc.loading'))}</div>`);
	m.innerHTML = d.agents
		.map((a) => {
			const old = a.cli && a.cli.version ? a.seen.filter((s) => s.version !== a.cli.version) : [];
			const lag = old.reduce((n, s) => n + s.count, 0);
			const ver = a.cli ? (a.cli.version ? `v${a.cli.version}` : '?') : t('inv.noCliShort');
			const run =
				a.id === 'claude'
					? `<button class="menu-item" data-run="update"><span>${esc(t('version.update'))}</span><span class="muted small">claude update</span></button>
						<button class="menu-item" data-run="respawn"><span>${esc(t('version.respawn'))}</span><span class="muted small">${esc(t('version.respawnHint'))}</span></button>`
					: '';
			return `<div class="agent-menu-row"><div class="agent-menu-head"><b>${esc(a.label)}</b><span class="mono small">${esc(ver)}</span></div>
				${a.cli ? `<div class="muted small mono">${esc(short(a.cli.path))}</div>` : ''}
				${lag ? `<div class="small needs-text">${esc(t('agents.menuLag', { n: lag }))}</div>` : ''}
				${a.upgrade && a.id !== 'claude' ? `<div class="small">${esc(t('inv.upgrade'))}: ${copyable(a.upgrade)}</div>` : ''}${run}</div>`;
		})
		.join('');
}
const setMenu = (id, btn, open) => {
	$('#' + id).hidden = !open;
	$('#' + btn).setAttribute('aria-expanded', String(open));
};
function toggleAgentsMenu(open = $('#agentsMenu').hidden) {
	setMenu('moreMenu', 'btnMore', false);
	setMenu('agentsMenu', 'btnAgents', open);
	if (open) {
		renderAgentsMenu();
		loadAgents();
	}
}
$('#btnAgents').addEventListener('click', () => toggleAgentsMenu());
// UX11: the narrow top bar's copies in the ⋯ menu.
$('#moreAgents').addEventListener('click', () => {
	toggleAgentsMenu(true);
	const first = $('#agentsMenu').querySelector('button, [tabindex]');
	if (first) first.focus();
});
$('#moreComms').addEventListener('click', () => {
	setMenu('moreMenu', 'btnMore', false);
	$('#btnComms').click();
});
$('#moreHelp').addEventListener('click', () => {
	setMenu('moreMenu', 'btnMore', false);
	$('#btnHelp').click();
});
$('#btnMore').addEventListener('click', () => {
	setMenu('agentsMenu', 'btnAgents', false);
	setMenu('moreMenu', 'btnMore', $('#moreMenu').hidden);
});
$('#agentsMenu').addEventListener('click', async (e) => {
	const run = e.target.closest('[data-run]');
	if (!run) return;
	setMenu('agentsMenu', 'btnAgents', false);
	if (run.dataset.run === 'respawn') {
		const busy = board.cards.filter((c) => c.kind === 'background' && c.column === 'working').length;
		const warn = busy ? t('version.busyWarn', { n: busy }) : '';
		if (!(await askDialog({ title: t('top.agents'), body: t('version.confirmRespawn', { warn }), confirm: t('dlg.continue'), danger: true }))) return;
	} else if (!(await askDialog({ title: t('top.agents'), body: t('version.confirmUpdate'), confirm: t('dlg.continue') }))) return;
	if (popped) return toTerminals({ type: 'run', kind: run.dataset.run });
	showPanel(true);
	splitPane(focusedId, 'row', true, { kind: run.dataset.run });
});
document.addEventListener('click', (e) => {
	if (!e.target.closest('.menu-wrap')) {
		setMenu('agentsMenu', 'btnAgents', false);
		setMenu('moreMenu', 'btnMore', false);
	}
});

// =====================================================================================
// New task
// =====================================================================================
function renderFindRepoNote() {
	if (repoRoots.length) $('#findRepoNote').textContent = t('newTask.findNote', { root: short(repoRoots[0]) });
}
async function loadRepos() {
	try {
		const r = await api('/api/repos');
		repos = r.repos;
		repoRoots = r.roots;
		$('#cwdList').innerHTML = repos.map((x) => `<option value="${esc(short(x.path))}">${esc(x.name)}</option>`).join('');
		const recent = board.cards.filter((c) => c.kind !== 'board' && !/[\\/]\.claude[\\/]/.test(String(c.cwd))).map((c) => short(c.cwd));
		const picks = [...recent, ...repos.map((x) => short(x.path))].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 8);
		$('#recentRepos').innerHTML = picks.map((p) => `<span class="chip click" data-cwd="${esc(p)}" title="${esc(p)}">${esc(base(p))}</span>`).join('');
		renderFindRepoNote();
	} catch {}
}
$('#recentRepos').addEventListener('click', (e) => {
	const c = e.target.closest('[data-cwd]');
	if (c) {
		$('#newForm').cwd.value = c.dataset.cwd;
		$('#findRepo').checked = false;
		syncFindRepo();
	}
});
/** Opens a backlog card's pane and starts it (new task "add and start", Ask the other agent). */
function openAndStart(key) {
	if (popped) return toTerminals({ type: 'open', key, start: true });
	openCardPane(key);
	const p = termPanes().find((x) => x.key === key);
	if (p) connectPane(p, false, true);
}
function syncFindRepo() {
	const on = $('#findRepo').checked;
	$('#newForm').cwd.disabled = on;
	$('#findRepoNote').hidden = !on;
	// "Find the repository" starts outside any repository, so there is nothing to branch a worktree from.
	$('#ownWorktree').disabled = on;
	syncAdv();
}
// Mode (PM-F7): Edit or Read-only for every agent; the server maps it to each agent's own read-only switch.
let newMode = 'edit';
let doneWarned = false;
function setMode(mode) {
	newMode = mode;
	for (const b of $('#modeSeg').querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
	// Nothing to isolate when the agent will not change files; Edit leaves the box as the user set it.
	if (mode === 'readonly') $('#ownWorktree').checked = false;
	syncAdv();
}
function syncMode() {
	const ro = $('#modeSeg [data-mode="readonly"]');
	const none = $('#newForm').agent.value === 'opencode';
	ro.disabled = none;
	ro.title = none ? t('newTask.noReadOnly') : t('newTask.modeReadTip');
	if (none && newMode === 'readonly') setMode('edit');
}
$('#modeSeg').addEventListener('click', (e) => {
	const b = e.target.closest('[data-mode]');
	if (b && !b.disabled) setMode(b.dataset.mode);
});
// Base branch and submodules only mean something when the task gets its own worktree.
function syncAdv() {
	const wt = $('#ownWorktree').checked && !$('#findRepo').checked;
	$('#baseWrap').hidden = !wt;
	$('#subWrap').hidden = !wt;
	if (wt) loadBranches();
}
let branchesFor = null;
async function loadBranches() {
	const cwd = $('#newForm').cwd.value.trim();
	if (!cwd || cwd === branchesFor) return;
	branchesFor = cwd;
	try {
		const r = await api('/api/repos/branches?cwd=' + encodeURIComponent(cwd));
		if (branchesFor === cwd) $('#baseList').innerHTML = r.branches.map((b) => `<option value="${esc(b)}"></option>`).join('');
	} catch {
		$('#baseList').innerHTML = '';
	}
}
$('#newForm').cwd.addEventListener('change', syncAdv);
$('#ownWorktree').addEventListener('change', syncAdv);
// ---------- templates (decision U18) ----------
// The server owns the list (GET /api/templates). In the form a template is one choice: it fills the fields it sets,
// and the next choice replaces those fields again, except the ones the user edited by hand since.
let templates = [];
let tplChosen = null;
const tplOwned = new Set(); // fields the chosen template filled and the user has not touched
const tplTouched = new Set(); // fields the user edited by hand: no template overwrites them
const TPL_FIELDS = ['agent', 'readOnly', 'labels', 'goal', 'done', 'dos', 'donts', 'verify', 'worktree', 'base'];
const TPL_LISTS = ['dos', 'donts', 'done', 'verify'];
const TPL_DEFAULT = { agent: 'claude', readOnly: false, labels: [], goal: '', done: [], dos: [], donts: [], verify: [], worktree: true, base: '' };
const tplDefined = (k, tpl) => (Array.isArray(tpl[k]) ? tpl[k].length > 0 : k === 'goal' ? !!tpl.goal : tpl[k] !== null && tpl[k] !== undefined);
function tplTouch(field, keep = true) {
	tplOwned.delete(field);
	if (keep) tplTouched.add(field);
	else tplTouched.delete(field);
}
function tplSnapshot() {
	const f = $('#newForm');
	return { agent: f.agent.value, readOnly: newMode === 'readonly', labels: newLabels.get().join('\n'), goal: f.goal.value, done: f.done.value, dos: f.dos.value, donts: f.donts.value, verify: f.verify.value, worktree: $('#ownWorktree').checked, base: f.base.value };
}
function tplSetField(k, v) {
	const f = $('#newForm');
	if (k === 'agent') {
		const opt = f.agent.querySelector(`option[value="${v}"]`);
		if (!opt || opt.disabled) return;
		f.agent.value = v;
		syncAgent();
	} else if (k === 'readOnly') {
		if (v && $('#modeSeg [data-mode="readonly"]').disabled) return;
		setMode(v ? 'readonly' : 'edit');
	} else if (k === 'labels') newLabels.set(v);
	else if (k === 'worktree') {
		$('#ownWorktree').checked = v;
		syncAdv();
	} else if (k === 'base') {
		f.base.value = v;
		if (v) $('#newAdv').open = true; // the field sits in Advanced: show the change
	} else f[k].value = Array.isArray(v) ? v.join('\n') : v;
}
function tplFlash(k) {
	const f = $('#newForm');
	const el = { readOnly: $('#modeSeg'), labels: $('#newLabels .li-box'), worktree: $('#ownWorktree').closest('label') }[k] || f[k];
	if (!el) return;
	el.classList.remove('tpl-flash');
	void el.offsetWidth; // restart the animation when the same field changes twice
	el.classList.add('tpl-flash');
	setTimeout(() => el.classList.remove('tpl-flash'), 700);
}
/** Chooses a template (id) or None (null): clears what the previous one filled, then fills what this one sets. */
function chooseTemplate(id) {
	const tpl = templates.find((x) => x.id === id) || null;
	const before = tplSnapshot();
	for (const k of TPL_FIELDS) if (tplOwned.has(k)) tplSetField(k, TPL_DEFAULT[k]);
	tplOwned.clear();
	tplChosen = tpl ? tpl.id : null;
	if (tpl) {
		for (const k of TPL_FIELDS) {
			if (!tplDefined(k, tpl) || tplTouched.has(k)) continue;
			tplSetField(k, tpl[k]);
			tplOwned.add(k);
			// Read-only unticks "own worktree" by itself; the template owns that change unless it sets the box too.
			if (k === 'readOnly' && tpl.readOnly && !tplTouched.has('worktree') && !tplDefined('worktree', tpl)) tplOwned.add('worktree');
		}
	}
	const after = tplSnapshot();
	for (const k of TPL_FIELDS) if (before[k] !== after[k]) tplFlash(k);
	renderTplChips();
}
function tplForgetChoice() {
	tplChosen = null;
	tplOwned.clear();
	tplTouched.clear();
	renderTplChips();
}
/** T3: what a template sets, in one line ("Claude · 편집 · 검사: npm test · 리뷰: Codex"); '' when it sets nothing shown here. */
function templateSummary(x) {
	const a = x.automation || {};
	const check = a.check ? a.check.split('\n')[0].trim() : '';
	return [
		x.agent && agentLabel(x.agent),
		x.readOnly === true ? t('newTask.modeRead') : x.readOnly === false ? t('newTask.modeEdit') : '',
		x.labels && x.labels.length && t('tpl.sumLabels', { list: x.labels.join(', ') }),
		check && t('tpl.sumCheck', { cmd: check.length > 40 ? check.slice(0, 39) + '…' : check }),
		a.review && t('tpl.sumReview', { agent: agentLabel(a.review) }),
	]
		.filter(Boolean)
		.join(' · ');
}
function renderTplChips() {
	const items = [{ id: null, name: t('tpl.none') }, ...templates];
	// UX19: a chip whose template runs an automation says so in its tooltip; the chosen one shows the full line below.
	$('#tplChips').innerHTML = items
		.map((x) => {
			const sum = x.id ? templateSummary(x) : '';
			return `<button type="button" class="chip click${x.id === tplChosen ? ' on' : ''}" role="radio" aria-checked="${x.id === tplChosen}" tabindex="${x.id === tplChosen ? 0 : -1}" data-tpl="${esc(x.id ?? '')}"${sum ? ` title="${esc(sum)}"` : ''}>${esc(x.name)}${x.automation ? ` <span class="tpl-auto" aria-hidden="true">⚙</span><span class="sr-only">${esc(t('tpl.hasAuto'))}</span>` : ''}</button>`;
		})
		.join('');
	const cur = templates.find((x) => x.id === tplChosen);
	const sum = cur ? templateSummary(cur) : '';
	$('#tplPurpose').innerHTML = cur ? [cur.purpose, sum].filter(Boolean).map((line, i) => `<div${i || !cur.purpose ? ' class="tpl-sum"' : ''}>${esc(line)}</div>`).join('') : '';
	$('#tplPurpose').hidden = !(cur && (cur.purpose || sum));
}
$('#tplChips').addEventListener('click', (e) => {
	const b = e.target.closest('[data-tpl]');
	if (b) chooseTemplate(b.dataset.tpl || null);
});
// Radio-group keys: an arrow moves the choice and the focus together.
$('#tplChips').addEventListener('keydown', (e) => {
	const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
	if (!step) return;
	const btns = [...$('#tplChips').querySelectorAll('[data-tpl]')];
	const at = btns.indexOf(document.activeElement);
	if (at < 0) return;
	e.preventDefault();
	const to = btns[(at + step + btns.length) % btns.length];
	chooseTemplate(to.dataset.tpl || null);
	$('#tplChips').querySelector('[aria-checked="true"]').focus();
});
// A hand edit makes the field the user's. An emptied text box goes back to the template's reach.
for (const k of ['goal', ...TPL_LISTS]) $('#newForm')[k].addEventListener('input', (e) => tplTouch(k, !!e.target.value.trim()));
$('#newForm').base.addEventListener('input', (e) => tplTouch('base', !!e.target.value.trim()));
$('#newForm').agent.addEventListener('change', () => tplTouch('agent'));
$('#ownWorktree').addEventListener('change', () => tplTouch('worktree'));
$('#modeSeg').addEventListener('click', (e) => e.target.closest('[data-mode]') && tplTouch('readOnly'));
async function loadTemplates() {
	try {
		templates = (await api('/api/templates?lang=' + LANG)).templates;
	} catch {
		return;
	}
	if (tplChosen && !templates.some((x) => x.id === tplChosen)) {
		tplChosen = null;
		tplOwned.clear();
	}
	renderTplChips();
	renderTemplates();
}
// T2: one dialog with labelled fields. With a template chosen it can update that one; the goal goes in only when ticked.
$('#btnSaveTpl').addEventListener('click', async () => {
	const f = $('#newForm');
	const cur = templates.find((x) => x.id === tplChosen) || null;
	const got = await askDialog({
		title: t('tpl.saveTitle'),
		choices: cur ? [{ value: 'new', label: t('tpl.saveNew') }, { value: 'update', label: t('tpl.saveUpdate', { name: cur.name }) }] : null,
		choicesLabel: t('tpl.saveHow'),
		fields: [
			{ name: 'name', label: t('tpl.saveName'), value: cur ? cur.name : '', maxlength: TPL_MAX.name },
			{ name: 'purpose', label: t('tpl.savePurpose'), value: cur ? cur.purpose : '', required: false, maxlength: TPL_MAX.purpose },
		],
		checks: [{ name: 'goal', label: t('tpl.saveGoal') }],
		confirm: t('settings.save'),
	});
	if (!got) return;
	const update = !!cur && got.choice === 'update';
	const worktree = $('#ownWorktree').checked && !$('#findRepo').checked;
	// Without the tick an update keeps the template's own goal; the automation is only edited in Settings.
	const goal = got.checks.goal ? f.goal.value : update ? cur.goal : '';
	const body = { name: got.fields.name, purpose: got.fields.purpose, agent: f.agent.value, readOnly: newMode === 'readonly', labels: newLabels.flush(), goal, dos: f.dos.value, donts: f.donts.value, done: f.done.value, verify: f.verify.value, worktree, base: worktree ? f.base.value.trim() || null : null, automation: update ? cur.automation || null : null };
	try {
		const tpl = await api(update ? `/api/templates/${encodeURIComponent(cur.id)}?lang=${LANG}` : '/api/templates', { method: update ? 'PUT' : 'POST', body });
		if (update) templates = templates.map((x) => (x.id === tpl.id ? tpl : x));
		else templates.push(tpl);
		// The form already holds the template's values; they belong to it, so "None" or another choice replaces them.
		tplTouched.clear();
		tplOwned.clear();
		tplChosen = tpl.id;
		for (const k of TPL_FIELDS) if (tplDefined(k, tpl)) tplOwned.add(k);
		renderTplChips();
		renderTemplates();
		toast(t(update ? 'tpl.updated' : 'tpl.saved', { name: tpl.name }));
	} catch (err) {
		toast(err.message);
	}
});

// ---------- Settings → Templates ----------
const TPL_MAX = { name: 40, purpose: 200, goal: 2000, lines: 30, line: 300 };
let tplEdit = null; // null: the list; else { id: string | null } while the editor is open
const TPL_AGENTS = ['claude', 'codex', 'opencode', 'antigravity'];
function renderTemplates() {
	const box = $('#setTemplates');
	if (tplEdit) return drawTplEditor(box.querySelector('#tedName') ? readTplEditor() : tplDraft(tplEdit.id));
	box.innerHTML = `<div class="tpl-top"><button type="button" class="btn primary small" data-tpl-new>${esc(t('tplset.new'))}</button></div><ul class="tpl-list clean">${templates
		.map(
			(x) =>
				`<li class="tpl-item"><div class="tpl-main"><div class="tpl-name">${esc(x.name)}${x.builtIn ? ` <span class="chip">${esc(t('tplset.builtIn'))}</span>` : ''}</div>${x.purpose ? `<div class="muted small">${esc(x.purpose)}</div>` : ''}${templateSummary(x) ? `<div class="muted small tpl-sum">${esc(templateSummary(x))}</div>` : ''}</div><div class="tpl-actions"><button type="button" class="btn small" data-tpl-edit="${esc(x.id)}">${esc(t('tplset.edit'))}</button>${x.builtIn ? `<button type="button" class="btn small" data-tpl-reset="${esc(x.id)}">${esc(t('tplset.reset'))}</button>` : `<button type="button" class="btn small danger" data-tpl-del="${esc(x.id)}">${esc(t('tplset.delete'))}</button>`}</div></li>`,
		)
		.join('')}</ul>`;
}
/** Editor values as the form holds them: lists as text, tri-state choices as '' / value. */
function tplDraft(id) {
	const x = templates.find((y) => y.id === id) || {};
	const a = x.automation || {};
	return { name: x.name || '', purpose: x.purpose || '', agent: x.agent || '', mode: x.readOnly == null ? '' : x.readOnly ? 'readonly' : 'edit', worktree: x.worktree == null ? '' : x.worktree ? 'on' : 'off', labels: x.labels || [], goal: x.goal || '', dos: (x.dos || []).join('\n'), donts: (x.donts || []).join('\n'), done: (x.done || []).join('\n'), verify: (x.verify || []).join('\n'), base: x.base || '', check: a.check || '', sendFailures: !!a.sendFailures, review: a.review || '' };
}
let tedLabels = null;
function drawTplEditor(d) {
	const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(label)}</option>`;
	const list = (k, key) => `<label><span>${esc(t(key).replace(/\s*\(.*\)$/, ''))} <span class="muted">(${esc(t('tplset.listHint'))})</span></span> <textarea id="ted-${k}" rows="3" spellcheck="false">${esc(d[k])}</textarea></label>`;
	$('#setTemplates').innerHTML = `<div class="ted">
		<div class="ted-title">${esc(tplEdit.id ? t('tplset.editTitle') : t('tplset.newTitle'))}</div>
		<label><span>${esc(t('tplset.name'))}</span> <input class="input h10" id="tedName" maxlength="${TPL_MAX.name}" value="${esc(d.name)}" /></label>
		<label><span>${esc(t('tplset.purpose'))}</span> <input class="input h10" id="tedPurpose" maxlength="${TPL_MAX.purpose}" value="${esc(d.purpose)}" /></label>
		<div class="grid2">
			<label><span>${esc(t('tplset.agent'))}</span> <select class="input h10" id="tedAgent">${opt('', t('tplset.any'), d.agent)}${TPL_AGENTS.map((a) => opt(a, agentLabel(a), d.agent)).join('')}</select></label>
			<label><span>${esc(t('tplset.mode'))}</span> <select class="input h10" id="tedMode">${opt('', t('tplset.any'), d.mode)}${opt('edit', t('newTask.modeEdit'), d.mode)}${opt('readonly', t('newTask.modeRead'), d.mode)}</select></label>
			<label><span>${esc(t('tplset.worktree'))}</span> <select class="input h10" id="tedWorktree">${opt('', t('tplset.any'), d.worktree)}${opt('on', t('tplset.on'), d.worktree)}${opt('off', t('tplset.off'), d.worktree)}</select></label>
			<label><span>${esc(t('tplset.base'))}</span> <input class="input h10" id="tedBase" maxlength="100" value="${esc(d.base)}" /></label>
		</div>
		<div class="field"><span class="field-label">${esc(t('label.title'))}</span><div id="tedLabels"></div></div>
		<label><span>${esc(t('spec.goal'))}</span> <textarea id="ted-goal" rows="3">${esc(d.goal)}</textarea></label>
		${list('done', 'spec.done')}
		<div class="grid2">${list('dos', 'spec.dos')}${list('donts', 'spec.donts')}</div>
		${list('verify', 'spec.verify')}
		<div id="tedAutomation" class="ted-auto">
			<div class="ted-title">${esc(t('auto.tplTitle'))}</div>
			<p class="muted small">${esc(t('auto.tplHelp'))}</p>
			<label><span>${esc(t('auto.check'))}</span> <textarea id="tedCheck" class="mono" rows="2" spellcheck="false" maxlength="2000" placeholder="${esc(t('auto.checkPh'))}">${esc(d.check)}</textarea></label>
			<label class="toggle"><input type="checkbox" id="tedSend"${d.sendFailures ? ' checked' : ''} /> <span>${esc(t('auto.sendFailures'))}</span></label>
			<label><span>${esc(t('auto.review'))}</span> <select class="input h10" id="tedReview">${opt('', t('auto.reviewNone'), d.review)}${opt('claude', agentLabel('claude'), d.review)}${opt('codex', agentLabel('codex'), d.review)}</select></label>
		</div>
		<div class="form-error" id="tedError"></div>
		<div class="row-end ted-foot"><button type="button" class="btn h10" data-ted-cancel>${esc(t('misc.cancel'))}</button><button type="button" class="btn primary h10" data-ted-save>${esc(t('settings.save'))}</button></div>
	</div>`;
	tedLabels = labelInput($('#tedLabels'), { value: d.labels, label: t('label.title') });
}
function readTplEditor() {
	const v = (id) => $('#' + id).value;
	return { name: v('tedName'), purpose: v('tedPurpose'), agent: v('tedAgent'), mode: v('tedMode'), worktree: v('tedWorktree'), labels: tedLabels.flush(), goal: v('ted-goal'), dos: v('ted-dos'), donts: v('ted-donts'), done: v('ted-done'), verify: v('ted-verify'), base: v('tedBase').trim(), check: v('tedCheck'), sendFailures: $('#tedSend').checked, review: v('tedReview') };
}
/** The server's checks, with messages in the interface language. Returns '' when the draft is fine. */
function checkTplDraft(d) {
	const n = d.name.trim();
	if (!n) return t('tplset.err.name');
	if (n.length > TPL_MAX.name) return t('tplset.err.nameLong', { n: TPL_MAX.name });
	if (d.purpose.trim().length > TPL_MAX.purpose) return t('tplset.err.purposeLong', { n: TPL_MAX.purpose });
	if (d.goal.trim().length > TPL_MAX.goal) return t('tplset.err.goalLong', { n: TPL_MAX.goal });
	for (const [k, key] of [['done', 'spec.done'], ['dos', 'spec.dos'], ['donts', 'spec.donts'], ['verify', 'spec.verify']]) {
		const lines = d[k].split('\n').map((x) => x.trim()).filter(Boolean);
		const field = t(key).replace(/\s*\(.*\)$/, '');
		if (lines.length > TPL_MAX.lines) return t('tplset.err.lines', { field, n: TPL_MAX.lines });
		if (lines.some((x) => x.length > TPL_MAX.line)) return t('tplset.err.line', { field, n: TPL_MAX.line });
	}
	if (d.base && (!/^[A-Za-z0-9._/-]{1,100}$/.test(d.base) || d.base.startsWith('-') || d.base.includes('..'))) return t('tplset.err.base');
	if (d.check.length > 2000) return t('auto.err.long', { n: 2000 });
	return '';
}
$('#setTemplates').addEventListener('click', async (e) => {
	const q = (a) => e.target.closest(`[${a}]`);
	const find = (a) => templates.find((x) => x.id === q(a).getAttribute(a));
	try {
		if (q('data-tpl-new')) {
			tplEdit = { id: null };
			drawTplEditor(tplDraft(null));
			$('#tedName').focus();
		} else if (q('data-tpl-edit')) {
			tplEdit = { id: q('data-tpl-edit').getAttribute('data-tpl-edit') };
			drawTplEditor(tplDraft(tplEdit.id));
			$('#tedName').focus();
		} else if (q('data-ted-cancel')) {
			tplEdit = null;
			renderTemplates();
		} else if (q('data-ted-save')) {
			const d = readTplEditor();
			const bad = checkTplDraft(d);
			$('#tedError').textContent = bad;
			if (bad) return;
			const automation = d.check.trim() || d.review ? { check: d.check, sendFailures: d.sendFailures, review: d.review || null } : null;
			const body = { name: d.name, purpose: d.purpose, agent: d.agent || null, readOnly: d.mode ? d.mode === 'readonly' : null, worktree: d.worktree ? d.worktree === 'on' : null, labels: d.labels, goal: d.goal, dos: d.dos, donts: d.donts, done: d.done, verify: d.verify, base: d.base || null, automation };
			// A second click before the answer would create the template twice (CR-43).
			const btn = q('data-ted-save');
			btn.disabled = true;
			try {
				await api(tplEdit.id ? `/api/templates/${encodeURIComponent(tplEdit.id)}` : '/api/templates', { method: tplEdit.id ? 'PUT' : 'POST', body });
			} catch (err) {
				return ($('#tedError').textContent = err.message);
			} finally {
				btn.disabled = false;
			}
			tplEdit = null;
			toast(t('tplset.saved'));
			await loadTemplates();
		} else if (q('data-tpl-reset')) {
			const x = find('data-tpl-reset');
			if (!(await askDialog({ title: t('tplset.title'), body: t('tplset.confirmReset', { name: x.name }), confirm: t('tplset.reset'), danger: true }))) return;
			await api(`/api/templates/${encodeURIComponent(x.id)}/reset?lang=${LANG}`, { method: 'POST' });
			toast(t('tplset.resetDone'));
			await loadTemplates();
		} else if (q('data-tpl-del')) {
			const x = find('data-tpl-del');
			if (!(await askDialog({ title: t('tplset.title'), body: t('tplset.confirmDelete', { name: x.name }), confirm: t('tplset.delete'), danger: true }))) return;
			await api(`/api/templates/${encodeURIComponent(x.id)}`, { method: 'DELETE' });
			toast(t('tplset.deleted'));
			await loadTemplates();
		}
	} catch (err) {
		toast(err.message);
	}
});
function syncDrafter() {
	const has = !!(board && board.drafter);
	$('#btnDraft').hidden = !has;
	$('#draftMsg').textContent = has ? '' : t('newTask.draftNone');
}
// The text goes to the drafter as it is: a ticket URL in it is never fetched (Decision U6).
$('#btnDraft').addEventListener('click', async () => {
	const text = $('#describe').value.trim();
	const msg = $('#draftMsg');
	$('#newError').textContent = '';
	if (!text) {
		msg.textContent = t('newTask.draftNeedText');
		return $('#describe').focus();
	}
	const btn = $('#btnDraft');
	btn.disabled = true;
	msg.textContent = t('newTask.drafting');
	try {
		const d = await api('/api/draft-task', { method: 'POST', body: { text } });
		const f = $('#newForm');
		if (!f.title.value.trim()) f.title.value = d.title || '';
		if (!f.goal.value.trim()) f.goal.value = d.goal || text;
		for (const k of ['dos', 'donts', 'done', 'verify']) if (!f[k].value.trim() && d[k] && d[k].length) f[k].value = d[k].join('\n');
		for (const k of ['goal', ...TPL_LISTS]) if (f[k].value.trim() && !tplOwned.has(k)) tplTouch(k); // drafted text is the user's
		if (f.done.value.trim()) $('#doneWarn').hidden = true;
		msg.textContent = t('newTask.drafted');
	} catch (err) {
		msg.textContent = '';
		$('#newError').textContent = t('spec.draftFail', { msg: err.message });
	} finally {
		btn.disabled = false;
	}
});
$('#newDone').addEventListener('input', () => {
	if ($('#newDone').value.trim()) $('#doneWarn').hidden = true;
});
// Phase 2b: the agent picks the model list; permission modes are Claude's only.
// Codex's list comes from its own model cache (board.codexModels); the field also takes any other name.
// Phase 5: opencode and Antigravity have no model list; opencode's interactive start takes no model at all.
const MODELS = { claude: ['fable', 'opus', 'sonnet', 'haiku'], codex: [], opencode: [], antigravity: [] };
function syncAgent() {
	const f = $('#newForm');
	const agent = f.agent.value;
	MODELS.codex = board.codexModels || [];
	$('#modelList').innerHTML = MODELS[agent].map((m) => `<option value="${m}"></option>`).join('');
	if (f.model.value && !MODELS[agent].includes(f.model.value)) f.model.value = '';
	$('#permWrap').hidden = agent !== 'claude';
	$('#modelWrap').hidden = !!OBSERVED_UI[agent] && !OBSERVED_UI[agent].model;
	if ($('#modelWrap').hidden) f.model.value = '';
	$('#findRepo').closest('label').hidden = agent !== 'claude';
	if (agent !== 'claude' && $('#findRepo').checked) {
		$('#findRepo').checked = false;
		syncFindRepo();
	}
	const held = agent !== 'claude' && board.hostedVia === 'board';
	$('#hostedNote').hidden = !held;
	syncMode();
}
$('#newForm').agent.addEventListener('change', syncAgent);
$('#findRepo').addEventListener('change', syncFindRepo);
/** An agent whose CLI the board did not find cannot be chosen. */
function syncAgentChoices() {
	for (const id of ['codex', ...Object.keys(OBSERVED_UI)]) {
		const opt = $('#newForm').agent.querySelector(`option[value="${id}"]`);
		opt.disabled = !(board.clis && board.clis[id]);
		opt.textContent = opt.disabled ? t('newTask.cliMissing', { agent: agentLabel(id) }) : agentLabel(id);
	}
}
$('#btnNew').addEventListener('click', () => {
	openModal($('#newModal'));
	$('#newError').textContent = '';
	markModelError('');
	doneWarned = false;
	$('#doneWarn').hidden = true;
	syncDrafter();
	syncAgentChoices();
	syncAgent();
	syncAdv();
	loadRepos();
	loadTemplates();
	$('#describe').focus();
});
const newLabels = labelInput($('#newLabels'), { label: t('label.title'), onChange: (l) => tplTouch('labels', l.length > 0) });
$('#newForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	if (taskEdit) return saveTaskEdit(e.target);
	const startNow = e.submitter && e.submitter.value === 'start';
	const body = Object.fromEntries(new FormData(e.target));
	body.labels = newLabels.flush();
	body.findRepo = $('#findRepo').checked;
	body.worktree = $('#ownWorktree').checked && !body.findRepo;
	// U3: an empty "Done when" is a warning, never a block: the second submit goes through.
	if (!String(body.done || '').trim() && !doneWarned) {
		doneWarned = true;
		$('#doneWarn').hidden = false;
		$('#doneWarn').scrollIntoView({ block: 'nearest' });
		return $('#newDone').focus();
	}
	body.readOnly = newMode === 'readonly';
	body.submodules = $('#newSub').checked;
	if (!body.worktree || !body.base) delete body.base;
	if (!body.worktree) delete body.submodules;
	if (body.agent !== 'claude') body.permissionMode = '';
	if (tplChosen) body.templateId = tplChosen; // its review automation follows the card (ADR 0004 A7)
	// A second click before the answer would add the card twice (CR-43).
	const submits = [...e.target.querySelectorAll('button[type="submit"]')];
	for (const b of submits) b.disabled = true;
	try {
		const card = await api('/api/cards', { method: 'POST', body });
		e.target.reset();
		newLabels.set([]);
		tplForgetChoice();
		setMode('edit');
		branchesFor = null;
		$('#newAdv').open = false;
		syncFindRepo();
		syncAgent();
		closeModal($('#newModal'));
		await refresh();
		const key = 'card:' + card.id;
		if (startNow) openAndStart(key);
		// A backlog card opens no pane by itself: the user is still adding cards.
		else toast(t('newTask.added', { title: card.title }), { label: t('newTask.open'), run: () => (popped ? toTerminals({ type: 'open', key, start: false }) : openCardPane(key)) });
	} catch (err) {
		if (err.data && err.data.code === 'bad-model') markModelError(err.message);
		else $('#newError').textContent = err.message;
	} finally {
		for (const b of submits) b.disabled = false;
	}
});
/** UX25: a bad model name is shown at the field itself: marked invalid, the message beside it, the focus on it. */
function markModelError(msg) {
	const f = $('#newForm').model;
	$('#modelError').textContent = msg || '';
	f.setAttribute('aria-invalid', msg ? 'true' : 'false');
	if (!msg) return;
	$('#newAdv').open = true;
	f.focus();
}
$('#newForm').model.addEventListener('input', () => markModelError(''));

// ---------- Edit a task before it starts (feature U): the New task dialog in an edit mode ----------
// The New task form keeps what was typed while it is closed; an edit sets that draft aside and puts it back after.
/** Not started: a board card with no job and no hosted session (the drawer's notStarted). */
function editable(c) {
	return !!c && c.kind === 'board' && !c.jobId && !c.hosted;
}
/** A card's task fields in the form's own terms (text lists, a ~ folder), so a diff finds only real changes. */
function cardEditValues(c) {
	const o = c.options || {};
	const s = c.spec || {};
	const agent = o.agent || c.agent || 'claude';
	const lines = (k) => (s[k] || []).join('\n');
	return {
		title: c.title || c.name || '',
		findRepo: !!o.findRepo,
		cwd: o.findRepo ? '' : short(c.cwd),
		agent,
		labels: c.labels || [],
		goal: s.goal || '',
		done: lines('done'),
		dos: lines('dos'),
		donts: lines('donts'),
		verify: lines('verify'),
		readOnly: !!o.readOnly,
		worktree: !!o.worktree,
		base: o.base || '',
		submodules: o.submodules !== false,
		// A read-only Claude task got `plan` by default: the form shows that as "default", as it was sent.
		permissionMode: o.readOnly && agent === 'claude' && o.permissionMode === 'plan' ? '' : o.permissionMode || '',
		model: o.model || '',
	};
}
/** The edit dialog's fields now, in the terms of cardEditValues. */
function formEditValues() {
	const f = $('#newForm');
	const findRepo = $('#findRepo').checked;
	const worktree = $('#ownWorktree').checked && !findRepo;
	return {
		title: f.title.value.trim(),
		findRepo,
		cwd: findRepo ? '' : f.cwd.value.trim(),
		agent: f.agent.value,
		labels: newLabels.flush(),
		goal: f.goal.value,
		done: f.done.value,
		dos: f.dos.value,
		donts: f.donts.value,
		verify: f.verify.value,
		readOnly: newMode === 'readonly',
		worktree,
		base: worktree ? f.base.value.trim() : '',
		submodules: $('#newSub').checked,
		permissionMode: f.agent.value === 'claude' ? f.permissionMode.value : '',
		model: f.model.value.trim(),
	};
}
/** The PATCH body: only the fields that differ. Lists compare line by line; an emptied model or base clears it. */
function editPatch(before, after) {
	const lines = (v) => String(v || '').split('\n').map((x) => x.trim()).filter(Boolean).join('\n');
	const out = {};
	for (const k of Object.keys(after)) {
		const same = Array.isArray(after[k]) ? after[k].join('\n') === (before[k] || []).join('\n') : TPL_LISTS.includes(k) ? lines(after[k]) === lines(before[k]) : after[k] === before[k];
		if (!same) out[k] = after[k];
	}
	if (!after.worktree) delete out.submodules; // only a worktree updates submodules
	if (after.findRepo) delete out.cwd; // the server picks the folder
	else if ('findRepo' in out) out.cwd = after.cwd; // leaving "repository unknown" names the folder
	for (const k of ['model', 'base']) if (k in out && !out[k]) out[k] = null;
	return out;
}
/** Every control of the New task form and its own state, to put back after an edit. */
function newDraftState() {
	return {
		fields: [...$('#newForm').elements].map((el) => [el, el.value, el.checked, el.disabled]),
		labels: newLabels.get(),
		mode: newMode,
		adv: $('#newAdv').open,
		tpl: { chosen: tplChosen, owned: [...tplOwned], touched: [...tplTouched] },
		doneWarned,
	};
}
function restoreNewDraft(d) {
	setMode(d.mode);
	// syncAgent first: it empties a model name outside the agent's list, and the draft's own name must stay.
	$('#newForm').agent.value = d.fields.find(([el]) => el.name === 'agent')[1];
	syncAgent();
	for (const [el, value, checked, disabled] of d.fields) Object.assign(el, { value, checked, disabled });
	newLabels.set(d.labels);
	$('#newAdv').open = d.adv;
	tplChosen = d.tpl.chosen;
	tplOwned.clear();
	tplTouched.clear();
	for (const k of d.tpl.owned) tplOwned.add(k);
	for (const k of d.tpl.touched) tplTouched.add(k);
	doneWarned = d.doneWarned;
	syncFindRepo();
	renderTplChips();
}
/** The dialog's title, buttons and rows for an edit (on) or a new task (off). */
function editLook(on) {
	const name = (el, key) => ((el.dataset.i18n = key), (el.textContent = t(key)));
	name($('#newTitle'), on ? 'edit.title' : 'newTask.title');
	const [add, start] = $('#newForm').querySelectorAll('button[type="submit"]');
	add.hidden = on;
	name(start, on ? 'edit.save' : 'newTask.start');
	for (const el of [$('#newForm .describe'), $('#newForm .tpl-row'), $('#btnSaveTpl')]) el.hidden = on;
}
function openTaskEdit(key) {
	const c = cardByKey(key);
	if (!editable(c) || !$('#newModal').hidden) return;
	newDraft = newDraftState();
	taskEdit = { key: c.key, before: cardEditValues(c) };
	const v = taskEdit.before;
	const f = $('#newForm');
	editLook(true);
	syncAgentChoices();
	setMode(v.readOnly ? 'readonly' : 'edit');
	f.agent.value = v.agent;
	syncAgent();
	$('#findRepo').checked = v.findRepo;
	f.cwd.value = v.cwd;
	f.title.value = v.title;
	newLabels.set(v.labels);
	for (const k of ['goal', ...TPL_LISTS]) f[k].value = v[k];
	$('#ownWorktree').checked = v.worktree;
	f.base.value = v.base;
	$('#newSub').checked = v.submodules;
	f.permissionMode.value = v.permissionMode;
	f.model.value = v.model; // after syncAgent, which empties a name outside its list
	syncFindRepo();
	$('#newAdv').open = !!(v.permissionMode || v.model || v.base || !v.submodules);
	// The template the card came from is shown, never applied again: the fields already hold what it filled.
	const tpl = c.options && c.options.templateId && templates.find((x) => x.id === c.options.templateId);
	$('#tplPurpose').textContent = tpl ? t('edit.template', { name: tpl.name }) : '';
	$('#tplPurpose').hidden = !tpl;
	$('#newError').textContent = '';
	markModelError('');
	doneWarned = true; // the empty "Done when" warning is for a new task only
	$('#doneWarn').hidden = true;
	openModal($('#newModal'));
	loadRepos();
	f.title.focus();
}
function endTaskEdit() {
	taskEdit = null;
	editLook(false);
	if (newDraft) restoreNewDraft(newDraft);
	newDraft = null;
	$('#newError').textContent = '';
	markModelError('');
}
async function saveTaskEdit(form) {
	const edit = taskEdit;
	const body = editPatch(edit.before, formEditValues());
	if (!Object.keys(body).length) return closeModal($('#newModal'));
	// A second click before the answer would send the edit twice (CR-43).
	const submits = [...form.querySelectorAll('button[type="submit"]')];
	for (const b of submits) b.disabled = true;
	try {
		const card = await api(`/api/cards/${encodeURIComponent(edit.key)}`, { method: 'PATCH', body });
		closeModal($('#newModal'));
		toast(t('edit.saved', { title: card.title }));
	} catch (err) {
		const code = err.data && err.data.code;
		if (code === 'started') {
			closeModal($('#newModal'));
			toast(err.message);
		} else if (code === 'bad-model') markModelError(err.message);
		else $('#newError').textContent = err.message;
	} finally {
		for (const b of submits) b.disabled = false;
	}
	refresh();
}

// A side panel's ✕ returns the focus like Esc does (UX17); a modal's goes through closeModal.
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => (PANEL_BUTTON[b.dataset.close] ? closePanelSide(b.dataset.close) : closeModal($('#' + b.dataset.close)))));

setLang(LANG);
applyTheme();
applyPanel();
refresh();
loadTemplates();
// Hidden tabs skip the poll (CR-19); hook events still refresh them over the stream below. With notifications on, a
// hidden tab still polls every HIDDEN_POLL_MS, so a new In Review item still notifies without hooks.
const HIDDEN_POLL_MS = 30000;
let lastPoll = 0;
function pollTick() {
	if (signedOut()) return;
	if (document.hidden && !(notifyOn && Date.now() - lastPoll >= HIDDEN_POLL_MS)) return;
	lastPoll = Date.now();
	refresh();
}
setInterval(pollTick, POLL_MS);
document.addEventListener('visibilitychange', () => document.hidden || signedOut() || refresh());
// Phase 3: the board says "changed" after a hook event; refresh at once. EventSource reconnects by itself.
if (window.EventSource) signedIn.then((ok) => ok && (new EventSource(`/api/stream?k=${encodeURIComponent(signKey())}`).onmessage = () => refresh()));

// ---------- Resizable right panels ----------
// Drag the left edge to change the width; it is kept per panel. Double-click the edge for the default width.
// Keyboard: focus the edge, ←/→ in 24 px steps.
const PANEL_MIN = 320;
function makeResizable(el) {
	const key = `panelW:${el.id}`;
	const handle = document.createElement('div');
	handle.className = 'resize-handle';
	handle.tabIndex = 0;
	handle.setAttribute('role', 'separator');
	handle.setAttribute('aria-orientation', 'vertical');
	handle.setAttribute('aria-label', t('panel.resize'));
	handle.title = t('panel.resize');
	el.prepend(handle);
	// The panel never covers its whole container: 80 px of the board stay visible.
	const maxW = () => Math.max(PANEL_MIN, (el.offsetParent || document.body).clientWidth - 80);
	const apply = (w) => {
		if (!w) return el.style.removeProperty('width');
		el.style.width = `${Math.round(Math.min(Math.max(w, PANEL_MIN), maxW()))}px`;
	};
	apply(store.get(key, null));
	const save = () => store.set(key, el.style.width ? parseInt(el.style.width, 10) : null);
	handle.addEventListener('pointerdown', (e) => {
		e.preventDefault();
		handle.setPointerCapture(e.pointerId);
		const startX = e.clientX;
		const startW = el.getBoundingClientRect().width;
		document.body.classList.add('resizing');
		const move = (ev) => apply(startW + (startX - ev.clientX));
		const up = () => {
			handle.removeEventListener('pointermove', move);
			document.body.classList.remove('resizing');
			save();
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', up, { once: true });
		handle.addEventListener('pointercancel', up, { once: true });
	});
	handle.addEventListener('dblclick', () => {
		apply(null);
		save();
	});
	handle.addEventListener('keydown', (e) => {
		if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
		e.preventDefault();
		apply(el.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? 24 : -24));
		save();
	});
}
['drawer', 'inbox', 'comms', 'help', 'settings'].forEach((id) => document.getElementById(id) && makeResizable(document.getElementById(id)));
