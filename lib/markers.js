// The marker lines an agent ends a reply with (`needs input: …`, `result: …`, `failed: …`). One parser for every
// provider (review CR-31): a marker inside a fenced code block or a `>` quote is an example, not the agent's state.
'use strict';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text after the last line that starts with `prefix`, outside code fences and quotes; null when none. */
function lastLine(text, prefix) {
	const re = new RegExp('^\\s*' + escape(prefix) + '\\s*(.+)$', 'i');
	let fence = null; // the opening fence (``` or ~~~) while inside a fenced block
	let found = null;
	for (const l of String(text || '').split('\n')) {
		const f = /^\s*(`{3,}|~{3,})/.exec(l);
		if (f) {
			if (!fence) fence = f[1][0];
			else if (f[1][0] === fence) fence = null;
			continue;
		}
		if (fence || /^\s*>/.test(l)) continue;
		const m = re.exec(l);
		if (m) found = m[1].trim();
	}
	return found;
}

module.exports = { lastLine };
