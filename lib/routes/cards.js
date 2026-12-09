// Cards: a new task, a card's detail, spec, labels and "Done when" ticks, Mark as done, Ask the other agent, the Codex
// writer check, archive, delete, and opening its folder in the editor.
'use strict';
const codex = require('../providers/codex');
const editor = require('../editor');
const events = require('../events');
const messages = require('../messages');
const { sessionDetail } = require('../collect');
const { cleanLabels } = require('../labels');
const { cleanSpec, specUpdateMessage, CONTROL_CHAR } = require('../spec');
const { startDir, isDir } = require('../repos');
const { expandHome, tildify } = require('../platform');

module.exports = (ctx) => {
	const { send, readBody, decode, store, board, lastCards, findCard, cardRepos, itemId, observedOf, flow } = ctx;
	/** A card on the board under this key (card key, job id or session id); one rebuild first if it is new (CR-57). */
	const known = async (key) => !!(findCard(key) || (await board(), findCard(key)));
	const { OBSERVED, HOSTED_AGENTS, draftTask, draftSpec, askCore, typeIntoSession } = ctx;
	const { skipWaiting } = flow;
	return [
		{
			method: 'GET',
			path: /^\/api\/cards\/(?<key>[^/]+)\/detail$/,
			async handler({ res, params }) {
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				return send(res, 200, c.kind === 'board' ? {} : c.agent === 'codex' ? codex.detail(c) : observedOf(c) ? await observedOf(c).detail(c) : sessionDetail(c));
			},
		},
		{
			method: 'POST',
			path: '/api/draft-task',
			async handler({ req, res }) {
				const b = await readBody(req);
				const text = b ? String(b.text || '').trim().slice(0, 8000) : '';
				if (!text) return send(res, 400, { error: 'text is required' });
				try {
					const d = await draftTask(text);
					return send(res, 200, { title: String(d.title || '').trim().slice(0, 80), ...cleanSpec(d) });
				} catch (e) {
					return send(res, e.code === 'no-drafter' ? 400 : 502, { error: e.message, code: e.code });
				}
			},
		},
		{
			method: 'POST',
			path: '/api/cards',
			async handler({ req, res }) {
				const b = await readBody(req);
				const findRepo = !!(b && b.findRepo);
				if (!b || !String(b.title || '').trim() || (!findRepo && !String(b.cwd || '').trim()))
					return send(res, 400, { error: 'title and folder are required' });
				// A title becomes a CLI argument (`claude -n`, a branch name): no control characters (CR-07).
				if (CONTROL_CHAR.test(String(b.title).trim())) return send(res, 400, { error: 'title must not hold control characters (tab, newline, escape)', code: 'bad-title' });
				// "Repository unknown": the session starts in the first repo folder and finds the repo itself (lib/spec.js).
				const cwd = findRepo ? startDir() : expandHome(b.cwd);
				if (!isDir(cwd)) return send(res, 400, { error: `Folder does not exist: ${cwd}`, code: 'no-folder', path: cwd });
				const labels = cleanLabels(b.labels);
				if (!labels) return send(res, 400, { error: 'labels: at most 8, each up to 32 characters, no commas', code: 'bad-labels' });
				const agent = b.agent || 'claude';
				if (agent !== 'claude' && !HOSTED_AGENTS.includes(agent)) return send(res, 400, { error: `agent must be one of claude, ${HOSTED_AGENTS.join(', ')}`, code: 'bad-agent' });
				if (agent === 'codex' && !codex.CODEX_BIN) return send(res, 400, { error: 'Codex CLI not found', code: 'no-cli' });
				if (OBSERVED[agent] && !OBSERVED[agent].BIN) return send(res, 400, { error: `${OBSERVED[agent].label} CLI not found`, code: 'no-cli' });
				// A model name the board cannot pass on is an error, not a silent "default model".
				const model = b.model === undefined || b.model === null || b.model === '' ? null : String(b.model);
				if (model !== null && !/^[\w.\-/\[\]:]{1,60}$/.test(model)) return send(res, 400, { error: 'Model name: 1 to 60 characters, letters, digits and . _ - / [ ] :', code: 'bad-model' });
				if (b.readOnly !== undefined && typeof b.readOnly !== 'boolean') return send(res, 400, { error: 'readOnly must be true or false', code: 'bad-request' });
				if (b.submodules !== undefined && typeof b.submodules !== 'boolean') return send(res, 400, { error: 'submodules must be true or false', code: 'bad-request' });
				const readOnly = !!b.readOnly;
				if (readOnly && agent === 'opencode') return send(res, 400, { error: 'opencode has no read-only mode', code: 'no-read-only' });
				const base = b.base === undefined || b.base === null || b.base === '' ? null : String(b.base);
				if (base !== null && (!/^[A-Za-z0-9._/-]{1,100}$/.test(base) || base.startsWith('-') || base.includes('..')))
					return send(res, 400, { error: 'Base branch: 1 to 100 characters, letters, digits and . _ / -, not starting with -', code: 'bad-base' });
				const permissionMode = ['manual', 'acceptEdits', 'plan', 'auto'].includes(b.permissionMode) ? b.permissionMode : readOnly && agent === 'claude' ? 'plan' : null;
				// The template the card was made from: its review automation (ADR 0004 A7) finds it here. A deleted one is dropped.
				const templateId = typeof b.templateId === 'string' && (store.load().templates || []).some((x) => x.id === b.templateId) ? b.templateId : null;
				const card = store.addCard({
					title: String(b.title).trim().slice(0, 80),
					cwd,
					labels,
					spec: cleanSpec(b),
					options: {
						permissionMode,
						model,
						readOnly,
						base,
						submodules: b.submodules !== false,
						findRepo,
						agent,
						// Phase 2b: its own worktree (2a). Off unless asked (the form's box is on); never with "find the repository".
						worktree: !findRepo && !!b.worktree && b.worktree !== 'false',
						...(templateId ? { templateId } : {}),
					},
				});
				return send(res, 201, card);
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/send$/,
			async handler({ res, params }) {
				// Types the updated spec into a background session's input, like a user would.
				const c = findCard(decode(params.key));
				if (!c || !c.jobId) return send(res, 409, { error: 'Only background sessions accept messages from the board.', code: 'not-background' });
				const spec = c.spec || store.load().specs[c.jobId];
				if (!spec) return send(res, 400, { error: 'This card has no saved spec.' });
				await typeIntoSession(c.jobId, specUpdateMessage(spec));
				return send(res, 200, { ok: true });
			},
		},
		{
			method: 'PUT',
			path: /^\/api\/cards\/(?<key>[^/]+)\/spec$/,
			async handler({ req, res, params }) {
				const b = await readBody(req);
				if (!b) return send(res, 400, { error: 'invalid JSON' });
				const key = decode(params.key);
				if (!(await known(key))) return send(res, 404, { error: 'unknown card' });
				store.setSpec(key, cleanSpec(b));
				return send(res, 200, { ok: true });
			},
		},
		{
			method: 'PUT',
			path: /^\/api\/cards\/(?<key>[^/]+)\/labels$/,
			async handler({ req, res, params }) {
				// Phase L: { labels: [..] } replaces the card's labels. Kept under the card key, so they outlive the session.
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				const b = await readBody(req);
				const labels = b && cleanLabels(b.labels);
				if (!labels) return send(res, 400, { error: 'labels: at most 8, each up to 32 characters, no commas', code: 'bad-labels' });
				store.setLabels(c.key, labels, c.jobId);
				c.labels = labels; // the next poll rebuilds the board; answer from now on with the new list
				return send(res, 200, { labels });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/draft-spec$/,
			async handler({ res, params }) {
				const c = findCard(decode(params.key));
				if (!c || c.kind === 'board') return send(res, 404, { error: 'unknown session' });
				try {
					return send(res, 200, cleanSpec(await draftSpec(c)));
				} catch (e) {
					return send(res, e.code === 'no-drafter' ? 400 : 502, { error: e.message, code: e.code });
				}
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/check$/,
			async handler({ req, res, params }) {
				// PM-F13: tick one "Done when" line. Keyed by the line's text, so editing the list keeps the other ticks.
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				const b = await readBody(req);
				if (!b || typeof b.checked !== 'boolean' || !c.spec || !(c.spec.done || []).includes(b.item)) return send(res, 400, { error: 'item must be one of the card\'s "Done when" lines', code: 'bad-item' });
				store.setCheck(c.key, b.item, b.checked);
				const items = store.load().checks[c.key] || {};
				c.checks = { done: c.spec.done.filter((x) => items[x]).length, total: c.spec.done.length, items };
				return send(res, 200, c.checks);
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/done$/,
			async handler({ res, params }) {
				// Phase R: Mark as done in the pane or drawer: every current item of the card is seen; the card leaves In Review
				// until a new item comes (a new question, approval or result).
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				// Phase 4 items close in messages.json, as the In Review buttons close them (review R1): hiding them only
				// would leave a question open (the agent waits for ever) or a first message held.
				for (const n of c.needs || []) n.msg ? messages.close(n.msg) : n.run ? skipWaiting(n.run) : store.dismiss(itemId(c, n));
				await board();
				events.ping();
				return send(res, 200, { ok: true, done: (c.needs || []).length });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/ask$/,
			async handler({ req, res, params }) {
				// Phase 2b: "Ask the other agent". A backlog card for the other agent, read-only, with the diff in its prompt.
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				try {
					return send(res, 201, await askCore(c, (await readBody(req)) || {}));
				} catch (e) {
					return send(res, e.status || 500, { error: e.message, code: e.code });
				}
			},
		},
		{
			method: 'GET',
			path: /^\/api\/cards\/(?<key>[^/]+)\/writer$/,
			async handler({ res, params }) {
				// Phase 2b ownership: the process that writes this Codex thread now, if any; asked before Resume.
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				return send(res, 200, { writer: c.agent === 'codex' && c.sessionId ? await codex.writer(c.sessionId) : null });
			},
		},
		{
			method: 'POST',
			path: '/api/cards/archive-bulk',
			async handler({ req, res }) {
				// PM-F18: a manual button only (decision U8); nothing archives by itself. Same per-card path as "Archive".
				const b = await readBody(req);
				const days = b && b.olderThanDays;
				if (!Number.isInteger(days) || days < 1 || days > 365) return send(res, 400, { error: 'olderThanDays must be a whole number from 1 to 365', code: 'bad-days' });
				await board();
				const cutoff = Date.now() - days * 86400000;
				const keys = lastCards().filter((c) => c.column === 'done' && !c.archived && c.updatedAt && Date.parse(c.updatedAt) < cutoff).map((c) => c.key);
				for (const k of keys) store.setArchived(k, true);
				await board();
				events.ping();
				return send(res, 200, { archived: keys.length, keys });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/(?<action>archive|unarchive)$/,
			async handler({ res, params }) {
				const key = decode(params.key);
				// Unarchive also takes a key the store holds as archived, so a card that left the board can come back.
				if (!(await known(key)) && !(params.action === 'unarchive' && store.load().archived[key])) return send(res, 404, { error: 'unknown card' });
				store.setArchived(key, params.action === 'archive');
				return send(res, 200, { ok: true });
			},
		},
		{
			method: 'DELETE',
			path: /^\/api\/cards\/card:(?<id>[^/]+)$/,
			async handler({ res, params }) {
				store.removeCard(decode(params.id));
				return send(res, 200, { ok: true });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/editor$/,
			async handler({ req, res, params }) {
				// Opens the session's folder, or one of its repositories, in the editor from the settings (plan P4).
				const c = findCard(decode(params.key));
				if (!c) return send(res, 404, { error: 'unknown card' });
				const b = (await readBody(req)) || {};
				const repos = await cardRepos(c, b.repo);
				let folder = c.cwd;
				if (b.repo) {
					if (!repos.some((r) => r.top === b.repo)) return send(res, 404, { error: 'not one of this session\'s repositories', code: 'not-listed' });
					folder = b.repo;
				}
				if (!folder || !isDir(folder)) return send(res, 409, { error: 'the session folder does not exist', code: 'no-folder' });
				try {
					await editor.open(store.load().settings.editor, folder);
					return send(res, 200, { ok: true, folder: tildify(folder) });
				} catch (e) {
					return send(res, 409, { error: e.message, code: 'editor-missing' });
				}
			},
		},
	];
};
