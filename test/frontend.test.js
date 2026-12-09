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
