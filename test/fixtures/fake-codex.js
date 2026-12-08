#!/usr/bin/env node
// Stand-in for the `codex` CLI in tests. `--version` prints a version. `mcp add|remove` edits config.toml. `archive <id>` moves its rollout. `resume <id>` and a start (`[--model m]
// <prompt>`) print what they got and keep running like an interactive session; a start also writes a rollout under
// CODEX_HOME for its folder, as the real CLI does.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let a = process.argv.slice(2);
// Global `-c key=value` overrides come first, as with the real CLI; a start or resume prints their keys on one line.
const cfg = [];
while (a[0] === '-c') (cfg.push(a[1]), (a = a.slice(2)));
if (a[0] === 'mcp') {
	// `mcp add [--env K=V]… <name> -- <command…>` and `mcp remove <name>`: a [mcp_servers.<name>] block in config.toml.
	const file = path.join(process.env.CODEX_HOME, 'config.toml');
	const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
	const name = a[1] === 'remove' ? a[2] : a[a.indexOf('--') - 1];
	const kept = text.replace(new RegExp(`\\[mcp_servers\\.${name}\\]\\n[\\s\\S]*?(?=\\n\\[|$)`), '').trim();
	if (a[1] === 'remove') {
		if (kept === text.trim()) (console.error(`No MCP server named '${name}' found.`), process.exit(1));
		fs.writeFileSync(file, kept ? kept + '\n' : '');
	} else {
		const cmd = a.slice(a.indexOf('--') + 1);
		fs.writeFileSync(file, `${kept ? kept + '\n\n' : ''}[mcp_servers.${name}]\ncommand = ${JSON.stringify(cmd[0])}\nargs = ${JSON.stringify(cmd.slice(1))}\n`);
	}
	process.exit(0);
}
if (cfg.length) console.log(`fake-codex config ${cfg.map((c) => c.split('=')[0]).join(' ')}`);
if (a[0] === '--version') {
	console.log('codex-cli 8.8.8');
	process.exit(0);
}
if (a[0] === 'archive') {
	// Like the real CLI: the rollout moves from sessions/ to archived_sessions/.
	const find = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(d, e.name)) : e.name.endsWith(`-${a[1]}.jsonl`) ? [path.join(d, e.name)] : []));
	const f = find(path.join(process.env.CODEX_HOME, 'sessions'))[0];
	if (!f) {
		console.error(`No session ${a[1]}`);
		process.exit(1);
	}
	fs.mkdirSync(path.join(process.env.CODEX_HOME, 'archived_sessions'), { recursive: true });
	fs.renameSync(f, path.join(process.env.CODEX_HOME, 'archived_sessions', path.basename(f)));
	console.log(`Archived session ${a[1]}.`);
	process.exit(0);
}
if (a[0] === 'resume') console.log(`fake-codex resume ${a[1]}`);
else {
	const id = crypto.randomUUID();
	const now = new Date();
	const dir = path.join(process.env.CODEX_HOME, 'sessions', String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'), String(now.getUTCDate()).padStart(2, '0'));
	fs.mkdirSync(dir, { recursive: true });
	const rec = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
	fs.writeFileSync(
		path.join(dir, `rollout-${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`),
		rec('session_meta', { id, timestamp: now.toISOString(), cwd: process.cwd(), cli_version: '8.8.8', originator: 'codex_cli_rs', source: 'cli' }) +
			rec('event_msg', { type: 'task_started', turn_id: 't1' }) +
			rec('event_msg', { type: 'user_message', message: a[a.length - 1] }),
	);
	console.log(`fake-codex start ${a.slice(0, -1).join(' ')} in ${process.cwd()}`);
}
setInterval(() => {}, 60000);
