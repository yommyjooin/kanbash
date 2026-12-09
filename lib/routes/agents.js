// Settings → Agents: the agent inventory, instruction files, and the hook and MCP config the user applies (D1).
'use strict';
const path = require('path');
const agentsInfo = require('../agents');
const instructions = require('../instructions');
const hookconfig = require('../hookconfig');
const mcpconfig = require('../mcpconfig');
const { pathKey } = require('../platform');

module.exports = ({ send, readBody, lastCards, cardRepos }) => [
	{
		method: 'GET',
		path: '/api/agents',
		async handler({ res, url }) {
			// Settings → Agents (plan multi-agent Phase 1b): read-only inventory and instruction files. No network.
			const cards = lastCards().filter((c) => !c.archived);
			const tops = [...new Set((await Promise.all(cards.map((c) => cardRepos(c)))).flat().map((r) => r.top))].slice(0, 60);
			const repos = tops.map((top) => {
				const x = instructions.forRepo(top);
				return { top, name: path.basename(top), state: x.state, nearLimit: x.nearLimit };
			});
			return send(res, 200, { agents: await agentsInfo.inventory(cards, url.searchParams.get('fresh') === '1'), user: instructions.userLevel(), repos });
		},
	},
	{ method: 'GET', path: '/api/hooks', handler: ({ res }) => send(res, 200, { agents: ['claude', 'codex'].map(hookconfig.plan) }) },
	{
		method: 'POST',
		path: '/api/hooks',
		async handler({ req, res }) {
			// D1: the user's click on Apply / Remove in Settings → Agents → Connect status. Nothing else writes these files.
			const b = await readBody(req);
			if (!b || !hookconfig.TARGETS[b.agent] || !['install', 'remove'].includes(b.action)) return send(res, 400, { error: 'agent (claude|codex) and action (install|remove) are required' });
			try {
				return send(res, 200, hookconfig.apply(b.agent, b.action));
			} catch (e) {
				return send(res, e.code === 'parse' ? 409 : 500, { error: e.message, code: e.code });
			}
		},
	},
	{
		method: 'GET',
		path: '/api/instructions',
		async handler({ res, url }) {
			// One repository's instruction files per agent. Only repositories of the board's cards (never a free path).
			const want = url.searchParams.get('repo');
			const cards = lastCards().filter((c) => !c.archived);
			const known = new Map((await Promise.all(cards.map((c) => cardRepos(c)))).flat().map((r) => [pathKey(r.top), r.top]));
			const top = want && known.get(pathKey(want)); // read the board's own spelling of the folder, never the query's
			if (!top) return send(res, 404, { error: 'not a repository of the board', code: 'not-listed' });
			return send(res, 200, instructions.forRepo(top));
		},
	},
	{ method: 'GET', path: '/api/mcpconfig', handler: async ({ res }) => send(res, 200, { agents: await Promise.all(['claude', 'codex'].map(mcpconfig.plan)) }) },
	{
		method: 'POST',
		path: '/api/mcpconfig',
		async handler({ req, res }) {
			// D1: the user's second click in Settings → Agents → Connect messages. The agent's own CLI writes its config.
			const b = await readBody(req);
			if (!b || !['claude', 'codex'].includes(b.agent) || !['install', 'remove'].includes(b.action))
				return send(res, 400, { error: 'agent (claude|codex) and action (install|remove) are required' });
			try {
				return send(res, 200, await mcpconfig.apply(b.agent, b.action));
			} catch (e) {
				return send(res, e.code === 'no-cli' ? 409 : 502, { error: e.message, code: e.code });
			}
		},
	},
];
