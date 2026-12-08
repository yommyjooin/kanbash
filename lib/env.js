// Kanbash settings from the environment. The project was called Claude Board before 0.2.0: its CLAUDE_BOARD_*
// variables and its ~/.claude-board data folder keep working, so an existing install needs no change.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

/** KANBASH_<name>, else the old CLAUDE_BOARD_<name>, else undefined. */
function env(name) {
	const v = process.env['KANBASH_' + name];
	return v !== undefined && v !== '' ? v : process.env['CLAUDE_BOARD_' + name] || undefined;
}

/** The data folder: KANBASH_DIR, else ~/.kanbash; an existing ~/.claude-board is kept when ~/.kanbash does not exist. */
function dataDir() {
	const set = env('DIR');
	if (set) return set;
	const home = os.homedir();
	const dir = path.join(home, '.kanbash');
	const old = path.join(home, '.claude-board');
	return !fs.existsSync(dir) && fs.existsSync(old) ? old : dir;
}

/** Every variable the board reads, by its short name, for passing on to a service. */
const NAMES = ['PORT', 'ROOTS', 'CLAUDE', 'CODEX', 'CODEX_DAYS'];

module.exports = { env, dataDir, NAMES };
