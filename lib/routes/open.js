// Terminal links (TL): a file or folder that a pane printed opens in the editor from the settings, never with the OS
// default app (README Security rule 19).
'use strict';
const fs = require('fs');
const path = require('path');
const editor = require('../editor');
const { CONTROL_CHAR } = require('../spec');
const { isDir } = require('../repos');
const { expandHome, tildify } = require('../platform');

// A line or column: a positive whole number, or absent.
const spotOk = (n) => n === undefined || n === null || (Number.isInteger(n) && n > 0 && n < 1e7);

module.exports = ({ send, readBody, store, board, findCard }) => [
	{
		method: 'POST',
		path: '/api/open',
		async handler({ req, res }) {
			// { path, line?, col?, key? | cwd? }. A relative path resolves against the card's folder (key), or the shell
			// pane's folder (cwd) when the pane has no card.
			const b = await readBody(req);
			const p = b && b.path;
			if (typeof p !== 'string' || !p.trim() || p.length > 4096 || CONTROL_CHAR.test(p)) return send(res, 400, { error: 'path must be one line of text', code: 'bad-path' });
			if (!spotOk(b.line) || !spotOk(b.col)) return send(res, 400, { error: 'line and col must be positive whole numbers', code: 'bad-path' });
			let base = null;
			if (b.key !== undefined && b.key !== null) {
				// A card made since the last poll is not in the cached board yet: build it once more (CR-57).
				const c = typeof b.key === 'string' && (findCard(b.key) || (await board(), findCard(b.key)));
				if (!c) return send(res, 404, { error: 'unknown card' });
				base = c.cwd || null;
			} else if (typeof b.cwd === 'string' && b.cwd && !CONTROL_CHAR.test(b.cwd)) base = expandHome(b.cwd);
			const printed = p.trim();
			const home = /^~(?=$|[\\/])/.test(printed);
			if (!home && !path.isAbsolute(printed) && !(base && isDir(base))) return send(res, 400, { error: `No folder to resolve a relative path: ${printed}`, code: 'no-base', path: printed });
			const target = home ? expandHome(printed) : path.resolve(base || '/', printed);
			if (!fs.existsSync(target)) return send(res, 404, { error: `File not found: ${tildify(target)}`, code: 'no-file', path: tildify(target) });
			const setting = store.load().settings.editor;
			if (editor.isOpener(setting)) return send(res, 409, { error: `The editor setting opens files with their default app: ${setting}`, code: 'editor-opener' });
			try {
				await editor.open(setting, target, isDir(target) ? null : { line: b.line, col: b.col });
				return send(res, 200, { ok: true });
			} catch (e) {
				return send(res, 409, { error: e.message, code: 'editor-missing' });
			}
		},
	},
];
