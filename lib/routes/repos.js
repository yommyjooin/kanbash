// Repository candidates for the New task form: the folder picker and a folder's local branches.
'use strict';
const changes = require('../changes');
const { repoInfo, isDir } = require('../repos');
const { expandHome } = require('../platform');

module.exports = ({ send }) => [
	{
		method: 'GET',
		path: '/api/repos',
		handler({ res }) {
			const r = repoInfo();
			return send(res, 200, { roots: r.roots, repos: r.repos });
		},
	},
	{
		method: 'GET',
		path: '/api/repos/branches',
		async handler({ res, url }) {
			// Local branches of a folder's repository, for the New task form's base branch. Not a repository = an empty list.
			const cwd = expandHome(url.searchParams.get('cwd') || '');
			if (!cwd || !isDir(cwd)) return send(res, 400, { error: `Folder does not exist: ${cwd}`, code: 'no-folder' });
			const out = await changes.tryGit(cwd, ['for-each-ref', '--sort=-committerdate', 'refs/heads', '--format=%(refname:short)']);
			return send(res, 200, { branches: (out || '').split('\n').filter(Boolean).slice(0, 200) });
		},
	},
];
