// Pull/merge request links in agent text, on any host (plan multi-agent 1c). Matched by path shape, so self-hosted
// GitHub, GitLab and Bitbucket Server work too:
//   GitHub            https://<host>/<owner>/<repo>/pull/<n>
//   GitLab            https://<host>/<group>[/<sub>…]/<repo>/-/merge_requests/<n>
//   Bitbucket Cloud   https://bitbucket.org/<workspace>/<repo>/pull-requests/<n>
//   Bitbucket Server  https://<host>/projects/<KEY>/repos/<repo>/pull-requests/<n>
'use strict';

const SEG = "[^\\s/<>\"'()\\[\\]`]+";
const PR_LINK = new RegExp(`https?://[A-Za-z0-9.-]+(?::\\d+)?(?:/${SEG})+?/(?:pull|-/merge_requests|pull-requests)/\\d+`, 'g');

/** Every PR/MR link in text, without duplicates, in order of appearance. */
function prLinks(text) {
	return [...new Set(String(text || '').match(PR_LINK) || [])];
}

module.exports = { PR_LINK, prLinks };
