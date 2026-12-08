// The process at the other end of a 127.0.0.1 connection, and its parent chain (plan multi-agent Phase 4, review R7,
// ADR 0003). The board checks an agent's identity against these processes, not against what the request says.
'use strict';
const path = require('path');
const { execFile } = require('child_process');
const { ENV, IS_WIN } = require('./platform');

const run = (file, args) =>
	new Promise((resolve) =>
		execFile(file, args, { env: ENV, timeout: 5000, maxBuffer: 8 << 20 }, (err, out) => resolve({ ok: !err || (err.code === 1 && !!out), missing: !!err && err.code === 'ENOENT', out: String(out || '') })),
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

module.exports = { clientPid, chain };
