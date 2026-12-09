// The automation flow (ADR 0004, CR-40): when the board runs a repository's start and cleanup commands, a template's
// check, the failure note to the agent and the auto review. lib/automations.js holds the switch, the allowed texts and
// the runner; this module decides when a trigger fires and what follows it.
'use strict';
const { isDir } = require('./repos');
const { resolve: resolveIdentity } = require('./identity');
const { tildify, splitWorktree } = require('./platform');

/**
 * The flow over its dependencies, so a test can drive it with stand-ins:
 * { store, automations, hosted, changes, typeIntoSession(jobId, { lead, body }), askCore(card, { question, agent }),
 *   changedNow(), findCard(key), lastCards() (the cards of the last board build) }.
 */
function createFlow({ store, automations, hosted, changes, typeIntoSession, askCore, changedNow, findCard, lastCards }) {
	/** The main checkout of a folder's repository: the key of its repository scripts. Outside git: the folder itself. */
	async function repoRootOf(dir) {
		if (!dir) return null;
		const out = isDir(dir) ? await changes.tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']) : null;
		const id = out && resolveIdentity(out);
		return id ? id.main : (splitWorktree(dir) || {}).repo || dir;
	}
	/** The board card behind a card: its own, its hosted task's, or the one that started its Claude job. */
	function boardCardOf(c, s = store.load()) {
		const id = c.boardCard || (c.hosted && c.hosted.boardCard);
		return s.cards.find((x) => (id && x.id === id) || (c.jobId && x.jobId === c.jobId)) || null;
	}
	/** The template a board card was made from (the New task form sends its id), with its automation. */
	function templateOf(bc, s = store.load()) {
		const id = bc && bc.options && bc.options.templateId;
		return (id && (s.templates || []).find((x) => x.id === id)) || null;
	}
	/** Where a task's commands run (A4): its worktree, else its folder. */
	const taskDir = (c, bc) => [c && c.worktree && c.worktree.path, c && c.cwd, bc && bc.runCwd, bc && bc.cwd].find((d) => d && isDir(d)) || null;
	/** The keys and board card ids a card has had: a run keeps the key of its moment (rekeys, R8). */
	function runMatcher(c, s) {
		const bc = boardCardOf(c, s);
		const keys = new Set([c.key, c.jobId, c.sessionId, c.boardCard && 'card:' + c.boardCard, c.hosted && 'card:' + c.hosted.boardCard, bc && 'card:' + bc.id].filter(Boolean));
		const ids = new Set([c.boardCard, c.hosted && c.hosted.boardCard, bc && bc.id].filter(Boolean));
		return (r) => keys.has(r.cardKey) || (r.boardCard && ids.has(r.boardCard));
	}
	const runView = (r) => ({ id: r.id, trigger: r.trigger, cmd: r.cmd.length > 300 ? r.cmd.slice(0, 300) + '…' : r.cmd, cwd: r.cwd, state: r.state, note: r.note || null, at: r.at, startedAt: r.startedAt, endedAt: r.endedAt, exit: r.exit, ask: r.ask || null, sent: r.sent || null });
	/**
	 * Each card's runs (newest first, ten at most) and its latest one for the chip. A review run waiting for the user's
	 * OK is an In Review item (A3); a start run waiting in a pane is answered there.
	 */
	function attachRuns(cards, s) {
		if (!s.runs.length) return;
		for (const c of cards) {
			const mine = s.runs.filter(runMatcher(c, s)).filter((r) => r.note !== 'replaced');
			if (!mine.length) continue;
			c.autoRuns = mine.slice(-10).reverse().map(runView);
			c.auto = c.autoRuns.find((r) => r.state === 'waiting' || r.state === 'running') || c.autoRuns[0];
			for (const r of mine) if (r.state === 'waiting' && !(r.ctx && r.ctx.pane)) (c.needs = c.needs || []).push({ kind: 'automation', text: r.cmd, id: `${c.key}:auto:${r.id}`, run: r.id });
		}
	}
	/**
	 * Review trigger (A7, A8): a new `result:` line on a card made from a template with an automation runs the check,
	 * then the auto review. Once per result line: the line's hash is kept per task in the data folder, so a restart or a
	 * rekey does not run it again.
	 */
	function reviewTriggers(cards, s) {
		for (const c of cards) {
			if (c.archived || c.kind === 'board') continue;
			const need = (c.needs || []).find((n) => n.kind === 'result' && String(n.id).includes(':result:'));
			if (!need) continue;
			const bc = boardCardOf(c, s);
			const a = templateOf(bc, s) && templateOf(bc, s).automation;
			if (!a || (!a.check && !a.review)) continue;
			const sig = String(need.id).split(':result:')[1];
			if (s.autoSeen[bc.id] === sig) continue;
			store.setAutoSeen(bc.id, sig);
			s.autoSeen[bc.id] = sig;
			reviewPipeline(c, bc, a, need).catch((e) => console.error('automation:', e.message));
		}
	}
	async function reviewPipeline(c, bc, a, need) {
		const ctx = { result: String(need.text).slice(0, 500) };
		if (!a.check) {
			if (!automations.enabled()) return automations.record({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: '', cwd: taskDir(c, bc), state: 'skipped', note: 'off', ctx });
			return autoReview(c, bc, a, ctx);
		}
		const cwd = taskDir(c, bc);
		// No task folder: never run the check in the board's own folder (CR-09).
		if (!cwd) return automations.record({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: a.check, cwd: null, state: 'skipped', note: 'no-folder', ctx });
		let b;
		try {
			b = automations.begin({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: a.check, cwd, ctx });
		} catch {
			return; // A10: a check for this task runs now
		}
		changedNow();
		if (b.go) afterCheck(await automations.exec(b.run));
	}
	/** After a check: a failure may go back to the agent (A7); a pass asks the reviewer (A8). Not after "Run again". */
	async function afterCheck(run) {
		changedNow();
		if (run.trigger !== 'review' || (run.ctx && run.ctx.rerun)) return;
		const c = cardOfRun(run);
		const bc = c && boardCardOf(c);
		const a = bc && templateOf(bc) && templateOf(bc).automation;
		if (!a) return;
		if (run.state === 'ok') return a.review ? autoReview(c, bc, a, run.ctx, run) : undefined;
		if (a.sendFailures) {
			const sent = await sendFailure(c, run).catch(() => false);
			automations.patch(run.id, { sent: sent || 'no-session' });
			changedNow();
		}
	}
	function cardOfRun(run) {
		return findCard(run.cardKey) || (run.boardCard && lastCards().find((x) => x.boardCard === run.boardCard || (x.hosted && x.hosted.boardCard === run.boardCard))) || null;
	}
	/** Types the last 60 lines of a failed check into the session (A7): a live hosted task, or a Claude background job. */
	async function sendFailure(c, run) {
		const { lead, body } = automations.failureMessage(run.cmd, automations.lastLines(run.id, 60));
		if (c.hosted && c.hosted.alive) return (await hosted.type(c.hosted.name, `${lead}\n\n${body}`)) ? 'hosted' : false;
		if (c.jobId) return typeIntoSession(c.jobId, { lead, body }).then(() => 'claude');
		return false;
	}
	/** A8: the normal Ask flow once, with the template's reviewer. The review card waits in Backlog for its start. */
	async function autoReview(c, bc, a, ctx, run) {
		const question = `Review these changes. List bugs and risks, with evidence.${ctx && ctx.result ? `\nThe task reported: result: ${ctx.result}` : ''}`;
		let ask = null;
		let note = null;
		try {
			const card = await askCore(c, { question, agent: a.review });
			ask = { agent: card.options.agent, card: card.id };
		} catch (e) {
			note = e.message;
		}
		if (run) automations.patch(run.id, { ask, ...(note ? { note } : {}) });
		else automations.record({ cardKey: c.key, boardCard: bc.id, trigger: 'review', cmd: '', cwd: taskDir(c, bc), state: ask ? 'ok' : 'fail', note, ask, ctx });
		changedNow();
	}

	/**
	 * A choice the pane shows in the board (A6): { type: 'choice', kind, id }; the page answers { type: 'choice', id,
	 * value }. kind 'allow': once | always | skip; kind 'failed': start | stop. Resolves null when the pane closes.
	 */
	const CHOICES = { allow: ['once', 'always', 'skip'], failed: ['start', 'stop'] };
	function paneChoice(ws, kind, id) {
		return new Promise((resolve) => {
			if (ws.readyState !== 1) return resolve(null);
			const onMsg = (raw) => {
				let m;
				try {
					m = JSON.parse(raw);
				} catch {
					return;
				}
				if (m.type !== 'choice' || m.id !== id || !CHOICES[kind].includes(m.value)) return;
				done(m.value);
			};
			const onClose = () => done(null);
			const done = (v) => {
				ws.off('message', onMsg);
				ws.off('close', onClose);
				resolve(v);
			};
			ws.on('message', onMsg);
			ws.on('close', onClose);
			ws.send(JSON.stringify({ type: 'choice', kind, id }));
		});
	}
	/**
	 * The repository start script before the agent starts (A6), in the pane. True: start the agent; false: do not.
	 * No script: true at once, as before automations.
	 */
	async function startScript(ws, say, bc, cwd, w) {
		const root = await repoRootOf(bc.cwd);
		const cmd = automations.repoScripts(root).start;
		if (!cmd) return true;
		if (w) store.patchCard(bc.id, { worktree: w }); // taskWorktree takes it again when this start stops here
		const dim = (t) => say(`\x1b[2m${t}\x1b[0m\n`);
		let b;
		try {
			b = automations.begin({ cardKey: 'card:' + bc.id, boardCard: bc.id, trigger: 'start', cmd, cwd, ctx: { pane: true } });
		} catch {
			say('The start command of this task runs already in another pane.\n');
			return false;
		}
		if (b.run.state === 'skipped') {
			dim('start command skipped: automations are off (Settings → Automations)');
			return true;
		}
		if (!b.go) {
			say(`\x1b[33mStart command for ${tildify(root)}, not allowed yet:\x1b[0m\n${cmd}\n`);
			changedNow();
			const d = await paneChoice(ws, 'allow', b.run.id);
			if (d !== 'once' && d !== 'always') {
				automations.decide(b.run, 'skip');
				if (d) dim('start command skipped');
				changedNow();
				return d === 'skip';
			}
			automations.decide(b.run, d);
		}
		dim(`$ ${cmd.split('\n')[0]}${cmd.includes('\n') ? ' …' : ''}  (start command in ${tildify(cwd)})`);
		changedNow();
		const run = await automations.exec(b.run, say);
		changedNow();
		if (run.state === 'ok') {
			dim('start command finished');
			return true;
		}
		say(`\x1b[31mstart command ${run.state === 'timeout' ? 'stopped at its time limit' : `failed (exit ${run.exit})`}\x1b[0m\n`);
		return (await paneChoice(ws, 'failed', run.id)) === 'start';
	}
	/**
	 * The repository cleanup script on Remove (A9), before the worktree goes, with the 2-minute limit. Never asks and
	 * never blocks: a text not allowed yet is skipped, a failure is reported. Lines go to the Remove output.
	 */
	async function cleanupScript(c, bc, dir, out) {
		const root = await repoRootOf((bc && bc.cwd) || c.repo || dir);
		const cmd = automations.repoScripts(root).cleanup;
		if (!cmd) return;
		let b;
		try {
			b = automations.begin({ cardKey: c.key, boardCard: bc && bc.id, trigger: 'remove', cmd, cwd: dir });
		} catch {
			return out.push('The cleanup command runs already; the removal goes on.');
		}
		if (b.run.state === 'skipped') return out.push('Cleanup command skipped: automations are off.');
		if (!b.go) {
			automations.skip(b.run, 'not-allowed');
			return out.push('Cleanup command skipped: its text is not allowed yet (Settings → Automations).');
		}
		const run = await automations.exec(b.run);
		changedNow();
		if (run.state === 'ok') return out.push('Ran the cleanup command.');
		out.push(`Cleanup command ${run.state === 'timeout' ? 'stopped at its time limit' : `failed (exit ${run.exit})`}; the removal goes on.\n${automations.lastLines(run.id, 5)}`);
	}
	function skipWaiting(id) {
		const r = automations.getRun(id);
		if (r && r.state === 'waiting' && !(r.ctx && r.ctx.pane)) automations.skip(r, 'user');
	}
	return { repoRootOf, boardCardOf, templateOf, taskDir, runMatcher, runView, attachRuns, reviewTriggers, reviewPipeline, afterCheck, cardOfRun, sendFailure, autoReview, paneChoice, startScript, cleanupScript, skipWaiting };
}

module.exports = { createFlow };
