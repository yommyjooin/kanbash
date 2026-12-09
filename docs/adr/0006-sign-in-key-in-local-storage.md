# ADR 0006 — Sign-in key in localStorage, sent in a header

- Status: **Accepted** (Gini, 2026-12-09: "localStorage + header").
- Review: `docs/reviews/2026-12-09-code-review.md` → CR-55
- Supersedes: the `cb_token` cookie (README security rule 2, ADR 0005 rules C3 and C4, ADR 0002 rule 6)

## Summary

The board no longer uses a cookie. The page trades a one-time code (or an old `?t=` link) at `/api/signin` for a sign-in key. The page keeps the key in `localStorage`, which the browser keeps apart per origin, port included. Every API request sends the key in the `X-Kanbash-Key` header. The key is an HMAC made with the token, good for 30 days. Rotating the token ends every key.

## Terms

| Term | Meaning |
| --- | --- |
| Token | The 48-hex secret in `<data>/token`. It makes codes and keys. It never leaves the machine's files and the board process |
| One-time code | ADR 0005: `<expiry>.<nonce>.<mac>`. 60 s when the board opens the browser, 10 min in a printed link. Single use |
| Sign-in key | `<id>.<expiry>.<mac>`: 16 hex id, expiry in base 36 (ms), mac = HMAC-SHA256(token, `key:<id>.<expiry>`). Good for 30 days |
| Key header | `X-Kanbash-Key: <key>` |
| Key query | `?k=<key>`. Only for EventSource (`/api/stream`) and WebSocket (`/pty`), which cannot send a header |
| Old cookie | `cb_token=<token>`, set by boards before this ADR |

## Context

1. Browsers send a cookie for `127.0.0.1` to every port on that host. Cookies ignore ports (CR-55).
2. Any local web server that the user's browser visits on another port therefore got the `cb_token` cookie, which was the token itself. `SameSite=Strict` does not help: every port on `127.0.0.1` is the same site.
3. `localStorage` is kept per origin. The origin holds the port, so a server on another port cannot read it.
4. The board has no CORS. A page on another origin can send a request with a custom header only after a CORS preflight, which the board does not answer. So the header also blocks CSRF.

## Rules

| # | Rule | Where enforced | Status / failure |
| --- | --- | --- | --- |
| K1 | The page, its scripts, styles, icons and manifest need no key. They are files from `public/` and `node_modules`, served as they are, with no data and no secret | `server.js` `route`, `STATIC`, `OPEN_FILES` | 200 |
| K2 | Every other request needs a good key in the key header. `/api/events` and `/mcp` keep the agent token instead (README rule 11) | `server.js` `keyOk` | 401 `{ code: 'signin' }` |
| K3 | Only `GET /api/stream` and the `/pty` WebSocket accept the key query | `server.js` `route`, `upgrade` | 401 / 403 |
| K4 | A key is good when its mac matches the current token, it has not expired, and its expiry is at most 30 days ahead. The mac is compared with `timingSafeEqual` | `lib/signin.js` `checkKey` | 401 |
| K5 | No answer sets a cookie. `/api/signin` deletes an old cookie in each answer to a request that carries one (`Set-Cookie: cb_token=; Max-Age=0; Path=/`) | `server.js` `signinRoute` | — |
| K6 | The old cookie opens nothing but `/api/signin`, where it is traded for a key once (it is deleted in the same answer) | `server.js` `signinRoute` | 401 elsewhere |
| K7 | `/api/signin` is POST only, from the same origin or no origin | `server.js` `signinRoute` | 405 / 403 |
| K8 | The Host allowlist and the Origin check stay as they are (README rules 3, 4, 5) | `server.js` | 421 / 403 |
| K9 | The board never logs a key, code or token. A logged URL has `k`, `c` and `t` blanked | `server.js` `logUrl` | — |
| K10 | The page removes `c` and `t` from the address with `history.replaceState` before it signs in | `public/app.js` `signedIn` | — |
| K11 | Without a good key the page shows a sign-in screen: "Run `npm run url` in the Kanbash folder and open the link." (KO and EN) | `public/app.js` `showSignIn`, `index.html` `#signinModal` | — |

