#!/usr/bin/env node
// Stand-in for the `claude` CLI in tests. `agents --json --all` prints FAKE_CLAUDE_AGENTS (or FAKE_CLAUDE_AGENTS_FILE);
// `--version` prints 9.9.9.
// `mcp add|remove --scope user` edits mcpServers in $CLAUDE_CONFIG_DIR/.claude.json.
// With FAKE_CLAUDE_UNTRUSTED: `--bg …` fails until the folder is trusted; plain `claude` records the trust.
// `--bg …` appends its args and folder to FAKE_CLAUDE_BG_LOG (one JSON line) and prints a job id, when that is set.
// `-p` (the drafter) answers a JSON card.
// Anything else fails, so a test that reaches an unexpected command sees an error instead of a real agent.
'use strict';
const args = process.argv.slice(2);
function trusted(dir) {
	try {
		const j = JSON.parse(require('fs').readFileSync(require('path').join(process.env.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8'));
		return !!(j.projects && j.projects[dir] && j.projects[dir].hasTrustDialogAccepted);
	} catch {
		return false;
	}
}
if (args[0] === '--version') {
	console.log('9.9.9 (Claude Code)');
} else if (process.env.FAKE_CLAUDE_UNTRUSTED && args.length === 0) {
	// Interactive start: "accepts" the trust question for this folder like the real CLI does, then waits.
	const fs = require('fs');
	const file = require('path').join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
	const j = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
	j.projects = j.projects || {};
	j.projects[process.cwd()] = { ...(j.projects[process.cwd()] || {}), hasTrustDialogAccepted: true };
	console.log('Do you trust the files in this folder? 1. Yes, proceed');
	setTimeout(() => fs.writeFileSync(file, JSON.stringify(j)), 300);
	setInterval(() => {}, 1000);
} else if (args[0] === '--bg' && process.env.FAKE_CLAUDE_UNTRUSTED && !trusted(process.cwd())) {
	// The real CLI's answer for a folder whose trust question was never accepted (2.1.x).
	console.error(`Workspace not trusted. Run \`claude\` in ${process.cwd()} once and accept the trust prompt, then retry.`);
	process.exit(1);
} else if (args[0] === '--bg' && process.env.FAKE_CLAUDE_BG_LOG) {
	require('fs').appendFileSync(process.env.FAKE_CLAUDE_BG_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
	console.log('backgrounded · abc123def');
} else if (args[0] === 'mcp' && (args[1] === 'add' || args[1] === 'remove')) {
	// `mcp add --scope user [-e K=V]… <name> -- <command…>` / `mcp remove --scope user <name>`: mcpServers in .claude.json.
	const fs = require('fs');
	const file = require('path').join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
	const j = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
	j.mcpServers = j.mcpServers || {};
	const sep = args.indexOf('--');
	const name = args[1] === 'remove' ? args[args.length - 1] : args[sep - 1];
	if (args[1] === 'remove') {
		if (!j.mcpServers[name]) (console.error(`No MCP server found with name: ${name}`), process.exit(1));
		delete j.mcpServers[name];
	} else {
		// Like the real CLI: an existing name is refused. A file .fail-mcp-add makes adding the board's shim fail (review R9).
		if (j.mcpServers[name]) (console.error(`MCP server ${name} already exists in user config`), process.exit(1));
		if (fs.existsSync(require('path').join(process.env.CLAUDE_CONFIG_DIR, '.fail-mcp-add')) && args.some((x) => x.endsWith('mcp-stdio.js')))
			(console.error('fake add failure'), process.exit(1));
		const env = {};
		args.forEach((x, i) => x === '-e' && (env[args[i + 1].split('=')[0]] = args[i + 1].split('=')[1]));
		j.mcpServers[name] = { type: 'stdio', command: args[sep + 1], args: args.slice(sep + 2), env };
	}
	fs.writeFileSync(file, JSON.stringify(j, null, 2));
} else if (args[0] === '-p') {
	// The drafter: the prompt arrives on stdin; the answer is FAKE_CLAUDE_DRAFT or a fixed card, and the prompt goes to FAKE_CLAUDE_DRAFT_LOG.
	let input = '';
	process.stdin.on('data', (d) => (input += d));
	process.stdin.on('end', () => {
		if (process.env.FAKE_CLAUDE_DRAFT_LOG) require('fs').appendFileSync(process.env.FAKE_CLAUDE_DRAFT_LOG, JSON.stringify({ args, input }) + '\n');
		console.log(process.env.FAKE_CLAUDE_DRAFT || JSON.stringify({ title: 'Claude draft', goal: 'Drafted by Claude', doing: '', dos: ['claude do'], donts: [], done: ['claude done'], verify: [] }));
	});
} else if (args[0] === 'agents' && args.includes('--json')) {
	// FAKE_CLAUDE_AGENTS_FILE: the list is read on each call; a file that says FAIL makes the call fail.
	const f = process.env.FAKE_CLAUDE_AGENTS_FILE;
	const list = f ? require('fs').readFileSync(f, 'utf8') : process.env.FAKE_CLAUDE_AGENTS || '[]';
	if (list.trim() === 'FAIL') (console.error('fake-claude: agents failed'), process.exit(1));
	console.log(list);
} else {
	console.error(`fake-claude: unsupported command: ${args.join(' ')}`);
	process.exit(2);
}
