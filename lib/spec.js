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
	'- Keep a task list (TaskCreate/TaskUpdate) so progress is visible on the board.',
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

module.exports = { specPrompt, specUpdateMessage, UPDATE_LEAD };
