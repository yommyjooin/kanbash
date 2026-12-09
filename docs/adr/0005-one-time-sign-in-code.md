# ADR 0005 — One-time sign-in code and a token-free port probe

- Status: **Proposed** (review batch 1b, 2026-12-09). Needs Gini's acceptance.
- Review: `docs/reviews/2026-12-09-code-review.md` → CR-05, CR-55
- 2026-12-09 (Gini, ADR 0006): a good code now leads to a sign-in key, not a cookie. The page posts the code to `/api/signin` and keeps the key in `localStorage`. Rules C3 and C4 and the `GET /?c=` row below are superseded.

## Summary

The board opens the browser with a one-time sign-in code, not with the token. The code works once, for 60 seconds. The board answers it with the usual cookie. "Is our board on this port?" sends a random nonce, not the token. Only a board that holds the token can answer the nonce. The printed sign-in link (`?t=<token>`) stays as it is: it goes only to your own terminal.

## Terms

| Term | Meaning |
| --- | --- |
| Token | The 48-hex secret in `<data>/token`. It opens the whole board |
| Sign-in link | ~~`http://127.0.0.1:<port>/?t=<token>`. Printed to an interactive terminal and by `npm run url`~~ 2026-12-09 (SEC ②): `http://127.0.0.1:<port>/?c=<code>` with a code that lives 10 minutes. Printed to an interactive terminal and by `npm run url`. `?t=<token>` is still accepted for old bookmarks |
| One-time code | `<expiry>.<nonce>.<mac>`: expiry in base 36 (ms), 32 hex nonce, mac = HMAC-SHA256(token, `signin:<expiry>.<nonce>`) |
| Probe | `GET /favicon.ico` with header `X-Kanbash-Probe: <32 hex nonce>` and no cookie |
| Proof | Header `X-Kanbash-Proof` = HMAC-SHA256(token, `probe:<nonce>`) |

## Context

1. `npm start --open` ran `open http://…/?t=<token>`. The token was in the argv of `open` (or `xdg-open`, `cmd start`). Every local user can read argv with `ps` while the process runs.
2. When the port was in use, the board asked `GET /favicon.ico` with `Cookie: cb_token=<token>`. The program on that port can belong to another OS user. It then got the token.
3. The desktop app (ADR 0002 rule 2) asked the saved port in the same way.

## Rules

| # | Rule | Where enforced | Status / failure |
| --- | --- | --- | --- |
| C1 | The URL that the board opens holds a one-time code, never the token | `server.js` `boardUrl` | — |
| C2 | A code is accepted once, before its expiry, and at most ~~60 s~~ 10 min (2026-12-09, SEC ②: printed links) ahead of the board's clock. The opened code still expires after 60 s | `lib/signin.js` `takeCode` | 401 |
| C3 | ~~A good code answers 302 to `/` with the cookie (`HttpOnly`, `SameSite=Strict`, 400 days)~~ 2026-12-09 (ADR 0006): `POST /api/signin { code }` answers 200 with a sign-in key (30 days). No cookie | `server.js` `signinRoute` | ~~302~~ 200 |
| C4 | ~~A used or expired code with a good cookie goes on to `/`. Without a cookie it answers 401 with a hint~~ 2026-12-09 (ADR 0006): a used or expired code answers 401; the page then goes on with a key from an earlier visit, or shows the sign-in screen | `server.js` `signinRoute`, `public/app.js` | ~~302 /~~ 401 |
| C5 | Used codes are kept in memory until they expire. A restart forgets them; their expiry still limits them to 60 s (opened code) or 10 minutes (printed link, 2026-12-09) | `server.js` `usedCodes` | — |
| P1 | The probe sends no cookie and no token | `lib/signin.js` `probe` | — |
| P2 | The board answers a probe with 204, the proof and its version. A malformed nonce gets 400 | `server.js` request handler | 204 / 400 |
| P3 | The prober accepts the board only when the proof matches its own HMAC of the nonce | `lib/signin.js` `probe` | Treated as another program |
| P4 | The `probe:` and `signin:` prefixes differ, so a proof can never be a sign-in code | `lib/signin.js` | — |

## API

| Method | Path | Request | Answer |
| --- | --- | --- | --- |
| ~~GET~~ | ~~`/?c=<code>`~~ | — | ~~302 to `/` with `Set-Cookie`; 302 without it when the cookie is already good; 401~~ (2026-12-09: `/` is the page for everyone; it posts the code to `/api/signin`, ADR 0006) |
| GET | `/favicon.ico` | Header `X-Kanbash-Probe: <nonce>`, no cookie | 204 with `X-Kanbash-Proof` and `X-Kanbash-Version`; 400 `bad probe` |
| GET | `/favicon.ico` | ~~Cookie~~ Header `X-Kanbash-Key` (ADR 0006) | 204 with `X-Kanbash-Version` (unchanged, ADR 0002) |

## Decisions

| Decision | Reason |
| --- | --- |
| The code is stateless (an HMAC with an expiry), not a list kept by the board | A second `npm start` finds a running board and must open it. Any process that can read the token file can make a code, so no request to the board is needed |
| The board keeps used nonces in memory only | A code lives 60 s. A restart within those 60 s is rare, and the code then still needs the token to make |
| ~~The printed `?t=` link stays~~ | ~~stdout of an interactive terminal is private to the user. `npm run url` and bookmarks depend on it. A service log gets the address without the token (security rule 7)~~ |
| 2026-12-09 (Gini, SEC ②): the start line and `npm run url` print a one-time code link that lives 10 minutes; the token is never printed. `?t=` stays accepted | The token in a link stays in browser history and terminal scrollback. A person copies a printed link, so 60 s is too short; 10 minutes and single use keep the risk small |
| The probe uses HMAC with a nonce, not a fixed header | A fixed answer can be copied. A nonce answer proves the token now, and shows nothing about it |
| The desktop app uses the same probe | It had the same flaw: it sent the cookie to the saved port |

## Consequences

- `ps` no longer shows the token when the board opens the browser.
- A program on a taken port no longer receives the token.
- A sign-in link opened after 60 s, or a second time, answers 401. ~~Run `npm run url` for a link that does not expire.~~ Run `npm run url` for a new link (2026-12-09: it also works once, within 10 minutes).
- ~~The cookie still goes to every port on `127.0.0.1` (README "Known risks", CR-55). This ADR does not change that.~~ 2026-12-09: ADR 0006 removes the cookie.

## How to check

1. `npm test` → `test/panes.test.js` (code and proof rules) and `test/robustness.test.js` (sign-in and probe on a board).
2. On a throwaway board: `npm start`, then `ps -ax | grep 'open http'` while the browser opens: the URL holds `?c=`, not the token.
3. Open the same `?c=` URL in a private window: ~~401~~ the sign-in screen (ADR 0006).
