#!/usr/bin/env node
// Stand-in for the Antigravity CLI `agy` in tests (Phase 5). `--version` prints a version. `--conversation <id>`
// prints what it got and keeps running like an interactive session. The tests write the summaries database themselves.
'use strict';
const a = process.argv.slice(2);
if (a[0] === '--version') {
	console.log('1.9.9');
	process.exit(0);
}
console.log(`fake-agy ${a.join(' ')} in ${process.cwd()}`);
setInterval(() => {}, 60000);
