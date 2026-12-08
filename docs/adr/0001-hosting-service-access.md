# ADR 0001 — Hosting service access: opt-in, read-only, tokens in the OS keychain

- Status: Accepted (Gini, 2026-12-08: plan `docs/plans/changes-view.md` decisions D6–D8)
- Plan: `docs/plans/changes-view.md` → P8

## Summary

Claude Board reads open pull requests from GitHub, GitLab and Bitbucket Cloud. It is off by default per host. It only reads. Sign-in uses the service's own CLI, or a token the user puts into the OS keychain. The board never receives, stores or shows a token.

## Terms

| Term | Meaning |
| --- | --- |
| Host | The host name in a repository's remote URL, e.g. `bitbucket.org`, `github.example.com` |
| Service | The API that host speaks: `github`, `gitlab`, `bitbucket`, or `none` |
| Keychain item | Service `claude-board`, account `<host>` (macOS Keychain, Linux Secret Service); target `claude-board:<host>` (Windows Credential Manager) |

## Context

- Until P8 the board made no network calls. All its data came from local files and local git.
- The same-file warning (P5) cannot tell whether the other branch is already in review. A pull request makes a conflict more costly.
- The service cannot be known from the URL alone: self-hosted GitLab, GitHub Enterprise and Bitbucket Data Center use any host name.
- Bitbucket has no official CLI. GitHub and GitLab have `gh` and `glab`, which keep their own sign-in.
- The user's rule: credentials never pass through chat or the board's files.

## Decision

1. **Opt-in per host.** Settings → Hosting lists each host seen in the board's repositories with its detected service. No request goes to a host until the user turns it on. Default: off.
2. **Read-only.** The board lists open pull requests. It never comments, approves, merges or writes anything.
3. **Sign-in, in this order:**
   1. GitHub: `gh api --hostname <host>` when `gh` is installed and signed in.
   2. GitLab: `glab api --hostname <host>` when `glab` is installed and signed in.
   3. Otherwise (always for Bitbucket): the keychain item for the host.
4. **The user writes the keychain item in their own terminal.** Settings shows the command. The command prompts for the secret, so it is not in shell history. The board only reads the item, when a request needs it, and keeps it in memory for that request only.
5. **Token format.** Bitbucket Cloud: `email:api-token` (Atlassian API token, Basic auth) or an access token alone (Bearer). GitHub and GitLab: the token alone.
6. **Calls stay off the board poll.** Pull request lists are cached 5 minutes per repository and refreshed in the background, like the same-file check.
7. **No new dependency.** Keychain access uses the OS's own tools: `security` (macOS), `secret-tool` (Linux), PowerShell `CredRead` (Windows).

## Consequences

- A user who never opens Settings → Hosting gets no network traffic, as before.
- Self-hosted services work when the user picks the service. Bitbucket Data Center is not supported (different API).
- The web host is assumed to equal the git host. A server whose SSH host differs from its web host is not supported.
- On Linux without `secret-tool`, only `gh`/`glab` sign-in works.
- A token is visible to any process of the same OS user that can read the keychain item. This is the same exposure as `gh` and `glab` tokens.

## Decisions

| Date | Decision | Reason |
| --- | --- | --- |
| 2026-12-08 | Build P8, opt-in per host, off by default (D6) | Network calls need consent; the board was offline before |
| 2026-12-08 | Tokens only in the OS keychain, never the data folder or chat (D7) | The data folder is plain JSON; chat is logged |
| 2026-12-08 | Read-only pull request list (D8) | Writes to a hosting service are outside a local board's job |
| 2026-12-08 | The board reads keychain items but never writes them | The token then never crosses the board's HTTP API |

## How to check

1. Fresh data folder: open the board, wait 5 minutes. `lsof -i -a -p <board pid>` shows no outbound connections.
2. Settings → Hosting: each remote host appears once, switched off.
3. Turn a host on without sign-in: the row says how to sign in; no card shows a PR chip.
4. Add the keychain item with the shown command, press Check: the row says "signed in (keychain)". Cards whose branch has an open PR show a `PR #n` chip.
