// Kanbash settings from the environment. The project was called Claude Board before 0.2.0: its CLAUDE_BOARD_*
// variables and its ~/.claude-board data folder keep working, so an existing install needs no change.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

/** KANBASH_<name>, else the old CLAUDE_BOARD_<name>, else undefined. An empty value counts as set (TMUX='' = off). */
function env(name) {
	for (const k of ['KANBASH_' + name, 'CLAUDE_BOARD_' + name]) if (process.env[k] !== undefined) return process.env[k];
	return undefined;
}

/** The data folder: KANBASH_DIR, else ~/.kanbash; an existing ~/.claude-board is kept when ~/.kanbash does not exist. */
function dataDir() {
	return env('DIR') || defaultDataDir();
}

/** The data folder when no variable sets one: what a process with a bare environment (an MCP shim) finds too. */
function defaultDataDir() {
	const home = os.homedir();
	const dir = path.join(home, '.kanbash');
	const old = path.join(home, '.claude-board');
	return !fs.existsSync(dir) && fs.existsSync(old) ? old : dir;
}

/** Every variable the board reads, by its short name, for passing on to a service. */
const NAMES = ['PORT', 'ROOTS', 'CLAUDE', 'CODEX', 'OPENCODE', 'AGY', 'CODEX_DAYS', 'EXTRA_PATH', 'TMUX'];

module.exports = { env, dataDir, defaultDataDir, NAMES };
