// Builds dist/claude-board-<version>.zip from the last commit: tracked files only, so node_modules,
// tokens and board data never get in. The receiver runs `npm install`, which builds node-pty for their OS.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();

try {
	git('rev-parse', '--git-dir');
} catch {
	console.error('pack needs a git checkout of claude-board.');
	process.exit(1);
}
if (git('status', '--porcelain')) console.warn('Warning: uncommitted changes are not in the zip. Commit them first to include them.');
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist', `claude-board-${version}.zip`);
git('archive', '--format=zip', '--prefix=claude-board/', '-o', out, 'HEAD');
console.log(`${path.relative(process.cwd(), out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB, commit ${git('rev-parse', '--short', 'HEAD')})`);
