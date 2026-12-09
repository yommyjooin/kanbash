'use strict';
// Terminal links (TL): detection in public/term-links.js (run in a sandbox) and the POST /api/open route.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { tmp, startBoard } = require('./helpers');
const editor = require('../lib/editor');

/** public/term-links.js in a sandbox; returns { tl, calls }. */
function load({ mac = true, api } = {}) {
	const calls = { open: [], api: [], toast: [] };
	const ctx = vm.createContext({
		IS_MAC: mac,
		URL,
		t: (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k),
		toast: (s) => calls.toast.push(s),
		api: api || (async (p, o) => (calls.api.push([p, o.body]), { ok: true })),
		window: { addEventListener() {}, open: (...a) => calls.open.push(a) },
	});
	vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'term-links.js'), 'utf8') + '\n;this.__tl = termLinks;', ctx);
	return { tl: ctx.__tl, calls };
}

/** A sandbox value as a plain value of this realm (deepStrictEqual compares prototypes). */
const plain = (x) => JSON.parse(JSON.stringify(x));

/** Links of one line as [kind, linked text, path or url, line, col]. */
const links = (tl, text) => [...tl.findLinks(text)].map((l) => [l.kind, text.slice(l.start, l.end), l.url || l.path, l.line, l.col]);

test('findLinks: URLs, paths, :line:col, trailing punctuation and no false positives', () => {
	const { tl } = load();
	const cases = [
		['see https://example.com/a.b, then', [['url', 'https://example.com/a.b', 'https://example.com/a.b', undefined, undefined]]],
		['(https://x.io/p_(1)) and https://x.io/q).', [['url', 'https://x.io/p_(1)', 'https://x.io/p_(1)', undefined, undefined], ['url', 'https://x.io/q', 'https://x.io/q', undefined, undefined]]],
		['[docs](https://a.dev/x?y=1#z)', [['url', 'https://a.dev/x?y=1#z', 'https://a.dev/x?y=1#z', undefined, undefined]]],
		['"https://q.com/" said', [['url', 'https://q.com/', 'https://q.com/', undefined, undefined]]],
		['ftp://x.com/a and javascript:alert(1) and file:///etc/passwd', []],
		['./README.md:3 and /tmp', [['path', './README.md:3', './README.md', 3, undefined], ['path', '/tmp', '/tmp', undefined, undefined]]],
		['edit src/lib/a.ts:12:5.', [['path', 'src/lib/a.ts:12:5', 'src/lib/a.ts', 12, 5]]],
		['~/notes/todo.md, ../x/y.js;', [['path', '~/notes/todo.md', '~/notes/todo.md', undefined, undefined], ['path', '../x/y.js', '../x/y.js', undefined, undefined]]],
		['Updated package.json.', [['path', 'package.json', 'package.json', undefined, undefined]]],
		['at **server.js:40**', [['path', 'server.js:40', 'server.js', 40, undefined]]],
		['read @lib/editor.js', [['path', 'lib/editor.js', 'lib/editor.js', undefined, undefined]]],
		['src/app.ts에서 고쳤습니다', [['path', 'src/app.ts', 'src/app.ts', undefined, undefined]]],
		['C:\\Users\\me\\a.txt:7', [['path', 'C:\\Users\\me\\a.txt:7', 'C:\\Users\\me\\a.txt', 7, undefined]]],
		['at 12:30 on 12/10 it was 1/2 done, e.g. fine: v1.2.3', []],
		['plain words only. Done! // comment', []],
		['localhost:4777 is up', []],
		['open src/routes/(app)/[id]/+page.svelte:4 now', [['path', 'src/routes/(app)/[id]/+page.svelte:4', 'src/routes/(app)/[id]/+page.svelte', 4, undefined]]],
		['(see src/a.ts:3) or [lib/b.js]', [['path', 'src/a.ts:3', 'src/a.ts', 3, undefined], ['path', 'lib/b.js', 'lib/b.js', undefined, undefined]]],
		['src/a.ts:3에서.', [['path', 'src/a.ts:3', 'src/a.ts', 3, undefined]]],
	];
	for (const [text, want] of cases) assert.deepEqual(links(tl, text), want, text);
});

/** A fake xterm buffer: rows of [text, wrapped]; a two-cell character is given as 'X\0' in the row text. */
function fakeBuffer(rows) {
	const lines = rows.map(([s, isWrapped]) => {
		const cells = [];
		for (const ch of s) {
			if (ch === '\0') cells.push({ getChars: () => '', getWidth: () => 0 });
			else cells.push({ getChars: () => ch, getWidth: () => (/[\uac00-\ud7af]/.test(ch) ? 2 : 1) });
		}
		return { isWrapped, length: cells.length, getCell: (x) => cells[x] };
	});
	return { length: lines.length, getLine: (y) => lines[y] };
}

