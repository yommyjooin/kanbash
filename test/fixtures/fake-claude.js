#!/usr/bin/env node
// Stand-in for the `claude` CLI in tests. `agents --json --all` prints FAKE_CLAUDE_AGENTS; `--version` prints 9.9.9.
// `--bg …` appends its args and folder to FAKE_CLAUDE_BG_LOG (one JSON line) and prints a job id, when that is set.
// Anything else fails, so a test that reaches an unexpected command sees an error instead of a real agent.
'use strict';
const args = process.argv.slice(2);
if (args[0] === '--version') {
	console.log('9.9.9 (Claude Code)');
} else if (args[0] === '--bg' && process.env.FAKE_CLAUDE_BG_LOG) {
	require('fs').appendFileSync(process.env.FAKE_CLAUDE_BG_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
	console.log('backgrounded · abc123def');
} else if (args[0] === 'agents' && args.includes('--json')) {
	console.log(process.env.FAKE_CLAUDE_AGENTS || '[]');
} else {
	console.error(`fake-claude: unsupported command: ${args.join(' ')}`);
	process.exit(2);
}
