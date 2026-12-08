#!/usr/bin/env node
// Stand-in for an agent process in the Phase 4 identity tests (ADR 0003): the MCP shim runs as its child with this
// process's stdio. `agent-holder.js <lock,lock|-> <shim> <args…>`. As Codex: run it through a symlink named `codex` to
// node (ps then shows the name codex); it holds each lock file open, as Codex holds its thread-writer locks. As Claude
// Code: the test writes <CLAUDE_CONFIG_DIR>/sessions/<its pid>.json, as Claude Code does for itself.
'use strict';
const fs = require('fs');
const { spawn } = require('child_process');

const [locks, ...shim] = process.argv.slice(2);
const fds = locks === '-' ? [] : locks.split(',').map((f) => fs.openSync(f, 'r'));
const child = spawn(process.execPath, shim, { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code || 0));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => (child.kill(), process.exit(0)));
setInterval(() => fds.length, 60000);