## API

| Method | Path | Request | Answer |
| --- | --- | --- | --- |
| POST | `/api/signin` | `{ code }`, or `{ token }` (an old `?t=` link), or `{}` with the old cookie | 200 `{ key, expires }`; 401 `{ code: 'signin' }`; 405; 403 |
| any | `/api/*` but `/api/events` | Header `X-Kanbash-Key` | As before; 401 `{ code: 'signin' }` without a good key |
| GET | `/api/stream?k=<key>` | — | The event stream; 401 |
| GET (upgrade) | `/pty?…&k=<key>` | Same-origin `Origin` | The terminal; 403 |
| GET | `/`, `/app.js`, `/style.css`, … | — | The file, to anyone |

`/api/events` and `/mcp` keep the agent token (README rule 11). They never took the cookie.

## Clients

| Client | How it signs in |
| --- | --- |
| Browser page | `?c=` or `?t=` from the address → `/api/signin` → `localStorage` item `kanbash_key`. Every `fetch` through `api()` and the run log sends the header. The terminal pop-out window shares the key (same origin) |
| Desktop app | Opens the window with `/?c=<code>`, made from the token file. Its own tray poll sends a key it makes from the token file. Once a day it writes a fresh key into the open windows. At start it deletes the cookie it set before |
| `npm run url`, start line | A link with a one-time code (ADR 0005, 10 min) |
| Hooks, MCP shim | The agent token, unchanged |
| Tests | `test/helpers.js` makes a key from the token and sends the header; WebSocket tests send `k` |

## Decisions

| Decision | Reason |
| --- | --- |
| `localStorage` + header, not a cookie (Gini, 2026-12-09) | `localStorage` is kept apart per port; a cookie for `127.0.0.1` is not |
| The key is stateless (an HMAC with an expiry), not a list in the board | A second process that reads the token file (the desktop app) can make a key without asking the board. Rotating the token ends all keys at once |
| 30 days | A bookmark keeps working for a month. A leaked key ends by itself |
| The key query only on EventSource and WebSocket | Browsers cannot set headers there. A URL is more likely to reach a log; those two URLs are same-origin and never shown |
| The static files are public | They hold no data. The page must load to show the sign-in screen and to read the code |
| The old cookie is traded once at `/api/signin`, not accepted elsewhere | Users who signed in before keep working after the update, and the cookie leaves the browser at the first visit |
| `?t=` stays accepted, through `/api/signin` | Old bookmarks hold it. The page removes it from the address at once |
| The run log is read with `fetch` and the header | It was already shown in a modal; there is no link that the browser navigates to |
| No key renewal in the page | Fewer moving parts. After 30 days the page asks for `npm run url`. The desktop app renews its own windows |

## Consequences

- A local web server on another port no longer receives anything from the board. CR-55 is closed for new sign-ins.
- A browser that still holds the old cookie keeps sending it to other ports until its first visit to the board after the update. Rotating the token makes it worthless at once.
- A script that runs on the board's own origin can read the key (XSS). Session text is escaped before it is shown (README rule 8); the 2026-12-09 review found no XSS.
- The key works for 30 days after the sign-in. Then the page shows the sign-in screen.
- A browser profile that clears site data on exit needs a new link at each start.

## How to check

1. `npm test` → `test/signin.test.js`: header, query, cookie, expiry, old token, migration, no cookie set, token rotation.
2. On a throwaway board: open a link from `npm run url`. The address bar loses `?c=`. Reload, and open a new tab on `http://127.0.0.1:<port>/`: both work.
3. In the browser's dev tools: `document.cookie` holds no `cb_token`; Application → Cookies is empty for the board origin.
4. Open the same link again in a private window: the sign-in screen shows.
