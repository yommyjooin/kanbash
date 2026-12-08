// Token usage per agent from the agents' own session files (plan multi-agent Phase 1b). No network.
// Files are read incrementally (byte offset per file) into hour buckets; a week of transcripts can be hundreds of MB.
// Claude repeats one response on several lines with the same message id: each id counts once.
// Codex records a running total per session: usage in a window = the total's growth inside it.
'use strict';
const fs = require('fs');
const path = require('path');

const WEEK_MS = 7 * 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const hourOf = (iso) => Math.floor(Date.parse(iso) / HOUR_MS);

/** Every *.jsonl under dir (depth ≤ 4) changed in the last week. */
function recentFiles(dir, depth = 4) {
	const out = [];
	const since = Date.now() - WEEK_MS;
	const walk = (d, n) => {
		let ents;
		try {
			ents = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			const p = path.join(d, e.name);
			if (e.isDirectory() && n > 0) walk(p, n - 1);
			else if (e.isFile() && e.name.endsWith('.jsonl')) {
				try {
					const st = fs.statSync(p);
					if (st.mtimeMs >= since) out.push({ path: p, size: st.size });
				} catch {}
			}
		}
	};
	walk(dir, depth);
	return out;
}

/** Reads new bytes of a file, line by line. Resets when the file shrank (rewritten). */
async function readNew(f, e, onLine) {
	if (f.size < e.offset) Object.assign(e, fresh());
	if (f.size === e.offset) return;
	await new Promise((resolve) => {
		const s = fs.createReadStream(f.path, { start: e.offset, end: f.size - 1, encoding: 'utf8' });
		s.on('data', (chunk) => {
			const lines = (e.rest + chunk).split('\n');
			e.rest = lines.pop();
			for (const l of lines) onLine(l);
		});
		s.on('error', resolve);
		s.on('end', resolve);
	});
	e.offset = f.size;
}
const fresh = () => ({ offset: 0, rest: '', hours: new Map(), seen: new Set(), total: null });
const add = (e, hour, inp, out) => {
	const b = e.hours.get(hour) || { in: 0, out: 0 };
	b.in += inp;
	b.out += out;
	e.hours.set(hour, b);
};

// One tracker per agent: file path -> state.
function tracker(lineFn) {
	const files = new Map();
	let running = null;
	let doneAt = 0;
	async function scan(dir) {
		const list = recentFiles(dir);
		const keep = new Set(list.map((f) => f.path));
		for (const k of files.keys()) if (!keep.has(k)) files.delete(k);
		for (const f of list) {
			let e = files.get(f.path);
			if (!e) files.set(f.path, (e = fresh()));
			await readNew(f, e, (l) => lineFn(e, l));
		}
		doneAt = Date.now();
	}
	return {
		/** Starts a scan unless one runs; resolves when it ends. */
		refresh(dir) {
			if (!running) running = scan(dir).finally(() => (running = null));
			return running;
		},
		/** { day: {in,out}, week: {in,out}, ready } from the hour buckets. */
		summary() {
			const now = Math.floor(Date.now() / HOUR_MS);
			const day = { in: 0, out: 0 };
			const week = { in: 0, out: 0 };
			for (const e of files.values())
				for (const [h, b] of e.hours) {
					if (h > now - 24 * 7) {
						week.in += b.in;
						week.out += b.out;
					}
					if (h > now - 24) {
						day.in += b.in;
						day.out += b.out;
					}
				}
			return { day, week, ready: doneAt > 0, at: doneAt || null };
		},
		files,
	};
}

const claude = tracker((e, line) => {
	if (!line.includes('"usage"')) return;
	let x;
	try {
		x = JSON.parse(line);
	} catch {
		return;
	}
	const m = x.message;
	if (x.type !== 'assistant' || !m || !m.usage || !x.timestamp) return;
	if (m.id) {
		if (e.seen.has(m.id)) return;
		e.seen.add(m.id);
	}
	const u = m.usage;
	add(e, hourOf(x.timestamp), (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), u.output_tokens || 0);
});

let codexLimits = null; // newest rate_limits seen: { at, primary, secondary }
const codex = tracker((e, line) => {
	if (!line.includes('"token_count"')) return;
	let x;
	try {
		x = JSON.parse(line);
	} catch {
		return;
	}
	const p = x.payload || {};
	if (p.type !== 'token_count' || !x.timestamp) return;
	if (p.rate_limits && (!codexLimits || x.timestamp > codexLimits.at)) codexLimits = { at: x.timestamp, primary: p.rate_limits.primary || null, secondary: p.rate_limits.secondary || null };
	const t = p.info && p.info.total_token_usage;
	if (!t) return;
	const prev = e.total || { input_tokens: 0, output_tokens: 0 };
	const dIn = Math.max(0, (t.input_tokens || 0) - (prev.input_tokens || 0));
	const dOut = Math.max(0, (t.output_tokens || 0) - (prev.output_tokens || 0));
	e.total = t;
	if (dIn || dOut) add(e, hourOf(x.timestamp), dIn, dOut);
});

/** A rate-limit window as shown: used %, window length and reset time. */
const limit = (w) => w && { usedPercent: w.used_percent ?? null, windowMinutes: w.window_minutes ?? null, resetsAt: w.resets_at ? new Date(w.resets_at * 1000).toISOString() : null };

module.exports = {
	claude,
	codex,
	codexLimits: () => codexLimits && { at: codexLimits.at, primary: limit(codexLimits.primary), secondary: limit(codexLimits.secondary) },
};
