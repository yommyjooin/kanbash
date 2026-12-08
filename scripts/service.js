#!/usr/bin/env node
// Runs Kanbash as a background service that starts at login and restarts on exit (lib/service.js).
// Usage: node scripts/service.js install | uninstall | restart | status
'use strict';
const service = require('../lib/service');

const cmd = process.argv[2];
if (!service.impl) {
	console.error('A background service is supported on macOS (launchd) and Linux (systemd). On Windows, run `npm start`.');
	process.exit(1);
}
if (!['install', 'uninstall', 'restart', 'status'].includes(cmd)) {
	console.error('Usage: node scripts/service.js install | uninstall | restart | status');
	process.exit(2);
}
try {
	console.log(service.impl[cmd]());
} catch (e) {
	console.error(e.message);
	process.exit(e.status || 1);
}