test('attach: link ranges across a soft wrap and after wide characters; only the modifier-click opens', async () => {
	const { tl, calls } = load();
	let provider;
	const term = { element: {}, options: {}, buffer: { active: fakeBuffer([['한\0 https://exa', false], ['mple.com/x ./a.md:2', true]]) }, registerLinkProvider: (p) => (provider = p) };
	tl.attach(term, { key: 'card:1', cwd: '/w' });
	const got = await new Promise((r) => provider.provideLinks(2, r));
	assert.deepEqual(
		plain([...got].map((l) => [l.text, l.range])),
		[
			['https://example.com/x', { start: { x: 4, y: 1 }, end: { x: 10, y: 2 } }],
			['./a.md:2', { start: { x: 12, y: 2 }, end: { x: 19, y: 2 } }],
		],
	);
	assert.deepEqual(plain(got[0].decorations), { underline: false, pointerCursor: false }, 'no cue without the modifier');
	got[0].activate({ metaKey: false });
	got[1].activate({ metaKey: false });
	assert.equal(calls.open.length + calls.api.length, 0, 'a plain click opens nothing');
	got[0].activate({ metaKey: true });
	assert.deepEqual(plain(calls.open), [['https://example.com/x', '_blank', 'noopener,noreferrer']]);
	got[1].activate({ metaKey: true });
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(plain(calls.api), [['/api/open', { path: './a.md', line: 2, key: 'card:1' }]]);
	got[0].hover({});
	assert.equal(term.element.title, 'tl.tipMac');
	// Off macOS the key is Ctrl; ⌘ (meta) does nothing.
	const other = load({ mac: false });
	let p2;
	other.tl.attach({ element: {}, options: {}, buffer: { active: fakeBuffer([['https://a.io', false]]) }, registerLinkProvider: (p) => (p2 = p) }, { kind: 'shell', cwd: '~/w' });
	const [l] = await new Promise((r) => p2.provideLinks(1, r));
	l.activate({ metaKey: true });
	l.activate({ ctrlKey: true });
	assert.equal(other.calls.open.length, 1);
});

test('attach: a failed open shows a toast; OSC 8 links keep the modifier rule and refuse other schemes', async () => {
	const fail = (code, message) => async () => {
		throw Object.assign(new Error(message), { data: { code } });
	};
	const a = load({ api: fail('no-file', 'File not found: ~/x') });
	let prov;
	const term = { element: {}, options: {}, buffer: { active: fakeBuffer([['/x/y.txt', false]]) }, registerLinkProvider: (p) => (prov = p) };
	a.tl.attach(term, { kind: 'shell', cwd: '/x' });
	const [l] = await new Promise((r) => prov.provideLinks(1, r));
	await l.activate({ metaKey: true });
	assert.deepEqual(a.calls.toast, ['File not found: ~/x']);
	const b = load({ api: fail('editor-missing', 'Editor not found: code') });
	let prov2;
	b.tl.attach({ ...term, options: {}, registerLinkProvider: (p) => (prov2 = p) }, { kind: 'shell' });
	const [l2] = await new Promise((r) => prov2.provideLinks(1, r));
	await l2.activate({ metaKey: true });
	assert.deepEqual(b.calls.toast, ['editor.missing:{"error":"Editor not found: code"}']);
	// OSC 8
	const h = term.options.linkHandler;
	assert.equal(h.allowNonHttpProtocols, true);
	h.activate({ metaKey: false }, 'https://a.io');
	h.activate({ metaKey: true }, 'javascript:alert(1)');
	h.activate({ metaKey: true }, 'file://evil.host/etc/passwd');
	assert.equal(a.calls.open.length + a.calls.api.length, 0);
	h.activate({ metaKey: true }, 'https://a.io/');
	assert.deepEqual(plain(a.calls.open), [['https://a.io/', '_blank', 'noopener,noreferrer']]);
	assert.deepEqual(plain((a.tl.oscLink('file:///tmp/a%20b.ts:4:2'))), { kind: 'path', path: '/tmp/a b.ts', line: 4, col: 2 });
});

test('editor.plan: a line goes the way each editor takes it; OS openers are refused', () => {
	const dir = tmp();
	const bin = (n) => (fs.writeFileSync(path.join(dir, n), ''), path.join(dir, n));
	const at = { line: 3, col: 2 };
	assert.deepEqual(editor.plan(bin('code'), '/r/a.ts', at)[1], ['-g', '/r/a.ts:3:2']);
	assert.deepEqual(editor.plan(`${bin('cursor')} --reuse-window`, '/r/a.ts', { line: 3 })[1], ['--reuse-window', '-g', '/r/a.ts:3']);
	assert.deepEqual(editor.plan(bin('zed'), '/r/a.ts', at)[1], ['/r/a.ts:3:2']);
	assert.deepEqual(editor.plan(bin('subl'), '/r/a.ts', at)[1], ['/r/a.ts:3:2']);
	assert.deepEqual(editor.plan(bin('vim'), '/r/a.ts', at)[1], ['/r/a.ts']);
	assert.deepEqual(editor.plan(bin('code'), '/r', null)[1], ['/r']);
	for (const s of ['open', 'xdg-open', '/usr/bin/open', 'start', 'explorer.exe']) assert.equal(editor.isOpener(s), true, s);
	for (const s of ['code', 'open -a Xcode', 'zed', '']) assert.equal(editor.isOpener(s), false, s);
});

