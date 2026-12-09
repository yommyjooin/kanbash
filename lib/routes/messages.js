// The user's side of messages (Phase 4) and of In Review: asking one session to message another, closing inbox items,
// allowing or blocking a first message (S6), answering a question, and "Mark all results reviewed".
'use strict';
const events = require('../events');
const messages = require('../messages');
const { tildify } = require('../platform');

module.exports = ({ send, readBody, decode, store, board, lastCards, findCard, itemId, typeIntoSession, flow }) => {
	const { skipWaiting } = flow;
	// The lead is typed as the user's words; the message itself goes in as a paste (the content to forward).
	function converseMessage(to, text, reportBack) {
		const where = tildify(to.cwd);
		const lead =
			`Send a message to another local Claude session: the one named "${to.name}" (folder ${where}). ` +
			'Find it with ListAgents, then use SendMessage with the pasted text below as the message. ' +
			(reportBack ? 'When it replies, summarize the reply for me in a few lines.' : 'Do not wait for a reply.');
		return { lead, body: text };
	}
	return [
		{
			method: 'POST',
			path: '/api/converse',
			async handler({ req, res }) {
				// Asks one session to message another. The board cannot open a session-to-session channel itself:
				// it types an instruction into the sender, which uses ListAgents + SendMessage.
				const b = await readBody(req);
				const from = b && findCard(String(b.from || ''));
				const to = b && findCard(String(b.to || ''));
				const text = b ? String(b.message || '').trim().slice(0, 8000) : '';
				if (!from || !to || !text) return send(res, 400, { error: 'from, to and message are required' });
				if (from.key === to.key) return send(res, 400, { error: 'Pick two different sessions.', code: 'same-session' });
				if (!to.live)
					return send(res, 409, { error: 'The receiving session is not running. Open it to resume it first.', code: 'receiver-not-live' });
				const msg = converseMessage(to, text, !!b.reportBack);
				if (b.dryRun) return send(res, 200, { lead: msg.lead, body: msg.body });
				if (!from.jobId)
					return send(res, 409, { error: 'Only background sessions accept messages from the board.', code: 'not-background', lead: msg.lead, body: msg.body });
				await typeIntoSession(from.jobId, msg);
				return send(res, 200, { ok: true });
			},
		},
		{
			method: 'POST',
			path: '/api/review/done-results',
			async handler({ res }) {
				// PM-F18: "Mark all results reviewed". Only result checks; a question or an approval keeps its card in In Review.
				await board();
				let marked = 0;
				for (const c of lastCards()) {
					if (c.archived || c.column !== 'needs') continue;
					for (const n of c.needs || []) {
						if (n.kind !== 'result' || n.msg) continue;
						store.dismiss(itemId(c, n));
						marked++;
					}
				}
				await board();
				events.ping();
				return send(res, 200, { marked });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/inbox\/(?<id>[^/]+)\/dismiss$/,
			async handler({ res, params }) {
				const id = decode(params.id);
				// Phase 4 items close in messages.json: Mark as done closes a question unanswered, or blocks a first message.
				if (id.startsWith('msg:')) {
					// Already closed (another page, or an agent's answer) is fine; a failed save is an error (review R12).
					messages.close(id.slice(4));
					await board();
					events.ping();
					return send(res, 200, { ok: true });
				}
				// A run waiting for the user's OK: Mark as done skips it (A3), so it does not wait for ever.
				const auto = id.match(/:auto:([a-f0-9]{12})$/);
				if (auto) skipWaiting(auto[1]);
				else store.dismiss(id);
				return send(res, 200, { ok: true });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/messages\/(?<id>\w+)\/(?<action>allow|block|answer)$/,
			async handler({ req, res, params }) {
				// Phase 4, the user's side: allow or block a first message between two sessions (S6); answer a question.
				const b = (await readBody(req)) || {};
				try {
					const r = params.action === 'answer' ? messages.answer(params.id, String(b.text || '')) : messages.decide(params.id, params.action === 'allow');
					await board();
					events.ping();
					return send(res, 200, r);
				} catch (e) {
					return send(res, e.code === 'not-found' ? 404 : e.code === 'closed' ? 409 : 400, { error: e.message, code: e.code });
				}
			},
		},
	];
};
