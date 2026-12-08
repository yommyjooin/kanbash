'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRemote, detect } = require('../lib/hosting');

test('parseRemote: https, ssh and scp-style URLs give host and path', () => {
	const cases = [
		['https://github.com/acme/app.git', { host: 'github.com', path: 'acme/app' }],
		['https://user@bitbucket.org/acme/app.git', { host: 'bitbucket.org', path: 'acme/app' }],
		['git@github.com:acme/app.git', { host: 'github.com', path: 'acme/app' }],
		['ssh://git@gitlab.example.com:2222/group/sub/app.git', { host: 'gitlab.example.com', path: 'group/sub/app' }],
		['GIT@GitHub.com:Acme/App', { host: 'github.com', path: 'Acme/App' }],
	];
	for (const [url, want] of cases) assert.deepEqual(parseRemote(url), want, url);
});

test('parseRemote: SSH-only aliases map to the web host', () => {
	assert.equal(parseRemote('git@ssh.bitbucket.org:acme/app.git').host, 'bitbucket.org');
	assert.equal(parseRemote('ssh://git@ssh.github.com:443/acme/app.git').host, 'github.com');
	assert.equal(parseRemote('git@altssh.gitlab.com:acme/app.git').host, 'gitlab.com');
});

test('parseRemote: a local path or a one-part path is not a hosted repository', () => {
	for (const url of ['/srv/git/app.git', '', null, 'https://github.com/app', 'file:///tmp/x']) assert.equal(parseRemote(url), null, String(url));
});

test('detect: service from the host name; self-hosted gives none', () => {
	assert.equal(detect('github.com'), 'github');
	assert.equal(detect('github.acme.com'), 'github');
	assert.equal(detect('gitlab.com'), 'gitlab');
	assert.equal(detect('gitlab.acme.io'), 'gitlab');
	assert.equal(detect('bitbucket.org'), 'bitbucket');
	assert.equal(detect('git.acme.com'), 'none');
});
