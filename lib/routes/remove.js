// Stop and Remove for every agent: end a session the board owns, take it off the board, delete its worktree only
// when safe, keep the conversation.
'use strict';
const fs = require('fs');
const codex = require('../providers/codex');
const hosted = require('../hosted');
const worktrees = require('../worktrees');
const { isDir } = require('../repos');
const { runClaude, runCli, tildify, pathKey } = require('../platform');

module.exports = ({ send, readBody, decode, store, board, findCard, observedOf, flow }) => {
	const { boardCardOf, cleanupScript } = flow;
	/**
	 * Remove for a Codex card (observed or hosted) or a hosted opencode / Antigravity task. Order: check the board-made
	 * worktree first (a refusal changes nothing), stop the hosted terminal, keep the conversation (Codex: `codex archive`,
	 * the rollout moves to archived_sessions and `codex resume` still has it; others: the board archives the card), delete
	 * the worktree (branch kept), forget the task card. force 'keep' removes but keeps the worktree;
	 * 'ignored' also deletes the worktree's large ignored files (W7).
	 */
	async function removeHosted(res, c, b) {
		if (b.force !== undefined && b.force !== 'keep' && b.force !== 'ignored') return send(res, 400, { error: 'force must be keep or ignored' });
		const bc = store.load().cards.find((x) => x.id === (c.boardCard || (c.hosted && c.hosted.boardCard)));
		const ours = !!(c.hosted && c.hosted.alive);
		const out = [];
		const isCodex = c.agent === 'codex';
		if (isCodex && c.sessionId && !ours) {
			const w = await codex.writer(c.sessionId);
			// "Cannot tell" (review R15) asks for a confirm; the board's confirm sends writerUnknown: true.
			if (w && w.unknown && b.writerUnknown !== true)
				return send(res, 409, { error: 'Kanbash cannot tell whether another Codex process writes this session (no writer locks, or lsof failed).', code: 'writer-unknown' });
			if (w && !w.unknown)
				return send(res, 409, {
					error: `Another Codex process${w.pid ? ` (${w.command || 'codex'}, pid ${w.pid})` : ''} writes this session now. Close it there first.`,
					code: 'writer',
				});
		}
		if (isCodex && c.sessionId && !codex.CODEX_BIN) return send(res, 400, { error: 'Codex CLI not found: it archives the session', code: 'no-cli' });
		const wt = bc && bc.worktree;
		let removeWt = false;
		if (wt && fs.existsSync(wt.path) && b.force !== 'keep') {
			const w = (await worktrees.list(bc.cwd).catch(() => [])).find((x) => pathKey(x.path) === pathKey(wt.path));
			if (w && !w.safe) {
				const output = `Worktree ${tildify(wt.path)} (${wt.branch}) is not safe to delete: ${w.reason || w.state}.`;
				return send(res, 409, { error: output, code: 'rm-refused', output, offer: { keep: true } });
			}
			// W7: large ignored files and ignored folders go with the worktree; list them and ask first.
			const ig = w && b.force !== 'ignored' ? await worktrees.ignoredBig(wt.path) : [];
			if (ig.length) {
				const output = `Worktree ${tildify(wt.path)} holds ignored files that would be deleted with it: ${ig.map((x) => x.path).join(', ')}.`;
				return send(res, 409, { error: output, code: 'rm-refused', output, offer: { ignored: true, keep: true } });
			}
			removeWt = !!w;
		}
		if (c.hosted) {
			await hosted.kill(c.hosted.name);
			out.push('Stopped the hosted terminal.');
		}
		if (isCodex && c.sessionId) {
			const r = await new Promise((resolve) => runCli(codex.CODEX_BIN, ['archive', c.sessionId], { timeout: 30000 }, (err, o, e) => resolve({ err, text: `${o || ''}${e || ''}`.trim() })));
			if (r.err) return send(res, 502, { error: r.text || r.err.message, output: r.text });
			out.push(r.text || 'Archived the Codex session.');
		} else if (c.sessionId && observedOf(c)) {
			// Phase 5: opencode and agy can only delete a conversation. The board keeps it and archives its card.
			store.setArchived(c.key, true);
			out.push(`Kept the ${observedOf(c).label} conversation (${observedOf(c).resumeText(c)} continues it); its card is archived.`);
		}
		if (removeWt) {
			await cleanupScript(c, bc, wt.path, out); // A9: before the worktree goes; never blocks it
			try {
				await worktrees.remove(bc.cwd, wt.path, { ignoredOk: b.force === 'ignored' });
				out.push(`Deleted worktree ${tildify(wt.path)}; branch ${wt.branch} is kept.`);
			} catch (e) {
				out.push(`Kept worktree ${tildify(wt.path)}: ${e.message}`);
			}
		} else if (wt && fs.existsSync(wt.path)) out.push(`Kept worktree ${tildify(wt.path)} (${wt.branch}).`);
		if (bc) {
			store.removeCard(bc.id);
			if (bc.promptFile) fs.rmSync(bc.promptFile, { force: true });
		}
		board().catch(() => {});
		return send(res, 200, { ok: true, output: out.join('\n') });
	}

	// `claude rm` refuses when the worktree has unpushed commits or cannot be deleted, and names the override:
	// --discard-unpushed <commit>@<worktree-id> or --force-remove-worktree <worktree-id>. Kept per job for one confirm.
	const rmOffers = new Map();
	function rmOffer(output) {
		const d = /--discard-unpushed[\s=]+`?([0-9a-f]{7,64}@[\w.-]+)/.exec(output);
		const w = /--force-remove-worktree[\s=]+`?([\w.-]+)/.exec(output);
		return { discard: d ? d[1] : null, worktree: w ? w[1] : null };
	}
	return [
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/stop$/,
			async handler({ res, params }) {
				const c = findCard(decode(params.key));
				if (!c || !c.jobId) return send(res, 400, { error: 'only background sessions can be stopped here' });
				return runClaude(['stop', c.jobId], { timeout: 30000 }, (err, out, errOut) =>
					send(res, err ? 502 : 200, { output: String(out || errOut || (err && err.message)).trim() }),
				);
			},
		},
		{
			method: 'POST',
			path: /^\/api\/cards\/(?<key>[^/]+)\/remove$/,
			async handler({ req, res, params }) {
				// One Remove for every agent: end it when the board owns it, take it off the board, delete its worktree only
				// when safe, keep the conversation. Claude: `claude rm`. Codex: `codex archive`. Backlog card: the card.
				const key = decode(params.key);
				const c = findCard(key);
				if (!c) return send(res, 404, { error: 'unknown card' });
				const b = (await readBody(req)) || {};
				if (c.agent === 'codex' || c.hosted) return removeHosted(res, c, b);
				// Phase 5: an observed session the board did not start: nothing to end. Their own delete commands delete the
				// conversation, so Remove is not offered; Archive hides the card.
				if (observedOf(c)) return send(res, 400, { error: `Remove works on ${observedOf(c).label} tasks the board started. Archive hides this card.`, code: 'not-supported' });
				if (c.kind === 'board') {
					// A backlog card has no override; a force value is a client error, not a reason to skip the check (CR-56).
					if (b.force !== undefined) return send(res, 400, { error: 'a backlog card takes no force value' });
					store.removeCard(c.boardCard);
					return send(res, 200, { ok: true, output: 'Removed the backlog card.' });
				}
				if (!c.jobId || c.kind !== 'background')
					return send(res, 400, { error: 'An interactive Claude session ends in its own terminal (/exit). Archive hides its card.', code: 'not-removable' });
				const offer = rmOffers.get(c.jobId) || {};
				const args = ['rm', c.jobId];
				// An override flag is sent only with the value `claude rm` itself reported for this session, never one from the client.
				if (b.force === 'discard') {
					if (!offer.discard) return send(res, 409, { error: 'nothing to discard; remove again first', code: 'no-offer' });
					args.push('--discard-unpushed', offer.discard);
				} else if (b.force === 'worktree') {
					if (!offer.worktree) return send(res, 409, { error: 'no worktree to force; remove again first', code: 'no-offer' });
					args.push('--force-remove-worktree', offer.worktree);
				} else if (b.force !== undefined) return send(res, 400, { error: 'force must be discard or worktree' });
				// A9: the cleanup command before `claude rm` deletes the worktree; once per Remove, not again on its override.
				const pre = [];
				if (b.force === undefined && c.worktree && isDir(c.worktree.path)) await cleanupScript(c, boardCardOf(c), c.worktree.path, pre);
				return runClaude(args, { timeout: 60000 }, (err, out, errOut) => {
					const cli = `${out || ''}${errOut || ''}`.trim() || (err && err.message) || '';
					const output = [...pre, cli].filter(Boolean).join('\n');
					if (!err) {
						rmOffers.delete(c.jobId);
						return send(res, 200, { ok: true, output });
					}
					const next = rmOffer(cli);
					rmOffers.set(c.jobId, next);
					send(res, 409, { error: output, code: 'rm-refused', output, offer: { discard: !!next.discard, worktree: !!next.worktree } });
				});
			},
		},
	];
};
