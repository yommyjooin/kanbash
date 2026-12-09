// Settings: repository folders, editor, session scope (decision U10) and the snapshot store (plan P6).
'use strict';
const editor = require('../editor');
const snap = require('../snapshot');
const turns = require('../turns');
const { repoInfo, invalidate: invalidateRepos, isDir } = require('../repos');
const { CLAUDE_BIN, CLAUDE_FOUND, expandHome, tildify } = require('../platform');

module.exports = ({ send, readBody, store }) => {
	function settingsView() {
		const r = repoInfo();
		return {
			roots: store.load().settings.roots || [],
			effective: r.roots.map(tildify),
			auto: r.auto.map(tildify),
			source: r.source,
			repoCount: r.repos.length,
			claude: { bin: CLAUDE_BIN, found: !!CLAUDE_FOUND },
			editor: store.load().settings.editor || '',
			sessionsScope: store.load().settings.sessionsScope === 'repo' ? 'repo' : 'all',
			editorDefault: editor.DEFAULT,
			platform: process.platform,
			dataDir: tildify(store.DIR),
			snapshots: snap.stats(),
		};
	}
	return [
		{ method: 'GET', path: '/api/settings', handler: ({ res }) => send(res, 200, settingsView()) },
		{
			method: 'POST',
			path: '/api/snapshots/clear',
			handler({ res }) {
				// Safe at any time: "Last turn" says "no baseline" until the next prompt takes a new snapshot (plan P6).
				turns.clear();
				return send(res, 200, settingsView());
			},
		},
		{
			method: 'PUT',
			path: '/api/settings',
			async handler({ req, res }) {
				const b = await readBody(req);
				if (!b || (b.roots === undefined && b.editor === undefined && b.sessionsScope === undefined)) return send(res, 400, { error: 'nothing to change', code: 'bad-settings' });
				if (b.sessionsScope !== undefined && !['all', 'repo'].includes(b.sessionsScope)) return send(res, 400, { error: 'sessionsScope must be all or repo', code: 'bad-settings' });
				if (b.editor !== undefined) {
					// The editor command runs without a shell (lib/editor.js); one line, bounded length.
					if (typeof b.editor !== 'string' || b.editor.length > 300 || /[\r\n\0]/.test(b.editor)) return send(res, 400, { error: 'editor must be one line of text', code: 'bad-editor' });
				}
				if (b.roots !== undefined) {
					if (!Array.isArray(b.roots)) return send(res, 400, { error: 'roots must be a list of folders', code: 'bad-roots' });
					const roots = [...new Set(b.roots.map((x) => String(x).trim()).filter(Boolean).map(expandHome))].slice(0, 20);
					const missing = roots.find((r) => !isDir(r));
					if (missing) return send(res, 400, { error: `Folder does not exist: ${missing}`, code: 'no-folder', path: missing });
					store.setSettings({ roots });
					invalidateRepos();
				}
				if (b.editor !== undefined) store.setSettings({ editor: b.editor.trim() });
				if (b.sessionsScope !== undefined) store.setSettings({ sessionsScope: b.sessionsScope });
				return send(res, 200, settingsView());
			},
		},
	];
};
