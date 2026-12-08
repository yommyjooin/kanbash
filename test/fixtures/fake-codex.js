#!/usr/bin/env node
// Stand-in for the `codex` CLI in tests: only `--version` works.
'use strict';
if (process.argv[2] === '--version') console.log('codex-cli 8.8.8');
else {
	console.error(`fake-codex: unsupported command: ${process.argv.slice(2).join(' ')}`);
	process.exit(2);
}
