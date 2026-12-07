// Turns a card spec into the first prompt of a new session, so the session works to the same contract the board shows.
'use strict';

function list(title, items) {
	return items && items.length ? `## ${title}\n${items.map((x) => `- ${x}`).join('\n')}\n` : '';
}

function specPrompt(title, spec) {
	return [
		`# Task: ${title}\n`,
		spec.goal ? `${spec.goal}\n` : '',
		list('Do', spec.dos),
		list("Don't", spec.donts),
		list('Done when', spec.done),
		list('How the user will verify', spec.verify),
		'## Reporting',
		'- Keep a task list (TaskCreate/TaskUpdate) so progress is visible on the board.',
		'- When you need my decision or input, write a line starting with `needs input:` and stop.',
		'- When every "Done when" item holds, write a line starting with `result:` with a one-line outcome.',
	]
		.filter(Boolean)
		.join('\n');
}

module.exports = { specPrompt };
