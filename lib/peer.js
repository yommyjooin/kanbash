// The process at the other end of a 127.0.0.1 connection, and its parent chain (plan multi-agent Phase 4, review R7,
// ADR 0003). The board checks an agent's identity against these processes, not against what the request says.
'use strict';
const path = require('path');
const { execFile } = require('child_process');
const { ENV, IS_WIN } = require('./platform');

const run = (file, args, env = ENV) =>
	new Promise((resolve) =>
		execFile(file, args, { env, timeout: 5000, maxBuffer: 8 << 20 }, (err, out) => resolve({ ok: !err || (err.code === 1 && !!out), missing: !!err && err.code === 'ENOENT', out: String(out || '') })),
	);

/**
 * The pid of the client process of a connection whose client port is remotePort, or { error }. lsof lists both ends
 * of the connection; the end that is not this process is the client. 'unsupported': Windows or no lsof.
 */
async function clientPid(remotePort) {
	if (IS_WIN) return { error: 'unsupported' };
	const r = await run('lsof', ['-nP', `-iTCP@127.0.0.1:${Number(remotePort)}`, '-sTCP:ESTABLISHED', '-Fp']);
	if (r.missing) return { error: 'unsupported' };
	const pids = [...new Set(r.out.split('\n').filter((l) => /^p\d+$/.test(l)).map((l) => Number(l.slice(1))))].filter((p) => p !== process.pid);
	return pids.length === 1 ? { pid: pids[0] } : { error: pids.length ? 'many' : 'none' };
}

/** pid and its ancestors, nearest first: [{ pid, name }] (name = executable file name). At most `depth` entries. */
async function chain(pid, depth = 8) {
	const r = await run('ps', ['-axo', 'pid=,ppid=,comm=']);
	const procs = new Map();
	for (const line of r.out.split('\n')) {
		const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), name: path.basename(m[3].trim()) });
	}
	const out = [];
	for (let p = Number(pid); p > 1 && procs.has(p) && out.length < depth; p = procs.get(p).ppid) out.push({ pid: p, name: procs.get(p).name });
	return out;
}

// pid -> { at, ms }: a process's start time (ms, or null when no such process), kept a minute (CR-36).
const STARTS_TTL_MS = 60000;
const starts = new Map();
/** `ps` lstart text in UTC ("Tue Nov 10 09:10:32 2026", the form Claude Code writes as procStart) → ms, or NaN. */
const lstartMs = (text) => (/^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}$/.test(String(text || '').trim()) ? Date.parse(String(text).trim().replace(/\s+/g, ' ') + ' UTC') : NaN);

/**
 * Start times of processes: Map(pid -> ms, or null for no such process). One `ps -axo pid=,lstart=` call (UTC, C
 * locale) for the pids not cached. An empty Map where `ps` cannot answer (Windows): every start is unknown.
 */
async function startTimes(pids) {
	const out = new Map();
	if (IS_WIN) return out;
	const now = Date.now();
	const want = [...new Set(pids.map(Number).filter((p) => p > 0))];
	if (want.some((p) => !(starts.has(p) && now - starts.get(p).at < STARTS_TTL_MS))) {
		const r = await run('ps', ['-axo', 'pid=,lstart='], { ...ENV, TZ: 'UTC', LC_ALL: 'C' });
		if (!r.ok) return out;
		const seen = new Map();
		for (const line of r.out.split('\n')) {
			const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
			if (m) seen.set(Number(m[1]), lstartMs(m[2]));
		}
		for (const p of want) starts.set(p, { at: now, ms: seen.has(p) && Number.isFinite(seen.get(p)) ? seen.get(p) : null });
		if (starts.size > 1000) for (const [p, v] of starts) if (now - v.at >= STARTS_TTL_MS) starts.delete(p);
	}
	for (const p of want) if (starts.has(p)) out.set(p, starts.get(p).ms);
	return out;
}

/**
 * Whether a recorded start time (Claude Code's procStart) belongs to the live process with that pid: true, false (the
 * pid now runs another process, or none), or null when either side is unknown.
 */
function sameStart(recorded, actual) {
	const want = lstartMs(recorded);
	if (!Number.isFinite(want) || actual === undefined) return null;
	return actual === want;
}

module.exports = { clientPid, chain, startTimes, sameStart, lstartMs };
