#!/usr/bin/env node
// Stand-in for the `opencode` CLI in tests (Phase 5). `--version` prints a version. `-s <id>` prints what it got and
// keeps running like an interactive session. The tests write the session database themselves.
'use strict';
const a = process.argv.slice(2);
if (a[0] === '--version') {
	console.log('opencode v7.7.7');
	process.exit(0);
}
console.log(`fake-opencode ${a.join(' ')} in ${process.cwd()}`);
setInterval(() => {}, 60000);
