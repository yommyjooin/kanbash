// Card labels (plan multi-agent Phase L): free text the user puts on cards to group work without an issue tracker.
// Stored in the board's own data only; never written to a repository or an agent's files.
'use strict';

const MAX_LABELS = 8;
const MAX_LEN = 32;

/**
 * Labels from a list or a comma-separated string: trimmed, inner spaces collapsed, duplicates dropped (case ignored).
 * Returns the clean list, or null when the input breaks a limit (the caller answers 400).
 */
function cleanLabels(input) {
	if (input === undefined || input === null || input === '') return [];
	const raw = typeof input === 'string' ? input.split(',') : Array.isArray(input) ? input : null;
	if (!raw) return null;
	const out = [];
	const seen = new Set();
	for (const x of raw) {
		if (typeof x !== 'string') return null;
		const l = x.trim().replace(/\s+/g, ' ');
		if (!l) continue;
		if (l.length > MAX_LEN || /[\u0000-\u001f\u007f,]/.test(l)) return null;
		if (seen.has(l.toLowerCase())) continue;
		seen.add(l.toLowerCase());
		out.push(l);
	}
	return out.length > MAX_LABELS ? null : out;
}

module.exports = { cleanLabels, MAX_LABELS, MAX_LEN };
