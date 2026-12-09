// Terminal links (TL): ⌘-click (macOS) or Ctrl-click opens a URL, file or folder that a pane printed. A plain click
// keeps selecting text. URLs open in a new tab (http and https only); files and folders open in the editor from the
// settings through POST /api/open, never with the OS default app (README Security rule 19).
'use strict';
const termLinks = (() => {
	// A bare name without a slash is a file only with one of these extensions ("Node.js" also matches; the server checks).
	const EXT = new Set(
		'c cc cpp cs css csv cjs mjs go h hpp html ini java js json jsx kt lock log lua md mdx php py rb rs scss sh sql svelte swift toml ts tsx txt vue xml yaml yml zsh env conf cfg'.split(' '),
	);
	// An http(s) URL: printable ASCII up to a space or a quote; trailing punctuation is trimmed after.
	const URL_RE = /\bhttps?:\/\/[^\s"'`<>\x00-\x1f\x7f-\uffff]+/g;
	// A path candidate: a run without spaces, quotes or list separators. Brackets stay: SvelteKit's (group) and [id].
	const WORD_RE = /[^\s"'`<>{}|,;]+/g;

	/** Drops trailing punctuation that ends a sentence, and a closing bracket the text did not open. */
	function trimEnd(u, marks) {
		for (;;) {
			const last = u.slice(-1);
			if (last && marks.includes(last)) u = u.slice(0, -1);
			else if (last && ')]}'.includes(last)) {
				const open = { ')': '(', ']': '[', '}': '{' }[last];
				if (u.split(open).length >= u.split(last).length) break;
				u = u.slice(0, -1);
			} else break;
		}
		return u;
	}

	/** A word as { path, line, col, lead, len } when it reads as a path, else null. lead/len: the part that is the link. */
	function asPath(word) {
		let lead = 0;
		let w = word;
		// Markdown emphasis, Claude's @file mention and an opening bracket before a path.
		const m0 = /^[*@([]+/.exec(w);
		if (m0) (lead = m0[0].length), (w = w.slice(lead));
		w = trimEnd(w, '*.:!?');
		// Korean text glued to a path ("a.ts에서"): an ASCII letter or digit, then Hangul to the end.
		w = trimEnd(w.replace(/(?<=[A-Za-z0-9])[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]+$/, ''), '*.:!?');
		const m = /^(.+?)(?::(\d+)(?::(\d+))?)?$/.exec(w);
		if (!m) return null;
		const p = m[1];
		if (!/[A-Za-z0-9]/.test(p) || p.includes('://')) return null;
		const abs = /^\/[^/]/.test(p) || /^~[\\/]./.test(p) || /^[A-Za-z]:[\\/]./.test(p) || /^\.{1,2}[\\/]./.test(p);
		const ext = /\.([A-Za-z0-9]{1,8})$/.exec(p);
		// A bare relative path: path characters only, a slash or a known extension, and not only digits and slashes (12/10).
		const bare = !abs && /^[\w.@+~()[\]-]+([\\/][\w.@+~()[\]-]+)*[\\/]?$/.test(p) && (/[\\/]/.test(p) || (ext && EXT.has(ext[1].toLowerCase()))) && !/^[\d\\/.]+$/.test(p);
		if (!abs && !bare) return null;
		return { path: p, line: m[2] ? Number(m[2]) : undefined, col: m[3] ? Number(m[3]) : undefined, lead, len: w.length };
	}

	/** Links in one line of text: [{ kind: 'url'|'path', start, end (exclusive), text, url?, path?, line?, col? }]. */
	function findLinks(text) {
		const out = [];
		for (const m of String(text).matchAll(URL_RE)) {
			const u = trimEnd(m[0], '.,;:!?*');
			if (u.length > 'https://'.length) out.push({ kind: 'url', start: m.index, end: m.index + u.length, text: u, url: u });
		}
		const inUrl = (i) => out.some((l) => l.kind === 'url' && i < l.end && i + 1 > l.start);
		for (const m of String(text).matchAll(WORD_RE)) {
			if (inUrl(m.index) || m[0].includes('://')) continue;
			const p = asPath(m[0]);
			if (!p) continue;
			const start = m.index + p.lead;
			out.push({ kind: 'path', start, end: start + p.len, text: text.slice(start, start + p.len), path: p.path, line: p.line, col: p.col });
		}
		return out.sort((a, b) => a.start - b.start);
	}

	/**
	 * The logical line around buffer row y (1-based), joined across soft wraps: { text, cells } where cells[i] is the
	 * [x, y] (1-based) of text[i]'s first cell and its width. Wide characters take two cells and one string index.
	 */
	function logicalLine(buffer, y) {
		let top = y - 1;
		while (top > 0 && buffer.getLine(top) && buffer.getLine(top).isWrapped) top--;
		let text = '';
		const cells = [];
		for (let row = top; row < buffer.length; row++) {
			const line = buffer.getLine(row);
			if (!line || (row > top && !line.isWrapped)) break;
			for (let x = 0; x < line.length; x++) {
				const cell = line.getCell(x);
				if (!cell || cell.getWidth() === 0) continue;
				const ch = cell.getChars() || ' ';
				for (let k = 0; k < ch.length; k++) cells.push([x + 1, row + 1, cell.getWidth()]);
				text += ch;
			}
		}
		return { text: text.replace(/\s+$/, ''), cells };
	}

	const modifier = (e) => (IS_MAC ? e.metaKey : e.ctrlKey);

	/** Opens one link: URLs in a new tab, files and folders in the editor. */
	async function openLink(l, pane) {
		if (l.kind === 'url') {
			if (!/^https?:\/\//i.test(l.url)) return;
			return window.open(l.url, '_blank', 'noopener,noreferrer');
		}
		const body = { path: l.path, line: l.line, col: l.col };
		if (pane.key) body.key = pane.key;
		else if (pane.cwd) body.cwd = pane.cwd;
		try {
			await api('/api/open', { method: 'POST', body });
		} catch (e) {
			toast(e.data && e.data.code === 'editor-missing' ? t('editor.missing', { error: e.message }) : e.message);
		}
	}

	/** An OSC 8 hyperlink as a link: http(s) as a URL, file:// as a path; any other scheme is dropped. */
	function oscLink(uri) {
		try {
			const u = new URL(uri);
			if (u.protocol === 'http:' || u.protocol === 'https:') return { kind: 'url', url: u.href };
			if (u.protocol === 'file:' && (!u.hostname || u.hostname === 'localhost')) {
				const whole = decodeURIComponent(u.pathname);
				const at = /:(\d+)(?::(\d+))?$/.exec(whole);
				const p = whole.replace(/:(\d+)(?::(\d+))?$/, '').replace(/^\/([A-Za-z]:)/, '$1');
				return { kind: 'path', path: p, line: at ? Number(at[1]) : undefined, col: at && at[2] ? Number(at[2]) : undefined };
			}
		} catch {}
		return null;
	}

	// The cue: underline and a pointer only while the modifier is down. One hovered link at a time on the page.
	let held = false;
	let hovered = null;
	function track(e) {
		held = modifier(e);
		if (hovered) hovered.decorations.underline = hovered.decorations.pointerCursor = held;
	}
	for (const type of ['keydown', 'keyup', 'mousemove']) window.addEventListener(type, track, true);
	window.addEventListener('blur', () => track({}));

	/** Adds modifier-click links to one pane's xterm Terminal. */
	function attach(term, pane) {
		const tip = () => t(IS_MAC ? 'tl.tipMac' : 'tl.tipOther');
		const title = (on) => term.element && (term.element.title = on ? tip() : '');
		term.registerLinkProvider({
			provideLinks(y, callback) {
				const { text, cells } = logicalLine(term.buffer.active, y);
				const links = findLinks(text)
					.filter((l) => cells[l.start] && cells[l.end - 1])
					.map((l) => {
						const [sx, sy] = cells[l.start];
						const [ex, ey, w] = cells[l.end - 1];
						const link = {
							range: { start: { x: sx, y: sy }, end: { x: ex + w - 1, y: ey } },
							text: l.text,
							decorations: { underline: held, pointerCursor: held },
							activate: (e) => modifier(e) && openLink(l, pane),
							hover: () => ((hovered = link), title(true)),
							leave: () => (hovered === link && (hovered = null), title(false)),
						};
						return link;
					})
					.filter((link) => link.range.start.y <= y && link.range.end.y >= y);
				callback(links.length ? links : undefined);
			},
		});
		// OSC 8 hyperlinks (an agent may print its own; xterm always underlines them): the same modifier rule and targets.
		term.options.linkHandler = {
			allowNonHttpProtocols: true,
			activate: (e, uri) => {
				const l = modifier(e) && oscLink(uri);
				if (l) openLink(l, pane);
			},
			hover: () => title(true),
			leave: () => title(false),
		};
	}

	return { findLinks, oscLink, attach };
})();
