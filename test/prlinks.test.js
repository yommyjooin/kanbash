'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { prLinks } = require('../lib/prlinks');

test('prLinks: GitHub, GitLab (subgroups), Bitbucket Cloud and Server, self-hosted', () => {
	const text = [
		'Opened https://github.com/acme/app/pull/12.',
		'MR: https://gitlab.example.com/group/sub/app/-/merge_requests/7 (draft)',
		'See <https://bitbucket.org/ws/app/pull-requests/3>',
		'Server: https://git.acme.io:7990/projects/APP/repos/app/pull-requests/45/overview',
		'Enterprise: https://github.acme.com/team/app/pull/9#discussion',
	].join('\n');
	assert.deepEqual(prLinks(text), [
		'https://github.com/acme/app/pull/12',
		'https://gitlab.example.com/group/sub/app/-/merge_requests/7',
		'https://bitbucket.org/ws/app/pull-requests/3',
		'https://git.acme.io:7990/projects/APP/repos/app/pull-requests/45',
		'https://github.acme.com/team/app/pull/9',
	]);
});

test('prLinks: no duplicates; issues, commits and bare hosts are not PRs', () => {
	assert.deepEqual(prLinks('https://github.com/a/b/pull/1 and again https://github.com/a/b/pull/1'), ['https://github.com/a/b/pull/1']);
	assert.deepEqual(prLinks('https://github.com/a/b/issues/1 https://github.com/a/b/commit/abc https://github.com/pull/1 https://gitlab.com/-/merge_requests/2'), []);
	assert.deepEqual(prLinks(null), []);
});
