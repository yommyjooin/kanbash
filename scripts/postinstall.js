// node-pty's macOS prebuild ships its spawn-helper without the execute bit; without it every terminal fails
// with "posix_spawnp failed". Windows and Linux builds need nothing here.
'use strict';
const fs = require('fs');
const path = require('path');

if (process.platform !== 'win32') {
	const dir = path.join(__dirname, '..', 'node_modules', 'node-pty', 'prebuilds');
	for (const d of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
		const f = path.join(dir, d, 'spawn-helper');
		try {
			if (fs.existsSync(f)) fs.chmodSync(f, 0o755);
		} catch {}
	}
}
