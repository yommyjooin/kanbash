// Automations (ADR 0004): the switch, the repository scripts, the allowed texts, run logs, the user's OK for a waiting
// run (A3) and "Run again". When a trigger fires is lib/automation-flow.js.
'use strict';
const path = require('path');
const automations = require('../automations');
const events = require('../events');
const { isDir } = require('../repos');

module.exports = ({ send, readBody, decode, store, board, findCard, cardName, boardRepoMains, flow }) => {
	const { runMatcher, runView, afterCheck, boardCardOf, templateOf, repoRootOf, taskDir, cardOfRun } = flow;
	/** GET /api/automations and the answer of its PUT. */
	async function automationsView() {
		const a = automations.config();
		// Allowed texts are kept as hashes only; show the text of those that match a command the board holds now.
		const texts = {};
		const s = store.load();
		for (const r of Object.values(a.repos)) for (const cmd of [r.start, r.cleanup]) if (cmd) texts[automations.sha(cmd)] = cmd;
		for (const tp of s.templates || []) if (tp.automation && tp.automation.check) texts[automations.sha(tp.automation.check)] = tp.automation.check;
		const name = (r) => {
			const c = cardOfRun(r);
			const bc = r.boardCard && s.cards.find((x) => x.id === r.boardCard);
			return (c && cardName(c)) || (bc && bc.title) || r.cardKey;
		};
		return {
			enabled: !!a.enabled,
			repos: a.repos,
			allowed: a.allowed,
			texts,
			known: await boardRepoMains(),
			runs: s.runs.slice(-20).reverse().map((r) => ({ ...runView(r), cardKey: r.cardKey, name: name(r) })),
		};
	}
	return [
		{
			method: 'GET',
			path: '/api/automations',
			async handler({ res }) {
				return send(res, 200, await automationsView());
			},
		},
		{
			method: 'PUT',
			path: '/api/automations',
			async handler({ req, res }) {
				// { enabled } · { repo, start, cleanup } · { forget: sha }. Commands are the user's text in board.json only (A1).
				const b = await readBody(req);
				if (!b || typeof b !== 'object') return send(res, 400, { error: 'body must be JSON', code: 'bad-request' });
				if (b.enabled !== undefined) {
					if (typeof b.enabled !== 'boolean') return send(res, 400, { error: 'enabled must be true or false', code: 'bad-request' });
					automations.setEnabled(b.enabled);
				} else if (b.repo !== undefined) {
					if (typeof b.repo !== 'string' || !path.isAbsolute(b.repo) || !isDir(b.repo)) return send(res, 400, { error: `Folder does not exist: ${b.repo}`, code: 'no-folder' });
					const start = automations.cleanCommand(b.start);
					const cleanup = automations.cleanCommand(b.cleanup);
					if (start === null || cleanup === null) return send(res, 400, { error: `A command is text of at most ${automations.MAX_COMMAND} characters, with no NUL`, code: 'bad-command' });
					automations.setRepoScripts(await repoRootOf(b.repo), start, cleanup);
				} else if (typeof b.forget === 'string') automations.forget(b.forget);
				else return send(res, 400, { error: 'enabled, repo or forget is required', code: 'bad-request' });
				return send(res, 200, await automationsView());
			},
		},
		{
			method: 'GET',
			path: /^\/api\/runs\/(?<id>[^/]+)\/log$/,
			async handler({ res, params }) {
				const text = automations.getRun(params.id) ? automations.logTail(params.id) : null;
				return text === null ? send(res, 404, { error: 'no such log', code: 'no-run' }) : send(res, 200, text, 'text/plain; charset=utf-8');
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/automation$/,
			async handler({ req, res, params }) {
				// The user's OK for a waiting run (A3): once, always (the exact text is allowed from now on), or skip.
				const c = findCard(decode(params.key));
				const b = (await readBody(req)) || {};
				const run = c && automations.getRun(b.run);
				if (!run || !runMatcher(c, store.load())(run)) return send(res, 404, { error: 'unknown run', code: 'no-run' });
				if (!['once', 'always', 'skip'].includes(b.decision)) return send(res, 400, { error: 'decision must be once, always or skip', code: 'bad-decision' });
				if (run.state !== 'waiting') return send(res, 409, { error: 'This run does not wait for an OK.', code: 'not-waiting' });
				if (run.ctx && run.ctx.pane) return send(res, 409, { error: 'Answer this one in the task\'s terminal pane.', code: 'in-pane' });
				if (b.decision !== 'skip' && !automations.enabled()) return send(res, 409, { error: 'Automations are off.', code: 'off' });
				if (b.decision !== 'skip' && automations.busy(run)) return send(res, 409, { error: 'This automation runs already.', code: 'running' });
				automations.decide(run, b.decision);
				if (b.decision !== 'skip')
					automations
						.exec(run)
						.then(afterCheck)
						.catch((e) => console.error('automation:', e.message));
				await board();
				events.ping();
				return send(res, 200, { run: runView(automations.getRun(run.id)) });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/automation\/rerun$/,
			async handler({ req, res, params }) {
				// "Run again" in the drawer: the check (review) or the start command, in the task's folder. Still A2, A3, A10.
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				const b = (await readBody(req)) || {};
				if (b.trigger !== 'review' && b.trigger !== 'start') return send(res, 400, { error: 'trigger must be review or start', code: 'bad-trigger' });
				const s = store.load();
				const bc = boardCardOf(c, s);
				const tpl = templateOf(bc, s);
				const cmd = b.trigger === 'review' ? tpl && tpl.automation && tpl.automation.check : automations.repoScripts(await repoRootOf((bc && bc.cwd) || c.repo || c.cwd)).start;
				if (!cmd) return send(res, 400, { error: 'No command for this trigger.', code: 'no-command' });
				const cwd = taskDir(c, bc);
				if (!cwd) return send(res, 409, { error: 'the task folder does not exist', code: 'no-folder' });
				let r;
				try {
					r = automations.begin({ cardKey: c.key, boardCard: bc && bc.id, trigger: b.trigger, cmd, cwd, ctx: { rerun: true } });
				} catch (e) {
					return send(res, 409, { error: e.message, code: e.code });
				}
				if (r.go)
					automations
						.exec(r.run)
						.then(afterCheck)
						.catch((e) => console.error('automation:', e.message));
				await board();
				events.ping();
				return send(res, 201, { run: runView(automations.getRun(r.run.id) || r.run) });
			},
		},
	];
};
