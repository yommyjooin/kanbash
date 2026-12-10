'use strict';
// Static checks on the browser files (public/): read as text, no browser needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

/** Top-level CSS rules as [selector, body]; rules inside @media are included with their own selector. */
function cssRules(css) {
	const out = [];
	const re = /([^{}]+)\{([^{}]*)\}/g;
	let m;
	while ((m = re.exec(css.replace(/\/\*[\s\S]*?\*\//g, '')))) out.push([m[1].trim().replace(/^@media[^{]*\{\s*/, ''), m[2]]);
	return out;
}

test('style.css: no rule block appears twice, and no rules for elements the page lacks (CR-52)', () => {
	const css = read('style.css');
	const html = read('index.html');
	const seen = new Map();
	for (const [sel, body] of cssRules(css)) {
		const k = `${sel}{${body.replace(/\s+/g, ' ').trim()}}`;
		assert.ok(!seen.has(k), `duplicate rule: ${sel}`);
		seen.set(k, true);
	}
	for (const id of css.match(/#[a-zA-Z][\w-]*(?=[\s,:{.[>])/g) || []) {
		if (/^#[0-9a-fA-F]{3,8}$/.test(id)) continue;
		assert.ok(html.includes(`id="${id.slice(1)}"`) || read('app.js').includes(`'${id.slice(1)}'`) || read('app.js').includes(`id="${id.slice(1)}"`), `${id} has no element`);
	}
});

test('style.css: the terminal chrome uses --term-* tokens, not colour literals (CR-53)', () => {
	const css = read('style.css');
	const chrome = /^(\.layout-root|\.divider|\.split|\.pane|\.picker|\.drop-indicator)(?!\w)/;
	for (const [sel, body] of cssRules(css)) {
		if (!sel.split(',').some((s) => chrome.test(s.trim()))) continue;
		assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, `${sel} has a colour literal`);
	}
	assert.match(css, /--term-bg:/);
	assert.doesNotMatch(read('app.js'), /background: '#0f0f10'/, 'xterm reads --term-bg');
});

/** The source of one top-level function in a browser file, found by brace matching (enough for this code base). */
function fnSource(file, name) {
	const src = read(file);
	const at = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
	assert.ok(at >= 0, `${name} in ${file}`);
	let depth = 0;
	// The body starts at the end of the signature line (parameters may hold { } defaults).
	for (let i = src.indexOf(') {\n', at) + 2; i < src.length; i++) {
		if (src[i] === '{') depth++;
		else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
	}
	throw new Error(`unbalanced ${name}`);
}
const vm = require('vm');
/** Runs named functions from a browser file in a sandbox with the given globals; returns the sandbox. */
function sandbox(file, names, globals) {
	const ctx = vm.createContext({ ...globals });
	vm.runInContext(names.map((n) => fnSource(file, n)).join('\n') + `\n;this.__fns = { ${names.join(', ')} };`, ctx);
	return ctx;
}

test('preflight: a failed Codex writer check shows an error and never sends force (CR-42, CR-54)', async () => {
	const calls = { overlay: [], ask: 0 };
	const base = (writer) => ({
		t: (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k),
		terminalOptions: () => ({ note: 'note', label: 'label' }),
		cardByKey: () => null,
		observedUi: () => false,
		overlay: (p, text, label) => calls.overlay.push([text && text(), label && label()]),
		askDialog: async () => (calls.ask++, writer.answer),
		api: async () => {
			if (writer.fail) throw new Error('boom');
			return { writer: writer.value };
		},
	});
	const card = { key: 'k1', agent: 'codex' };
	const run = (w) => sandbox('app.js', ['preflight'], base(w)).__fns.preflight({ key: 'k1' }, card, 'resume');

	assert.equal(await run({ fail: true }), null, 'a failed check stops');
	assert.match(calls.overlay.at(-1)[0], /^pane\.writerCheckFailed:.*boom/);
	assert.equal(calls.overlay.at(-1)[1], 'pane.reconnect', 'the overlay offers Reconnect');
	assert.equal(calls.ask, 0, 'no confirm on a failed check');

	assert.deepEqual({ ...(await run({ value: null })) }, { force: false, proposed: false }, 'no writer: the server checks again (no force)');
	assert.deepEqual({ ...(await run({ value: { pid: 7 }, answer: true })) }, { force: true, proposed: false }, 'force only after the confirm');
	assert.equal(await run({ value: { pid: 7 }, answer: null }), null, 'a cancel stops');
	assert.equal(calls.overlay.at(-1)[1], 'label');

	const ctx = sandbox('app.js', ['preflight'], base({ answer: true }));
	const proposed = await ctx.__fns.preflight({ key: 'k2' }, { key: 'k2', agent: 'claude', proposedBy: { name: 'x' }, spec: {} }, 'start');
	assert.deepEqual({ ...proposed }, { force: false, proposed: true });
	assert.doesNotMatch(read('app.js'), /writerChecked|observedChecked|proposedChecked|const AGENT_LABEL = /);
});

test('openModal / closeModal: Esc closes the top modal only, Tab wraps inside, focus returns to the opener (CR-44)', () => {
	const listeners = new Set();
	const doc = {
		activeElement: null,
		addEventListener: (type, fn) => listeners.add(fn),
		removeEventListener: (type, fn) => listeners.delete(fn),
	};
	const node = (name) => {
		const n = { name, hidden: false, disabled: false, offsetParent: {}, isConnected: true, matches: () => false, focus: () => (doc.activeElement = n) };
		return n;
	};
	const modal = (name, items) => ({ name, hidden: true, querySelectorAll: () => items });
	const key = (k, shiftKey = false) => {
		const e = { key: k, shiftKey, prevented: false, preventDefault: () => (e.prevented = true), stopPropagation: () => {} };
		for (const fn of [...listeners]) fn(e);
		return e;
	};
	const { openModal, closeModal } = sandbox('app.js', ['openModal', 'closeModal'], { document: doc, modalStack: [], FOCUSABLE: '*' }).__fns;
	const opener = node('opener');
	opener.focus();
	const [a1, a2] = [node('a1'), node('a2')];
	const A = modal('A', [a1, a2]);
	openModal(A);
	assert.equal(A.hidden, false);
	a1.focus();
	key('Tab');
	assert.equal(doc.activeElement, a2);
	key('Tab');
	assert.equal(doc.activeElement, a1, 'Tab wraps to the first item');
	key('Tab', true);
	assert.equal(doc.activeElement, a2, 'Shift+Tab wraps to the last item');

	const c1 = node('c1');
	const C = modal('C', [c1]);
	let escaped = 0;
	openModal(C, { onEscape: () => (escaped++, closeModal(C)) });
	key('Escape');
	assert.equal(escaped, 1);
	assert.equal(C.hidden, true);
	assert.equal(A.hidden, false, 'Esc closes only the top modal');
	assert.equal(doc.activeElement, a2, 'focus returns to the element inside A');
	key('Escape');
	assert.equal(A.hidden, true);
	assert.equal(doc.activeElement, opener, 'focus returns to the opener');
	assert.equal(listeners.size, 0, 'no key listener stays behind');
});

test('index.html: every modal is a labelled modal dialog (CR-44)', () => {
	const html = read('index.html');
	for (const id of ['converseModal', 'newModal', 'askModal', 'logModal', 'signinModal']) {
		const at = html.indexOf(`id="${id}"`);
		const inner = html.slice(at, html.indexOf('>', html.indexOf('class="modal', at)) + 1);
		assert.match(inner, /role="dialog"/, id);
		assert.match(inner, /aria-modal="true"/, id);
		const label = /aria-labelledby="([^"]+)"/.exec(inner);
		assert.ok(label && html.includes(`id="${label[1]}"`), `${id} names its title`);
	}
	assert.doesNotMatch(read('app.js'), /\$\('#(converseModal|newModal|logModal)'\)\.hidden = (true|false)/, 'open and close through openModal / closeModal');
});

test('cards: no role=button around controls; label, diff and sub-agent chips are real buttons (CR-45)', () => {
	const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
	const { labelsHtml, diffstatHtml, subsHtml } = sandbox('app.js', ['labelsHtml', 'diffstatHtml', 'subsHtml'], {
		esc,
		lc: (x) => String(x).toLowerCase(),
		labelFilter: ['ui'],
		t: (k) => k,
		tn: (k) => k,
		view: { numbers: true },
		since: () => '1m',
		subLabel: (x) => x,
	}).__fns;
	const labels = labelsHtml({ labels: ['ui', 'api'] });
	assert.equal((labels.match(/<button type="button" class="chip label/g) || []).length, 2);
	assert.match(labels, /data-label="ui" aria-pressed="true"/);
	assert.match(labels, /data-label="api" aria-pressed="false"/);
	assert.match(diffstatHtml({ key: 'k', changes: { add: 1, del: 2, files: 3 } }), /^<button type="button" class="diffstat mono" data-changes="k"/);
	const subs = subsHtml({ key: 'k', subagents: { total: 1, done: 0, running: 1, active: [{ toolUseId: 't1', type: 'Explore', description: 'look', status: 'running', startedAt: '' }] } });
	assert.equal((subs.match(/<button type="button" class="sub(-sum)? ?sub-row"|<button type="button" class="sub-row"/g) || []).length, 2, 'each sub-agent row and the summary');
	assert.doesNotMatch(subs, /<div class="sub-row/);
	assert.doesNotMatch(fnSource('app.js', 'cardHtml'), /role="button"/);
	assert.match(fnSource('app.js', 'cardHtml'), /class="card [^`]*tabindex="0"/);
});

/** The keys of one language block in i18n.js ('ko' or 'en'). */
function i18nKeys(lang) {
	const src = read('i18n.js');
	const ko = src.indexOf('\tko: {');
	const en = src.indexOf('\ten: {');
	const block = lang === 'ko' ? src.slice(ko, en) : src.slice(en, src.indexOf('\n};', en));
	return new Set([...block.matchAll(/^\t\t'([^']+)':/gm)].map((m) => m[1]));
}

test('i18n: every server error code that reaches the UI has KO and EN text (CR-46)', () => {
	const ko = i18nKeys('ko');
	const en = i18nKeys('en');
	// MCP tool answers: agents read the server's English text; the board UI never shows these.
	const AGENT_ONLY = ['no-claim', 'peer-unsupported', 'peer-', 'not-claude', 'bad-claim', 'not-codex', 'codex-unsupported', 'codex-many', 'codex-none', 'not-on-board', 'gone', 'other-repo', 'archived', 'rate', 'blocked', 'cannot-read'];
	// The message is the tool's own output, or the UI wraps it in its own text.
	const OWN_TEXT = ['rm-refused', 'cli', 'editor-missing', 'no-auth'];
	// Codes the scan below cannot see (set from a variable).
	const EXTRA = ['parse', 'claude-not-found'];
	const files = [path.join(__dirname, '..', 'server.js'), ...['lib', 'lib/routes'].flatMap((d) => fs.readdirSync(path.join(__dirname, '..', d)).filter((f) => f.endsWith('.js')).map((f) => path.join(__dirname, '..', d, f)))];
	const found = new Set(EXTRA);
	for (const f of files) {
		const src = fs.readFileSync(f, 'utf8');
		for (const m of src.matchAll(/\bcode: '([a-z0-9-]+)'|\bfail\((?:\d+, )?'([a-z0-9-]+)'/g)) found.add(m[1] || m[2]);
	}
	const skip = new Set([...AGENT_ONLY, ...OWN_TEXT]);
	for (const code of skip) assert.ok(found.has(code), `${code} is listed here but no longer in the server: take it out`);
	const ui = [...found].filter((c) => !skip.has(c)).sort();
	assert.ok(ui.length > 50, 'the scan finds the codes');
	for (const code of ui) {
		assert.ok(ko.has(`err.${code}`), `err.${code} has Korean text`);
		assert.ok(en.has(`err.${code}`), `err.${code} has English text`);
	}
	for (const k of ko) if (k.startsWith('err.')) assert.ok(en.has(k), `${k} has English text`);
	for (const k of en) if (k.startsWith('err.')) assert.ok(ko.has(k), `${k} has Korean text`);
});

test('errText: a translation keeps the server message when the reply lacks a value it names (CR-46)', () => {
	const src = read('i18n.js');
	const ctx = vm.createContext({ LANG: 'ko' });
	vm.runInContext(`${src.slice(src.indexOf('const I18N = '), src.indexOf('\n};', src.indexOf('const I18N = ')) + 3)}\n${fnSource('i18n.js', 't')}\n${fnSource('i18n.js', 'errText')}\nthis.f = { t, errText };`, ctx);
	assert.equal(ctx.f.errText({ code: 'no-folder', error: 'Folder does not exist: /x', path: '/x' }), '폴더가 없습니다: /x');
	assert.equal(ctx.f.errText({ code: 'no-folder', error: 'the task folder does not exist' }), 'the task folder does not exist');
	assert.equal(ctx.f.errText({ code: 'off', error: 'Automations are off.' }), '자동화가 꺼져 있습니다.');
	assert.equal(ctx.f.errText({ error: 'plain' }), 'plain');
});

test('queueLabelSave: a label change on a second card does not cancel the first card\'s save (CR-51)', async () => {
	const timers = new Map();
	let next = 1;
	const saved = [];
	const ctx = sandbox('app.js', ['queueLabelSave'], {
		labelTimers: new Map(),
		labelSeq: 0,
		labelPending: null,
		drawerLabelsKey: 'a',
		drawerLabels: { set: () => {} },
		setTimeout: (fn) => (timers.set(next, fn), next++),
		clearTimeout: (id) => timers.delete(id),
		cardByKey: () => null,
		renderBoard: () => {},
		toast: () => {},
		encodeURIComponent,
		api: async (url, o) => (saved.push([url, o.body.labels]), { labels: o.body.labels }),
	});
	ctx.__fns.queueLabelSave(['x']);
	ctx.__fns.queueLabelSave(['x', 'y']); // the same card: replaces its pending save
	ctx.drawerLabelsKey = 'b';
	ctx.__fns.queueLabelSave(['z']);
	assert.equal(timers.size, 2, 'one pending save per card');
	for (const fn of timers.values()) await fn();
	assert.deepEqual(saved.sort(), [
		['/api/cards/a/labels', ['x', 'y']],
		['/api/cards/b/labels', ['z']],
	]);
});

test('arm: a two-click button disarms after ARM_MS or on blur and gets its label back (CR-48)', () => {
	let fire = null;
	const button = () => {
		const ls = new Map();
		const cls = new Set();
		return {
			textContent: 'Remove',
			dataset: {},
			isConnected: true,
			disabled: false,
			classList: { contains: (c) => cls.has(c), add: (c) => cls.add(c), toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) },
			addEventListener: (type, fn) => ls.set(type, fn),
			removeEventListener: (type) => ls.delete(type),
			blur: () => ls.get('blur') && ls.get('blur')(),
		};
	};
	const { arm } = sandbox('app.js', ['arm'], { ARM_MS: 4000, setTimeout: (fn, ms) => ((fire = fn), assert.equal(ms, 4000), 1), clearTimeout: () => {} }).__fns;
	const a = button();
	arm(a, 'Click again to remove', true);
	assert.equal(a.dataset.armed, '1');
	assert.equal(a.textContent, 'Click again to remove');
	assert.ok(a.classList.contains('danger'));
	fire();
	assert.equal(a.dataset.armed, undefined, 'the timer disarms');
	assert.equal(a.textContent, 'Remove');
	assert.ok(!a.classList.contains('danger'));

	const b = button();
	arm(b, 'Confirm');
	b.blur();
	assert.equal(b.dataset.armed, undefined, 'blur disarms');
	assert.equal(b.textContent, 'Remove');

	const c = button();
	arm(c, 'Confirm');
	c.disabled = true; // the second click runs it
	fire();
	assert.equal(c.textContent, 'Confirm', 'a running button keeps its state');
});

test('pollTick: a hidden tab skips the poll, unless notifications are on and HIDDEN_POLL_MS passed (CR-19)', () => {
	let n = 0;
	let now = 100000;
	let out = true;
	const ctx = sandbox('app.js', ['pollTick'], { document: { hidden: false }, notifyOn: false, lastPoll: 0, HIDDEN_POLL_MS: 30000, refresh: () => n++, Date: { now: () => now }, signedOut: () => out });
	ctx.__fns.pollTick();
	assert.equal(n, 0, 'signed out: no poll (UX24)');
	out = false;
	ctx.__fns.pollTick();
	assert.equal(n, 1, 'a visible tab polls');
	ctx.document.hidden = true;
	ctx.__fns.pollTick();
	assert.equal(n, 1, 'a hidden tab does not');
	ctx.notifyOn = true;
	now += 4000;
	ctx.__fns.pollTick();
	assert.equal(n, 1, 'with notifications: not before HIDDEN_POLL_MS');
	now += 30000;
	ctx.__fns.pollTick();
	assert.equal(n, 2, 'with notifications: once per HIDDEN_POLL_MS');
	assert.match(read('app.js'), /addEventListener\('visibilitychange', \(\) => document\.hidden \|\| signedOut\(\) \|\| refresh\(\)\)/, 'a tab that shows again refreshes at once');
});

test('loadChangesPane: "last turn" reloads on a moved card, else at most every TURN_PANE_IDLE_MS (CR-18)', async () => {
	let now = 100000;
	const calls = [];
	const card = { key: 'k1', updatedAt: 'u1' };
	const ctx = sandbox('app.js', ['loadChangesPane'], {
		CHANGE_MODES: ['turn', 'uncommitted', 'branch'],
		CHANGES_PANE_TTL: 4000,
		TURN_PANE_IDLE_MS: 15000,
		Date: { now: () => now },
		cardByKey: () => card,
		drawChangesPane: () => {},
		encodeURIComponent,
		api: async (url) => (calls.push(url), url.includes('/changes') ? { repo: '/r', repos: [], files: [] } : {}),
	});
	const p = { key: 'k1', mode: 'turn' };
	await ctx.__fns.loadChangesPane(p, true);
	assert.equal(calls.length, 1);
	now += 5000;
	await ctx.__fns.loadChangesPane(p);
	assert.equal(calls.length, 1, 'the card did not move: no reload after CHANGES_PANE_TTL');
	card.updatedAt = 'u2';
	await ctx.__fns.loadChangesPane(p);
	assert.equal(calls.length, 2, 'the card moved: reload');
	now += 15000;
	await ctx.__fns.loadChangesPane(p);
	assert.equal(calls.length, 3, 'still: one reload per TURN_PANE_IDLE_MS');
});

test('reviewAction: the main button answers while a question, approval or first message waits, else marks results (UX1)', () => {
	const { reviewAction } = sandbox('app.js', ['reviewAction'], {}).__fns;
	const card = (column, ...kinds) => ({ column, needs: kinds.map((kind) => ({ kind, text: 'x' })) });
	assert.equal(reviewAction(null), null);
	assert.equal(reviewAction(card('idle')), null, 'not in review');
	assert.equal(reviewAction(card('needs')), null, 'no item left');
	assert.equal(reviewAction(card('working', 'result')), null, 'a working card has no review button');
	assert.equal(reviewAction(card('needs', 'result', 'result')), 'done', 'results only: Mark reviewed');
	for (const kind of ['ask', 'question', 'needs-input', 'needs', 'blocked', 'approval', 'contact', 'automation'])
		assert.equal(reviewAction(card('needs', 'result', kind)), 'answer', `${kind}: Answer, never a silent close`);
	assert.match(fnSource('app.js', 'reviewMain'), /openReviewItem\(key\)[\s\S]*markDone\(key\)/);
	assert.match(read('app.js'), /a === 'done'\) reviewMain\(p\.key\)/, 'the pane button goes through reviewMain');
	assert.match(read('office.js'), /reviewMain\(c\.key\)/, 'office R goes through reviewMain');
});

/** The real I18N table with t and tn in one language, for tests that check the words a user reads. */
function i18nFns(lang) {
	const src = read('i18n.js');
	const ctx = vm.createContext({ LANG: lang });
	vm.runInContext(`${src.slice(src.indexOf('const I18N = '), src.indexOf('\n};', src.indexOf('const I18N = ')) + 3)}\n${fnSource('i18n.js', 't')}\nthis.I18N = I18N; this.t = t;`, ctx);
	const t = ctx.t;
	const tn = (key, n, vars) => t(n === 1 && ctx.I18N[lang][key + '.one'] ? key + '.one' : key, { n, ...vars });
	return { t, tn, I18N: ctx.I18N };
}

test('top bar: the chip counts cards in review, the button counts items, each with its own words (UX2)', () => {
	const esc = (s) => String(s);
	const cards = [{ column: 'needs' }, { column: 'needs' }, { column: 'working' }, { column: 'idle' }];
	for (const [lang, two, one] of [
		['ko', '검토 카드 2', '검토 카드 1'],
		['en', '2 cards in review', '1 card in review'],
	]) {
		const { t, tn } = i18nFns(lang);
		const { topCountsHtml } = sandbox('app.js', ['topCountsHtml'], { t, tn, esc }).__fns;
		assert.match(topCountsHtml(cards), new RegExp(`>${two}<`));
		assert.match(topCountsHtml(cards.slice(1)), new RegExp(`>${one}<`));
		assert.notEqual(t('top.inbox'), t('col.needs'), 'the button names items, not the column');
		assert.match(t('office.countWaiting', { n: 3 }), lang === 'ko' ? /^검토 3$/ : /^In Review 3$/);
	}
});

test('i18n KO: Backlog is "할 일", Idle stays "유휴" (Gini); no KO string uses the Backlog "대기" (UX3)', () => {
	const { t } = i18nFns('ko');
	assert.equal(t('col.backlog'), '할 일');
	assert.equal(t('col.idle'), '유휴');
	assert.equal(t('newTask.backlog'), '할 일에 추가');
	const { I18N } = i18nFns('ko');
	for (const [k, v] of Object.entries(I18N.ko)) {
		assert.doesNotMatch(v, /쉬는 중|대기열/, k);
		assert.doesNotMatch(v, /^대기$/, k);
	}
	assert.doesNotMatch(read('index.html'), /대기열/);
});

test('Save as template: one dialog with labelled fields, Update for a chosen template, the goal only when ticked (T2, UX4)', () => {
	const src = read('app.js');
	const at = src.indexOf("$('#btnSaveTpl').addEventListener");
	const handler = src.slice(at, src.indexOf('\n});', at));
	assert.equal((handler.match(/askDialog\(/g) || []).length, 1, 'one dialog');
	assert.match(handler, /fields: \[/);
	assert.match(handler, /tpl\.saveUpdate/);
	assert.match(handler, /checks\.goal \? f\.goal\.value/);
	assert.match(handler, /method: update \? 'PUT' : 'POST'/);
	assert.match(read('index.html'), /<label class="ask-label" id="askLabel"/, 'askDialog shows its label');
	for (const lang of ['ko', 'en']) for (const k of ['tpl.saveName', 'tpl.savePurpose', 'tpl.saveNew', 'tpl.saveUpdate', 'tpl.saveGoal', 'tpl.updated']) assert.ok(i18nFns(lang).I18N[lang][k], `${lang} ${k}`);
});

test('templateSummary: one line with agent, mode, labels, check and reviewer (T3, UX19)', () => {
	const AGENT_LABELS = { claude: 'Claude', codex: 'Codex' };
	const make = (lang) => sandbox('app.js', ['templateSummary'], { t: i18nFns(lang).t, agentLabel: (id) => AGENT_LABELS[id] || id }).__fns.templateSummary;
	const tpl = { agent: 'claude', readOnly: false, labels: ['ui'], automation: { check: 'npm test\nnpm run lint', review: 'codex' } };
	assert.equal(make('ko')(tpl), 'Claude · 편집 · 라벨: ui · 검사: npm test · 리뷰: Codex');
	assert.equal(make('en')(tpl), 'Claude · Edit · Labels: ui · Check: npm test · Review: Codex');
	assert.equal(make('en')({ agent: null, readOnly: true, labels: [], automation: null }), 'Read-only');
	assert.equal(make('en')({ agent: null, readOnly: null, labels: [], automation: null }), '', 'a template that sets none of these shows no line');
	assert.match(make('en')({ automation: { check: 'x'.repeat(60) } }), /^Check: x{39}…$/);
	assert.match(fnSource('app.js', 'renderTemplates'), /templateSummary\(x\)/, 'the Settings list shows it too');
});

test('In Review items: three types, and the approval sentence comes from the tool name (UX5, UX6)', () => {
	const src = read('app.js');
	const map = new Function(`${src.match(/^const NEED_TYPE = .*$/m)[0]}; return NEED_TYPE;`)();
	assert.deepEqual([...new Set(Object.values(map))].sort(), ['permission', 'question', 'result']);
	for (const lang of ['ko', 'en']) {
		const { t, I18N } = i18nFns(lang);
		for (const type of ['question', 'permission', 'result']) assert.ok(I18N[lang]['need.' + type], `${lang} need.${type}`);
		const { needText } = sandbox('app.js', ['needText'], { t }).__fns;
		assert.equal(needText({ kind: 'approval', text: 'Bash', tool: 'Bash' }), t('need.approvalText', { tool: 'Bash' }));
		assert.match(needText({ kind: 'approval', text: 'Bash', tool: 'Bash' }), /Bash/);
		assert.equal(needText({ kind: 'approval', text: '?', tool: null }), t('need.approvalAny'));
		assert.equal(needText({ kind: 'ask', text: 'Deploy?' }), 'Deploy?');
	}
	assert.doesNotMatch(read('i18n.js'), /'state\.need\./, 'the six old item names are gone');
	assert.match(src, /data-changes-of=/, 'a result offers View changes (UX7)');
});

test('Korean text breaks between words, and the page language follows the UI language (UX9)', () => {
	const css = read('style.css');
	const rule = cssRules(css).find(([sel]) => sel.includes('html:lang(ko) body'));
	assert.ok(rule, 'a KO rule');
	assert.match(rule[1], /word-break: keep-all/);
	assert.match(cssRules(css).find(([sel]) => sel === '.seg-btn')[1], /white-space: nowrap/);
	assert.match(fnSource('i18n.js', 'setLang'), /document\.documentElement\.lang = lang/);
});

test('changesMinWidth: a Changes pane keeps 320 px, also inside nested row splits (UX10)', () => {
	const kinds = { t1: 'card', t2: 'card', t3: 'card', c: 'changes' };
	const panes = new Map(Object.entries(kinds).map(([id, kind]) => [id, { kind }]));
	const { changesMinWidth } = sandbox('app.js', ['changesMinWidth'], { panes, CHANGES_MIN_W: 320 }).__fns;
	const leaf = (id) => ({ t: 'pane', id });
	const row = (a, b) => ({ t: 'split', dir: 'row', a, b });
	assert.equal(changesMinWidth(leaf('t1')), 0);
	assert.equal(changesMinWidth(leaf('c')), 320);
	assert.equal(changesMinWidth(row(leaf('t3'), leaf('c'))), 384, 'the terminal beside it keeps 60 px');
	assert.equal(changesMinWidth(row(leaf('t1'), row(leaf('t2'), leaf('t3')))), 0, 'terminals only: no minimum');
	assert.equal(changesMinWidth({ t: 'split', dir: 'col', a: leaf('t1'), b: leaf('c') }), 320);
});

test('narrow top bar: Agents, Messages and Shortcuts move into ⋯ at 1240 px and below; the board edges get a shadow token (UX11)', () => {
	const css = read('style.css');
	assert.match(css, /@media \(max-width: 1240px\) \{\s*\.narrow-only \{\s*display: flex;\s*\}\s*#btnAgents,\s*#btnComms,\s*#btnHelp \{\s*display: none;/);
	assert.match(css, /\.topbar #filter \{[^}]*flex: 1 1 120px;[^}]*max-width: 220px;/, 'the search field starts small: a wrapping row wraps before it shrinks');
	const html = read('index.html');
	assert.match(html, /id="moreAgents"/);
	assert.match(html, /id="moreComms"/);
	assert.match(html, /id="moreHelp"/);
	assert.match(css, /--edge-shadow:[^;]+;[\s\S]*prefers-color-scheme: dark[\s\S]*--edge-shadow:/, 'light and dark values');
	assert.match(fnSource('app.js', 'syncBoardEdges'), /scrollLeft/);
});

test('valueLabel: task and session status words read in the UI language; unknown words stay (UX12)', () => {
	for (const [lang, want] of [
		['ko', ['완료', '하는 중', '할 일', '작업 중', '바쁨']],
		['en', ['Done', 'In progress', 'To do', 'Working', 'Busy']],
	]) {
		const { t, I18N } = i18nFns(lang);
		const { valueLabel } = sandbox('app.js', ['valueLabel'], { t, I18N }).__fns;
		assert.deepEqual(['completed', 'in_progress', 'pending', 'working', 'busy'].map(valueLabel), want);
		assert.equal(valueLabel('weird_state'), 'weird_state');
		assert.match(t('drawer.subJob', { id: 'job1' }), /job1/);
	}
	assert.doesNotMatch(read('app.js'), /`job \$\{c\.jobId\}`|`session \$\{c\.sessionId/, 'the drawer header is translated');
});

test('setOffline: the board goes inert, New task is off, the title loses its count; a network error reads as offline (UX13)', () => {
	const els = Object.fromEntries(['board', 'office', 'drawer', 'inboxList', 'btnNew'].map((id) => [id, { id, inert: false, disabled: false }]));
	const cls = new Set();
	const document = { title: '(3) Kanbash', body: { classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) } } };
	const { setOffline } = sandbox('app.js', ['setOffline'], { document, POPOUT: false, $: (s) => els[s.slice(1)] }).__fns;
	setOffline(true);
	assert.ok(cls.has('offline'));
	assert.ok(['board', 'office', 'drawer', 'inboxList'].every((id) => els[id].inert));
	assert.equal(els.btnNew.disabled, true);
	assert.equal(document.title, 'Kanbash');
	setOffline(false);
	assert.ok(!cls.has('offline') && !els.board.inert && !els.btnNew.disabled);
	assert.match(fnSource('app.js', 'api'), /catch \{[\s\S]*t\('err\.offline'\)/);
	for (const lang of ['ko', 'en']) assert.match(i18nFns(lang).t('top.errConn', { time: '10:00' }), /npm run service:restart[\s\S]*10:00$/);
});

test('i18n KO: one word for editing, plain terms for transcript and snapshots (UX14)', () => {
	const { I18N } = i18nFns('ko');
	for (const [k, v] of Object.entries(I18N.ko)) assert.doesNotMatch(v, /고치기|고친|고치지|고치세요|트랜스크립트|기준점/, k);
	assert.equal(I18N.ko['tplset.edit'], '편집');
	assert.equal(I18N.ko['changes.uncommitted'], '커밋 전 변경');
	assert.equal(I18N.ko['snap.clear'], '스냅샷 비우기');
	assert.match(I18N.ko['newTask.worktree'], /worktree/, 'worktree terms stay (Gini, 2026-12-10)');
});

test('muted text (--fg-3) reaches 4.5:1 on every surface, light and dark (UX16)', () => {
	const css = read('style.css');
	const lum = (h) => {
		const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
		return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
	};
	const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
	const dark = css.indexOf('@media (prefers-color-scheme: dark)');
	for (const block of [css.slice(0, dark), css.slice(dark)]) {
		const v = (name) => block.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))[1];
		for (const bg of ['bg', 'surface', 'surface-2']) assert.ok(ratio(v('fg-3'), v(bg)) >= 4.5, `--fg-3 on --${bg}: ${ratio(v('fg-3'), v(bg)).toFixed(2)}`);
	}
});

test('side panels: Esc or ✕ returns the focus to the opener; R opens In Review (UX17)', () => {
	const doc = { activeElement: null, body: { name: 'body' } };
	const el = (name, parent) => {
		const n = { name, hidden: false, isConnected: true, offsetParent: {}, attrs: {}, setAttribute: (k, v) => (n.attrs[k] = v), focus: () => (doc.activeElement = n), contains: (x) => x === n || (x && x.parent === n) };
		n.parent = parent;
		return n;
	};
	const inbox = el('inbox');
	const inside = el('answer', inbox);
	const btnInbox = el('btnInbox');
	const card = el('card');
	const els = { inbox, btnInbox, btnMore: el('btnMore') };
	const ctx = sandbox('app.js', ['closePanelSide'], { document: doc, $: (s) => els[s.slice(1)], panelOpener: new Map([['inbox', card]]), PANEL_BUTTON: { inbox: 'btnInbox' } });
	inside.focus();
	ctx.__fns.closePanelSide('inbox');
	assert.equal(inbox.hidden, true);
	assert.equal(doc.activeElement, card, 'back to the card that opened it');
	inbox.hidden = false;
	card.isConnected = false; // the board re-rendered
	inside.focus();
	ctx.__fns.closePanelSide('inbox');
	assert.equal(doc.activeElement, btnInbox, 'else the top bar button');
	assert.match(read('app.js'), /\['\/', 'n', 'j', 'k', 'r'/);
	assert.match(fnSource('app.js', 'renderHelp'), /row\('r', 'help\.inbox'\)/, 'the help lists R');
});

test('drawer tabs are a tablist: tabs control their panels, one is selected, arrows move (UX18)', () => {
	const html = read('index.html');
	assert.match(html, /id="dTabs" role="tablist"/);
	for (const tab of ['overview', 'spec', 'agents', 'timeline', 'changes']) {
		assert.match(html, new RegExp(`role="tab" id="tabbtn-${tab}" aria-controls="tab-${tab}" aria-selected="(true|false)"`));
		assert.match(html, new RegExp(`id="tab-${tab}" role="tabpanel" aria-labelledby="tabbtn-${tab}"`));
	}
	assert.match(fnSource('app.js', 'showTab'), /aria-selected', String\(on\)[\s\S]*tabIndex = on \? 0 : -1/);
	assert.match(read('app.js'), /\{ ArrowRight: at \+ 1, ArrowLeft: at - 1, Home: 0, End: tabs\.length - 1 \}/);
});

test('inboxWhere: repository and branch, not the full path (UX20)', () => {
	const cards = { a: { repoName: 'kanbash', branch: 'fix/ux' }, b: { branch: 'HEAD' } };
	const { inboxWhere } = sandbox('app.js', ['inboxWhere'], { cardByKey: (k) => cards[k] || null, base: (p) => p.split('/').pop() }).__fns;
	assert.equal(inboxWhere({ key: 'a', cwd: '/Users/x/dev/kanbash' }), 'kanbash · fix/ux');
	assert.equal(inboxWhere({ key: 'b', cwd: '/Users/x/dev/other' }), 'other');
	assert.equal(inboxWhere({ key: 'gone', cwd: '/Users/x/dev/third' }), 'third');
	assert.match(read('app.js'), /class="muted small mono inbox-where" title="\$\{esc\(short\(i\.cwd\)\)\}"/, 'full path in the tooltip');
});

test('board cards: no chip repeats the column; Done cards do not say "ended" (UX22)', () => {
	const { boardStateChip } = sandbox('app.js', ['boardStateChip', 'stateChip'], { t: (k) => k, esc: (s) => s }).__fns;
	for (const column of ['working', 'needs', 'done', 'idle', 'backlog']) assert.equal(boardStateChip({ column }), '', column);
	assert.match(boardStateChip({ column: 'needs', failed: 'boom' }), /state\.failed/);
	assert.match(boardStateChip({ column: 'working', state: 'starting' }), /state\.starting/);
	assert.match(fnSource('app.js', 'cardHtml'), /\$\{boardStateChip\(c\)\}/);
	assert.match(fnSource('app.js', 'cardHtml'), /c\.live === false && c\.kind !== 'board' && c\.column !== 'done'/);
});

test('search with no match: one message with the query and a Clear search button (UX23)', () => {
	for (const [lang, want, btn] of [
		['ko', "'xyz'와 맞는 카드가 없습니다.", '검색 지우기'],
		['en', "No cards match 'xyz'.", 'Clear search'],
	]) {
		const { t } = i18nFns(lang);
		const { searchEmptyHtml } = sandbox('app.js', ['searchEmptyHtml'], { t, esc: (s) => String(s).replace(/</g, '&lt;') }).__fns;
		const html = searchEmptyHtml('xyz');
		assert.ok(html.includes(want), lang);
		assert.ok(html.includes(`data-clear-search>${btn}<`), lang);
		assert.match(html, /role="status"/);
	}
	assert.match(fnSource('app.js', 'renderBoard'), /q && !cards\.length \? searchEmptyHtml\(q\)/);
});

test('sign-in: a link that failed says it expired; signed out, the board stops polling (UX24)', () => {
	const { signinBodyKey } = sandbox('app.js', ['signinBodyKey'], {}).__fns;
	assert.equal(signinBodyKey('a-used-code'), 'signin.expired');
	assert.equal(signinBodyKey(null), 'signin.body');
	assert.equal(signinBodyKey(''), 'signin.body');
	assert.match(i18nFns('ko').t('signin.expired'), /^로그인 링크가 만료되었거나 이미 쓰였습니다\. Kanbash 폴더에서 <code>npm run url<\/code>을 실행해 새 링크를 여세요\.$/);
	assert.match(i18nFns('en').t('signin.expired'), /^This sign-in link expired or was already used\. Run <code>npm run url<\/code> in the Kanbash folder and open the new link\.$/);
	assert.match(fnSource('app.js', 'pollTick'), /if \(signedOut\(\)\) return;/);
	assert.match(read('app.js'), /showSignIn\(true, signinBodyKey\(code \|\| token\)\)/);
	// Browser check: the first 401 replaced the expired text; signed out without a key, api() sends nothing.
	let shown = 0;
	const { keyRefused } = sandbox('app.js', ['keyRefused'], { KEY_ITEM: 'k', signKey: () => '', localStorage: { removeItem() {} }, signedOut: () => true, showSignIn: () => shown++ }).__fns;
	keyRefused('');
	assert.equal(shown, 0, 'a screen already up keeps its reason');
	assert.match(fnSource('app.js', 'api'), /if \(!\(await signedIn\) && !signKey\(\)\) throw/);
});

test('small gaps: ? opens the shortcuts; a bad model name marks the model field (UX25)', () => {
	assert.match(read('app.js'), /\['\/', 'n', 'j', 'k', 'r', '\?'\]/);
	assert.match(fnSource('app.js', 'renderHelp'), /row\('\?', 'help\.showHelp'\)/);
	const f = { attrs: {}, setAttribute: (k, v) => (f.attrs[k] = v), focus: () => (f.focused = true) };
	const els = { '#newForm': { model: f }, '#modelError': { textContent: '' }, '#newAdv': { open: false } };
	const { markModelError } = sandbox('app.js', ['markModelError'], { $: (s) => els[s] }).__fns;
	markModelError('Model name: 1 to 60 characters');
	assert.equal(f.attrs['aria-invalid'], 'true');
	assert.equal(els['#modelError'].textContent, 'Model name: 1 to 60 characters');
	assert.equal(els['#newAdv'].open, true, 'the field is in the closed Advanced section');
	assert.ok(f.focused);
	markModelError('');
	assert.equal(f.attrs['aria-invalid'], 'false');
	assert.match(read('index.html'), /name="model"[^>]*aria-describedby="modelError"/);
	assert.match(read('app.js'), /err\.data\.code === 'bad-model'\) markModelError\(err\.message\)/);
	assert.doesNotMatch(read('../README.md'), /KO \/ EN switch in the top bar|switch with KO \/ EN in the top bar\./);
});

test('task edit: the dialog starts from the card and sends only what changed (feature U)', () => {
	const ctx = sandbox('app.js', ['editable', 'cardEditValues', 'editPatch'], {
		short: (p) => String(p || '').replace('/home/u', '~'),
		TPL_LISTS: ['dos', 'donts', 'done', 'verify'],
	});
	const { editable, cardEditValues, editPatch } = ctx.__fns;
	const card = {
		key: 'card:1',
		kind: 'board',
		name: 'Fix login',
		cwd: '/home/u/app',
		labels: ['web'],
		spec: { goal: 'G', dos: ['a', 'b'], donts: [], done: ['ok'], verify: [] },
		options: { agent: 'claude', readOnly: true, permissionMode: 'plan', model: 'haiku', worktree: false, base: null, submodules: true, findRepo: false, templateId: 't1' },
	};
	assert.equal(editable(card), true);
	assert.equal(editable({ ...card, jobId: 'j' }), false);
	assert.equal(editable({ ...card, hosted: { name: 'h' } }), false);
	assert.equal(editable({ ...card, kind: 'background' }), false);

	const before = cardEditValues(card);
	assert.equal(JSON.stringify(before), JSON.stringify({ title: 'Fix login', findRepo: false, cwd: '~/app', agent: 'claude', labels: ['web'], goal: 'G', done: 'ok', dos: 'a\nb', donts: '', verify: '', readOnly: true, worktree: false, base: '', submodules: true, permissionMode: '', model: 'haiku' }), 'the default plan mode shows as "default"');
	assert.equal(cardEditValues({ ...card, options: { ...card.options, readOnly: false, permissionMode: 'plan' } }).permissionMode, 'plan', 'a chosen mode shows');

	const same = { ...before, dos: 'a \n\nb\n', labels: ['web'] };
	assert.equal(JSON.stringify(editPatch(before, same)), '{}', 'blank lines and spaces are no change');
	const changed = editPatch(before, { ...before, title: 'Fix the login', agent: 'codex', labels: ['web', 'auth'], goal: 'G2', readOnly: false, worktree: true, base: 'dev', model: '' });
	assert.equal(JSON.stringify(changed), JSON.stringify({ title: 'Fix the login', agent: 'codex', labels: ['web', 'auth'], goal: 'G2', readOnly: false, worktree: true, base: 'dev', model: null }));
	// "Repository unknown" sends no folder; leaving it sends the folder.
	assert.equal(JSON.stringify(editPatch(before, { ...before, findRepo: true, cwd: '' })), JSON.stringify({ findRepo: true }));
	const found = { ...before, findRepo: true, cwd: '' };
	assert.equal(JSON.stringify(editPatch(found, { ...found, findRepo: false, cwd: '~/app' })), JSON.stringify({ findRepo: false, cwd: '~/app' }));
	// Without a worktree, submodules are not sent.
	assert.equal(JSON.stringify(editPatch(before, { ...before, submodules: false })), '{}');
});

test('theme: the setting maps to data-theme; isDark honours the setting and the OS (UX25)', () => {
	const stored = { value: null };
	const globals = { THEMES: ['system', 'light', 'dark'], darkOs: { matches: false }, localStorage: { getItem: () => stored.value } };
	const { themeSetting, themeAttr, isDark } = sandbox('theme.js', ['themeSetting', 'themeAttr', 'isDark'], globals).__fns;
	for (const [v, want] of [[null, 'system'], ['light', 'light'], ['dark', 'dark'], ['system', 'system'], ['purple', 'system']]) {
		stored.value = v;
		assert.equal(themeSetting(), want, `cb_theme ${v}`);
	}
	assert.equal(themeAttr('system'), null, 'System sets no data-theme: the OS decides');
	assert.equal(themeAttr('light'), 'light');
	assert.equal(themeAttr('dark'), 'dark');
	for (const [setting, os, want] of [
		['system', false, false],
		['system', true, true],
		['light', false, false],
		['light', true, false],
		['dark', false, true],
		['dark', true, true],
	])
		assert.equal(isDark(setting, os), want, `${setting} on a ${os ? 'dark' : 'light'} OS`);
	stored.value = 'dark';
	assert.equal(isDark(), true, 'no arguments: the stored setting and the OS now');
	stored.value = null;
	globals.darkOs.matches = true;
	assert.equal(isDark(), true);
});

test('theme: applyTheme sets data-theme, the browser bar colour and the pressed button (UX25)', () => {
	const attrs = {};
	const root = { setAttribute: (k, v) => (attrs[k] = v), removeAttribute: (k) => delete attrs[k] };
	const node = (extra = {}) => {
		const n = { ...extra, setAttribute: (k, v) => (n[k] = v) };
		return n;
	};
	const metas = [node(), node()];
	const btns = ['system', 'light', 'dark'].map((c) => node({ dataset: { themeChoice: c } }));
	const stored = { value: 'dark' };
	const { applyTheme } = sandbox('theme.js', ['themeSetting', 'themeAttr', 'applyTheme'], {
		THEMES: ['system', 'light', 'dark'],
		localStorage: { getItem: () => stored.value },
		document: { documentElement: root, querySelectorAll: (s) => (s.startsWith('meta') ? metas : btns) },
		getComputedStyle: () => ({ getPropertyValue: () => (attrs['data-theme'] === 'dark' ? ' #111113' : ' #f6f6f5') }),
	}).__fns;
	applyTheme();
	assert.equal(attrs['data-theme'], 'dark');
	assert.deepEqual(metas.map((m) => m.content), ['#111113', '#111113'], 'both theme-color tags take the page colour');
	assert.deepEqual(btns.map((b) => b['aria-pressed']), ['false', 'false', 'true']);
	stored.value = 'system';
	applyTheme();
	assert.equal('data-theme' in attrs, false, 'System removes the attribute');
	assert.deepEqual(btns.map((b) => b['aria-pressed']), ['true', 'false', 'false']);
});

test('theme: style.css applies the dark tokens under data-theme="dark" and under a dark OS unless Light is set (UX25)', () => {
	const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
	const tokens = (re) => {
		const m = css.match(re);
		assert.ok(m, String(re));
		return m[1]
			.split(';')
			.map((d) => d.trim())
			.filter(Boolean);
	};
	const explicit = tokens(/\n:root\[data-theme='dark'\] \{([^}]*)\}/);
	const os = tokens(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme='light'\]\) \{([^}]*)\}\s*\}/);
	assert.deepEqual(os, explicit, 'the two copies of the dark tokens stay equal');
	assert.ok(explicit.includes('--bg: #111113') && explicit.includes('--edge-shadow: rgba(0, 0, 0, 0.5)'));
	assert.equal(css.match(/prefers-color-scheme: dark/g).length, 1, 'one OS rule only');
});

test('theme: loaded before the first paint; Settings and ⋯ offer System, Light and Dark; everything redraws on change (UX25)', () => {
	const html = read('index.html');
	const head = html.slice(0, html.indexOf('</head>'));
	assert.ok(head.indexOf('<script src="/theme.js">') > head.indexOf('href="/style.css"'), 'theme.js runs in <head>, after style.css');
	const choices = html.match(/data-theme-choice="(system|light|dark)"/g);
	assert.equal(choices.length, 6, 'three choices in Settings → General and three in ⋯');
	assert.match(html, /<section data-group="general" data-sec="theme">/);
	const { I18N } = i18nFns('en');
	for (const k of ['settings.theme', 'theme.system', 'theme.light', 'theme.dark', 'theme.help']) assert.ok(I18N.ko[k] && I18N.en[k], k);
	assert.equal(I18N.ko['theme.dark'], '다크');
	const office = read('office.js');
	assert.doesNotMatch(office, /prefers-color-scheme/, 'the office reads isDark(), which honours the setting');
	assert.match(office, /dark: isDark\(\)/);
	assert.match(office, /addEventListener\('themechange', \(\) => shown && update\(visibleCards\(\)\)\)/);
	assert.match(read('app.js'), /addEventListener\('themechange', \(\) => \{\s*for \(const p of panes\.values\(\)\) if \(p\.term\) p\.term\.options\.theme = termTheme\(\);/);
	assert.match(read('../lib/routes/static.js'), /'\/theme\.js'/);
	assert.match(read('../docs/reference.md'), /\*\*Theme\*\*: System, Light or Dark/);
});