test('POST /api/open', async (t) => {
	const dir = tmp('kanbash-tl-');
	const log = path.join(dir, 'argv.log');
	// A stand-in editor named `code` that logs its arguments; never the real editor.
	const code = path.join(dir, 'code');
	fs.writeFileSync(code, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`, { mode: 0o755 });
	const work = path.join(dir, 'work');
	fs.mkdirSync(path.join(work, 'src'), { recursive: true });
	fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'x\n');
	const board = await startBoard();
	t.after(() => board.stop());
	fs.mkdirSync(path.join(board.home, 'notes'));
	fs.writeFileSync(path.join(board.home, 'notes', 'n.md'), '');
	assert.equal((await board.req('PUT', '/api/settings', { body: { editor: code } })).status, 200);
	const logged = async (n) => {
		for (let i = 0; i < 50; i++) {
			const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
			if (lines.length >= n) return JSON.parse(lines[n - 1]);
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error('the stand-in editor did not run');
	};
	const open = (body, opts) => board.req('POST', '/api/open', { body, ...opts });

	await t.test('no key: 401', async () => {
		const { request } = require('./helpers');
		assert.equal((await request(board.port, 'POST', '/api/open', { body: { path: '/tmp' } })).status, 401);
	});
	await t.test('bad input: 400', async () => {
		for (const body of [{}, { path: '' }, { path: '  ' }, { path: 'a\nb' }, { path: 'a\x1b[0m' }, { path: '/tmp', line: 0 }, { path: '/tmp', line: '3' }, { path: '/tmp', col: 1.5 }]) {
			const r = await open(body);
			assert.equal(r.status, 400, JSON.stringify(body));
			assert.equal(r.body.code, 'bad-path');
		}
		const rel = await open({ path: 'src/a.ts' });
		assert.equal(rel.status, 400, 'a relative path needs a card or a folder');
		assert.equal(rel.body.code, 'no-base');
	});
	await t.test('missing: 404 no-file; unknown card: 404', async () => {
		const r = await open({ path: path.join(work, 'nope.ts') });
		assert.equal(r.status, 404);
		assert.equal(r.body.code, 'no-file');
		assert.equal(r.body.path, path.join(work, 'nope.ts'));
		assert.equal((await open({ path: 'a.ts', key: 'card:nope' })).status, 404);
	});
	await t.test('200: an absolute file at a line opens in the editor with -g', async () => {
		const r = await open({ path: path.join(work, 'src', 'a.ts'), line: 4, col: 2 });
		assert.equal(r.status, 200);
		assert.deepEqual(r.body, { ok: true });
		assert.deepEqual(await logged(1), ['-g', `${path.join(work, 'src', 'a.ts')}:4:2`]);
	});
	await t.test('200: ~ expands to the home folder; a folder opens without a line', async () => {
		assert.equal((await open({ path: '~/notes/n.md' })).status, 200);
		assert.deepEqual(await logged(2), [path.join(board.home, 'notes', 'n.md')]);
		assert.equal((await open({ path: '~/notes', line: 9 })).status, 200);
		assert.deepEqual(await logged(3), [path.join(board.home, 'notes')]);
	});
	await t.test('200: relative to the card\'s folder, or the shell pane\'s folder', async () => {
		const c = await board.req('POST', '/api/cards', { body: { title: 'tl', cwd: work } });
		assert.equal(c.status, 201);
		assert.equal((await open({ path: './src/a.ts', line: 1, key: 'card:' + c.body.id })).status, 200);
		assert.deepEqual(await logged(4), ['-g', `${path.join(work, 'src', 'a.ts')}:1`]);
		assert.equal((await open({ path: 'src', cwd: work })).status, 200);
		assert.deepEqual(await logged(5), [path.join(work, 'src')]);
	});
	await t.test('an OS opener as the editor setting: 409, nothing runs', async () => {
		assert.equal((await board.req('PUT', '/api/settings', { body: { editor: 'open' } })).status, 200);
		const r = await open({ path: path.join(work, 'src', 'a.ts') });
		assert.equal(r.status, 409);
		assert.equal(r.body.code, 'editor-opener');
	});
});
