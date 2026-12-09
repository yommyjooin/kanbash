// `npm run url`: prints a sign-in link with a one-time code (single use, 10 minutes), never the token (ADR 0005).
// The token would stay in browser history and terminal scrollback.
'use strict';
const fs = require('fs');
const path = require('path');
const { signInLink } = require('../lib/signin');
const { env, dataDir } = require('../lib/env');

const dir = dataDir();
const read = (name) => {
	try {
		return fs.readFileSync(path.join(dir, name), 'utf8').trim();
	} catch {
		return '';
	}
};
const token = read('token');
if (!/^[a-f0-9]{48}$/.test(token)) {
	console.error(`Kanbash has not run with this data folder yet (no token in ${dir}). Run npm start first.`);
	process.exit(1);
}
console.log(signInLink(Number(env('PORT') || read('port') || 4777), token));
console.log('The link works once, within 10 minutes.');
