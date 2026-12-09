// Settings → Hosting (P8, ADR 0001): the hosts of the board's repositories and which ones the board asks for PRs.
'use strict';
const hosting = require('../hosting');

module.exports = ({ send, readBody, lastCards, cardRepos }) => [
	{
		method: ['GET', 'PUT'],
		path: '/api/hosting',
		async handler({ req, res, url }) {
			// Settings → Hosting (P8, ADR 0001). GET lists the hosts of the board's repositories; PUT { host, service?, on? }.
			// Neither makes a network call: sign-in state comes from gh/glab's local config and the keychain.
			const cards = lastCards().filter((c) => !c.archived);
			const tops = [...new Set((await Promise.all(cards.map((c) => cardRepos(c)))).flat().map((r) => r.top))];
			if (req.method === 'GET') return send(res, 200, { hosts: await hosting.hosts(tops, url.searchParams.get('check') === '1') });
			const b = await readBody(req);
			if (!b || typeof b.host !== 'string') return send(res, 400, { error: 'host is required', code: 'bad-host' });
			if (b.service !== undefined && !hosting.SERVICES.includes(b.service)) return send(res, 400, { error: `service must be one of ${hosting.SERVICES.join(', ')}`, code: 'bad-service' });
			if (b.on !== undefined && typeof b.on !== 'boolean') return send(res, 400, { error: 'on must be true or false', code: 'bad-on' });
			if (!(await hosting.hosts(tops)).some((h) => h.host === b.host)) return send(res, 404, { error: 'not a host of the board\'s repositories', code: 'not-listed' });
			const patch = {};
			if (b.service !== undefined) patch.service = b.service;
			if (b.on !== undefined) patch.on = b.on;
			hosting.setHost(b.host, patch);
			return send(res, 200, { hosts: await hosting.hosts(tops, true) });
		},
	},
];
