// Settings → Worktrees (Phase 2a): the worktrees of the board's repositories, and removing a safe one.
'use strict';
const worktrees = require('../worktrees');
const { pathKey } = require('../platform');

module.exports = ({ send, readBody, boardRepoMains }) => [
	{
		method: 'GET',
		path: '/api/worktrees',
		async handler({ res }) {
			// Settings → Worktrees (2a): every worktree of the board's repositories, with kind and W6 state.
			const mains = await boardRepoMains();
			const out = [];
			for (const main of mains) {
				try {
					const list = await worktrees.list(main);
					if (list.length > 1) out.push({ repo: main, base: list[0].base, worktrees: list.filter((w) => !w.main) });
				} catch {} // gone, or not a repository any more: nothing to list
			}
			return send(res, 200, { repos: out, removable: out.reduce((n, r) => n + r.worktrees.filter((w) => w.safe && w.kind !== 'claude').length, 0) });
		},
	},
	{
		method: 'POST',
		path: '/api/worktrees/remove',
		async handler({ req, res }) {
			// { repo, path, confirm?, ignoredOk? }. Only repositories of the board; lib/worktrees.js checks the path and W6/W7.
			const b = await readBody(req);
			if (!b || typeof b.repo !== 'string' || typeof b.path !== 'string') return send(res, 400, { error: 'repo and path are required' });
			const main = (await boardRepoMains()).find((m) => pathKey(m) === pathKey(b.repo));
			if (!main) return send(res, 404, { error: 'not a repository of the board', code: 'not-listed' });
			try {
				return send(res, 200, await worktrees.remove(main, b.path, { confirm: !!b.confirm, ignoredOk: !!b.ignoredOk }));
			} catch (e) {
				return send(res, e.code ? 409 : 502, { error: e.message, code: e.code || 'git', state: e.state, ignored: e.ignored });
			}
		},
	},
];
