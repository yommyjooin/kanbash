#!/usr/bin/env node
// Stand-in for a Codex process in the Phase 4 identity tests (ADR 0003). Run through a symlink named `codex` that
// points to node, so `ps` shows the name codex. `codex-holder.js <lock,lock|-> <shim> <args…>`: holds each lock file
// open, as Codex holds its thread-writer locks, then runs the MCP shim as its child with this process's stdio.
'use strict';
const fs = require('fs');
const { spawn } = require('child_process');

const [locks, ...shim] = process.argv.slice(2);
const fds = locks === '-' ? [] : locks.split(',').map((f) => fs.openSync(f, 'r'));
const child = spawn(process.execPath, shim, { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code || 0));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => (child.kill(), process.exit(0)));
setInterval(() => fds.length, 60000);
