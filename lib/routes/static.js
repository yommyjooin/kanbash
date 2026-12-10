// The page, its scripts and icons (ADR 0006): no secret and no data in them, so no sign-in key. The page signs itself in.
'use strict';
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const MODULES = path.join(__dirname, '..', '..', 'node_modules');

// Browsers fetch the manifest and its icons without credentials (Phase 6a). Nothing here is private.
// /favicon.ico stays behind the key; a probe without it gets only an HMAC proof (CR-05, lib/routes/signin.js).
const OPEN_FILES = {
	'/manifest.webmanifest': [path.join(PUBLIC, 'manifest.webmanifest'), 'application/manifest+json'],
	...Object.fromEntries(['icon-192', 'icon-512', 'maskable-512', 'apple-touch-icon', 'favicon-32'].map((n) => [`/icons/${n}.png`, [path.join(PUBLIC, 'icons', `${n}.png`), 'image/png']])),
};

const STATIC = {
	'/': [path.join(PUBLIC, 'index.html'), 'text/html'],
	'/app.js': [path.join(PUBLIC, 'app.js'), 'text/javascript'],
	'/i18n.js': [path.join(PUBLIC, 'i18n.js'), 'text/javascript'],
	'/office-world.js': [path.join(PUBLIC, 'office-world.js'), 'text/javascript'],
	'/office.js': [path.join(PUBLIC, 'office.js'), 'text/javascript'],
	'/term-links.js': [path.join(PUBLIC, 'term-links.js'), 'text/javascript'],
	'/theme.js': [path.join(PUBLIC, 'theme.js'), 'text/javascript'],
	'/style.css': [path.join(PUBLIC, 'style.css'), 'text/css'],
	'/vendor/xterm.js': [path.join(MODULES, '@xterm/xterm/lib/xterm.js'), 'text/javascript'],
	'/vendor/xterm.css': [path.join(MODULES, '@xterm/xterm/css/xterm.css'), 'text/css'],
	'/vendor/addon-fit.js': [path.join(MODULES, '@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript'],
};

module.exports = ({ send }) =>
	Object.entries({ ...OPEN_FILES, ...STATIC }).map(([p, [file, type]]) => ({
		method: 'GET',
		path: p,
		auth: 'open',
		handler: ({ res }) => fs.readFile(file, (err, data) => (err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, data, type))),
	}));
