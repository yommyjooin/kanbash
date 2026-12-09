// Turns a card spec into prompts, so a session works to the same contract the board shows.
'use strict';

function list(title, items) {
	return items && items.length ? `## ${title}\n${items.map((x) => `- ${x}`).join('\n')}\n` : '';
}

function specSections(spec) {
	return [
		spec.goal ? `${spec.goal}\n` : '',
		list('Do', spec.dos),
		list("Don't", spec.donts),
		list('Done when', spec.done),
		list('How the user will verify', spec.verify),
	]
		.filter(Boolean)
		.join('\n');
}

const REPORTING = [
	'## Reporting',
	'- Keep your plan or todo list up to date with your own plan tool, so progress is visible.',
	'- When you need my decision or input, write a line starting with `needs input:` and stop.',
	'- When every "Done when" item holds, write a line starting with `result:` with a one-line outcome.',
].join('\n');

/** First prompt of a new session. `findRepoIn` set = the user does not know the repository. */
function specPrompt(title, spec, findRepoIn) {
	const find = findRepoIn
		? [
				'## Repository: unknown',
				`The user did not know which repository this task belongs to. You start in ${findRepoIn}.`,
				'1. Before changing anything, find the repository (or repositories) this task belongs to. Search names, READMEs, recent commits and code.',
				'2. State the chosen path and the evidence in one or two lines.',
				'3. If two or more candidates fit equally, list them and write `needs input:` with your recommendation, then stop.',
				'4. Work inside the chosen repository from then on.\n',
			].join('\n')
		: '';
	return [`# Task: ${title}\n`, find, specSections(spec), REPORTING].filter(Boolean).join('\n');
}

/**
 * Message for a running session after the user edits its card. `lead` is typed as the user's own words;
 * `body` goes in as a paste. A message that is only a paste is read as quoted material, not as an instruction.
 */
const UPDATE_LEAD =
	'Board update: treat the pasted task card below as the current contract for this session. Confirm in one or two lines what changes in your plan, then continue.';
function specUpdateMessage(spec) {
	return { lead: UPDATE_LEAD, body: specSections(spec) };
}

/**
 * Phase 2b "Ask the other agent": the first prompt of a read-only review. from: { agent, title, goal, cwd };
 * diff: { base, text, cut, untracked: [] } or null (no repository). The result: line puts the answer in In Review.
 */
const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode', antigravity: 'Antigravity CLI' };
function askPrompt(from, question, diff) {
	const out = [
		`# Review: ${from.title}\n`,
		`Another coding agent (${AGENT_NAMES[from.agent] || from.agent}) works on this task in ${from.cwd}. The user asks you for a second opinion.`,
		'This session is read-only: read files and run read-only commands, but do not edit, commit or push anything.\n',
	];
	if (from.goal) out.push(`## The task's goal\n${from.goal}\n`);
	out.push(`## Question\n${question}\n`);
	if (!diff) out.push('## Changes\nThe folder is not a git repository: read the files to see the work.\n');
	else {
		out.push(`## Changes against ${diff.base}${diff.cut ? ` (cut at ${diff.cut} characters; run \`git diff ${diff.from}\` for the rest)` : ''}`);
		out.push(diff.text ? '```diff\n' + diff.text + '\n```' : 'No changes to tracked files.');
		if (diff.untracked.length) out.push(`New files not in git yet: ${diff.untracked.join(', ')}`);
		out.push('');
	}
	out.push('Answer the question with evidence (file and line). End with one line: `result: <your verdict in one sentence>`.');
	return out.join('\n');
}

// A title becomes a CLI argument (`claude -n`, a branch name): no control characters (CR-07).
const CONTROL_CHAR = /[\x00-\x1f\x7f-\x9f]/;
/** A list field of a spec: an array, or one item per line; bullets cut, empties dropped, 30 at most. */
function cleanList(v) {
	return (Array.isArray(v) ? v : String(v || '').split('\n'))
		.map((x) => String(x).replace(/^\s*[-*]\s*/, '').trim())
		.filter(Boolean)
		.slice(0, 30);
}
/** A spec from a request or a drafter: the six fields, each cut to its size. */
function cleanSpec(b) {
	return {
		goal: String(b.goal || '').slice(0, 4000),
		doing: String(b.doing || '').slice(0, 1000),
		dos: cleanList(b.dos),
		donts: cleanList(b.donts),
		done: cleanList(b.done),
		verify: cleanList(b.verify),
	};
}

module.exports = { specPrompt, askPrompt, specUpdateMessage, UPDATE_LEAD, cleanSpec, CONTROL_CHAR };
