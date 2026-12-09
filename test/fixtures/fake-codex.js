#!/usr/bin/env node
// Stand-in for the `codex` CLI in tests. `--version` prints a version. `mcp add|remove|list` as the real CLI. `archive <id>` moves its rollout. `resume <id>` and a start (`[--model m]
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
	// `mcp add [--env K=V]… <name> -- <command…>`, `mcp remove <name>`, `mcp list --json`. The servers live in a side
	// file; config.toml is written in the real CLI's layout (checked against codex-cli 0.174.0), never parsed here.
	const side = path.join(process.env.CODEX_HOME, '.fake-mcp.json');
	const servers = fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')) : {};
	if (a[1] === 'list') {
		console.log(JSON.stringify(Object.entries(servers).map(([name, x]) => ({ name, enabled: true, transport: { type: 'stdio', command: x.command, args: x.args, env: Object.keys(x.env).length ? x.env : null } })), null, 2));
		process.exit(0);
	}
	if (a[1] === 'remove') {
		if (!servers[a[2]]) (console.error(`No MCP server named '${a[2]}' found.`), process.exit(1));
		delete servers[a[2]];
	} else {
		const sep = a.indexOf('--');
		const env = {};
		a.slice(2, sep - 1).forEach((x, i, l) => l[i - 1] === '--env' && (env[x.split('=')[0]] = x.split('=')[1]));
		servers[a[sep - 1]] = { command: a[sep + 1], args: a.slice(sep + 2), env };
	}
	fs.writeFileSync(side, JSON.stringify(servers));
	const q = (v) => JSON.stringify(v);
	fs.writeFileSync(
		path.join(process.env.CODEX_HOME, 'config.toml'),
		Object.entries(servers)
			.map(([name, x]) => `[mcp_servers.${name}]\ncommand = ${q(x.command)}\nargs = [${x.args.map(q).join(', ')}]\n` + (Object.keys(x.env).length ? `\n[mcp_servers.${name}.env]\n${Object.entries(x.env).map(([k, v]) => `${k} = ${q(v)}`).join('\n')}\n` : ''))
			.join('\n'),
	);
	console.log(a[1] === 'remove' ? `Removed global MCP server '${a[2]}'.` : `Added global MCP server '${a[a.indexOf('--') - 1]}'.`);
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
if (a[0] === 'exec') {
	// The drafter: `exec --sandbox read-only … --output-last-message <file> -` reads the prompt on stdin and writes only the answer to the file.
	const out = a[a.indexOf('--output-last-message') + 1];
	let input = '';
	process.stdin.on('data', (d) => (input += d));
	process.stdin.on('end', () => {
		if (process.env.FAKE_CODEX_DRAFT_LOG) fs.appendFileSync(process.env.FAKE_CODEX_DRAFT_LOG, JSON.stringify({ args: a, input }) + '\n');
		console.log('fake-codex exec progress noise');
		fs.writeFileSync(out, JSON.stringify({ title: 'Codex draft', goal: 'Drafted by Codex', doing: '', dos: ['codex do'], donts: [], done: ['codex done'], verify: [] }));
	});
	return;
}
// The real CLI keeps writer locks in this folder (Phase 2b); the board reads a missing folder as "cannot tell".
fs.mkdirSync(path.join(process.env.CODEX_HOME, 'thread-writer-locks'), { recursive: true });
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
