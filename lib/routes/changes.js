// A card's changes (plan P1 to P7): the base branch of one of its repositories, its changed files per view, one diff.
'use strict';
const changes = require('../changes');
const overlap = require('../overlap');
const turns = require('../turns');
const { isDir } = require('../repos');

module.exports = ({ send, readBody, decode, store, lastCards, findCard, cardRepos }) => [
	{
		method: ['GET', 'PUT'],
		path: /^\/api\/cards\/(?<key>[^/]+)\/base$/,
		async handler({ req, res, url, params }) {
			// The base branch of one of the card's repositories (plan P7). GET: current base and the branches to pick from.
			// PUT { repo, branch }: save the pick for the whole repository (all its worktrees); branch null = automatic.
			const c = findCard(decode(params.key));
			if (!c) return send(res, 404, { error: 'unknown card' });
			const b = req.method === 'PUT' ? await readBody(req) : null;
			if (req.method === 'PUT' && !b) return send(res, 400, { error: 'body must be JSON' });
			const repos = await cardRepos(c, b ? b.repo : url.searchParams.get('repo'));
			const top = (b ? b.repo : url.searchParams.get('repo')) || changes.defaultRepo(repos);
			if (!top || !repos.some((r) => r.top === top)) return send(res, 404, { error: 'not a repository of this session', code: 'not-listed' });
			const cd = await changes.commonDir(top);
			if (!cd) return send(res, 409, { error: 'not a git repository', code: 'not-git' });
			if (req.method === 'PUT') {
				const branch = b.branch === null || b.branch === '' ? null : b.branch;
				// A name, never an option or a range: git gets it as one argument after --verify.
				if (branch !== null && (typeof branch !== 'string' || branch.length > 250 || /^-|\s|\.\./.test(branch)))
					return send(res, 400, { error: 'branch must be a branch name', code: 'bad-branch' });
				if (branch !== null && !(await changes.tryGit(top, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])))
					return send(res, 404, { error: `No such branch: ${branch}`, code: 'no-branch' });
				const bases = { ...(store.load().settings.bases || {}) };
				if (branch === null) delete bases[cd];
				else bases[cd] = branch;
				store.setSettings({ bases });
				changes.invalidate();
				overlap.invalidate();
			}
			try {
				const base = await changes.baseOf(top, 'branch');
				return send(res, 200, { repo: top, base: base.label, rule: base.rule, ahead: base.ahead, chosen: (store.load().settings.bases || {})[cd] || null, branches: await changes.branchList(top) });
			} catch (e) {
				return send(res, e.code === 'not-git' ? 409 : 502, { error: e.message, code: e.code });
			}
		},
	},
	{
		method: 'GET',
		path: /^\/api\/cards\/(?<key>[^/]+)\/(?<view>changes|diff)$/,
		async handler({ res, url, params }) {
			const mode = url.searchParams.get('mode') || 'branch';
			if (!changes.MODES.includes(mode)) return send(res, 400, { error: `mode must be one of ${changes.MODES.join(', ')}` });
			const file = url.searchParams.get('file');
			if (params.view === 'diff' && !file) return send(res, 400, { error: 'file is required' });
			const c = findCard(decode(params.key));
			if (!c) return send(res, 404, { error: 'unknown card' });
			// A view names one of the card's repositories; never a free path (P2b).
			const repos = await cardRepos(c, url.searchParams.get('repo'));
			let top = url.searchParams.get('repo') || changes.defaultRepo(repos);
			if (url.searchParams.get('repo') && !repos.some((r) => r.top === top)) return send(res, 404, { error: 'not a repository of this session', code: 'not-listed' });
			if (!top) {
				if (!c.cwd || !isDir(c.cwd)) return send(res, 409, { error: `Folder does not exist: ${c.cwd}`, code: 'no-folder', path: c.cwd });
				return send(res, 409, { error: 'not a git repository', code: 'not-git' });
			}
			const turnOf = (t) => turns.forRepo(c.key, t);
			// Tabs: every repository of the session with its file count in this mode (null: no baseline or git failed).
			// Sent with errors too, so a repository without a baseline still lets the user switch to another.
			const tabs =
				params.view === 'diff'
					? null
					: await Promise.all(repos.map(async (x) => ({ ...x, files: await changes.filesCached(x.top, mode, turnOf(x.top)).then((f) => f.totals.files, () => null) })));
			// No repository asked for and the home one has nothing in this mode: open on the latest edited one that has.
			if (tabs && !url.searchParams.get('repo')) {
				const home = tabs.find((x) => x.top === top);
				const busy = tabs.find((x) => x.edited && x.files > 0);
				if (busy && home && !home.files) top = busy.top;
			}
			try {
				if (params.view === 'diff') return send(res, 200, await changes.patch(top, mode, file, turnOf(top), url.searchParams.get('all') === '1'));
				const r = { ...(await changes.filesCached(top, mode, turnOf(top))) }; // shared with the tabs: copy before adding fields
				r.repo = top;
				r.repos = tabs;
				// Mixed turn: another session working in the same repository was active after this turn's prompt (P2).
				if (mode === 'turn')
					r.others = lastCards()
						.filter((o) => o.key !== c.key && o.column !== 'done' && o.updatedAt > r.turnAt && (o.repos || []).some((x) => x.top === top && (x.home || x.edited)))
						.map((o) => o.title || o.name);
				return send(res, 200, r);
			} catch (e) {
				if (['not-git', 'no-turn'].includes(e.code)) return send(res, 409, { error: e.message, code: e.code, repo: top, repos: tabs });
				if (e.code === 'not-listed') return send(res, 404, { error: e.message, code: e.code });
				console.error('changes:', e.message);
				return send(res, 502, { error: 'git failed: ' + String(e.message).split('\n')[0] });
			}
		},
	},
];
