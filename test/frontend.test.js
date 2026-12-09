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
	for (let i = src.indexOf('{', at); i < src.length; i++) {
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
