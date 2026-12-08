#!/usr/bin/env node
// Stand-in for the `codex` CLI in tests. `--version` prints a version. `resume <id>` and a start (`[--model m]
// <prompt>`) print what they got and keep running like an interactive session; a start also writes a rollout under
// CODEX_HOME for its folder, as the real CLI does.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const a = process.argv.slice(2);
if (a[0] === '--version') {
	console.log('codex-cli 8.8.8');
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
