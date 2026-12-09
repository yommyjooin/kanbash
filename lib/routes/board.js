// The board itself: the card list for the page poll, the change stream and the Claude Code version.
'use strict';
const events = require('../events');

module.exports = ({ send, boardForPoll, boardView, claudeVersion }) => [
	{ method: 'GET', path: '/api/board', handler: async ({ res }) => send(res, 200, boardView(await boardForPoll())) },
	{
		// Server-sent "changed" after each hook event, so a waiting approval shows within a second, not at the next poll.
		method: 'GET',
		path: '/api/stream',
		keyInQuery: true,
		handler({ req, res }) {
			res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
			res.write(': connected\n\n');
			const off = events.subscribe(() => setTimeout(() => res.write('data: changed\n\n'), 150));
			const ping = setInterval(() => res.write(': ping\n\n'), 25000);
			req.on('close', () => (off(), clearInterval(ping)));
		},
	},
	{ method: 'GET', path: '/api/version', handler: async ({ res }) => send(res, 200, await claudeVersion()) },
];
