// Process facts for the board lock and for automation process groups (CR-02, CR-10). A pid alone is not enough:
// after a restart or a crash the same pid can belong to another program, so callers also compare start times.
'use strict';
const { execFileSync } = require('child_process');

/** Whether a process with this pid exists. EPERM: it exists, but another user owns it. */
function alive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		return process.kill(pid, 0), true;
	} catch (e) {
		return e.code === 'EPERM';
	}
}

/** When a process started, in ms since the epoch (1 s resolution); null when unknown: no such process, or Windows. */
function startedMs(pid) {
	if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
	try {
		// LC_ALL=C: ps prints English day and month names, which Date.parse reads.
		const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
		const t = Date.parse(out);
		return Number.isFinite(t) ? t : null;
	} catch {
		return null;
	}
}

module.exports = { alive, startedMs };
