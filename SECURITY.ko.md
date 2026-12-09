# 보안

[English](SECURITY.md) · **한국어**

## 취약점 제보

보안 문제는 공개 이슈로 올리지 말아 주세요. GitHub에서 비공개로 제보해 주세요: 저장소의 **Security** 탭 → **Report a vulnerability**. 버전이나 커밋, OS, 재현 방법을 적어 주세요.

일주일 안에 답을 드립니다. 수정은 새 릴리스로 나가고 [변경 기록](CHANGELOG.md)에 적습니다.

보안 수정은 `main`의 최신 릴리스에만 적용합니다.

## 위협 모델

Kanbash는 터미널을 열고 내 권한으로 에이전트(`claude`, `codex`, `opencode`, `agy`)를 실행합니다. 보드 토큰을 가진 사람은 누구든 내 권한으로, 내 모든 저장소에서 아무 명령이나 실행할 수 있습니다. 토큰을 SSH 키처럼 다루세요. 보드는 한 사람이 한 컴퓨터에서 쓰도록 만들었습니다.

## 규칙

| # | 규칙 | 적용 위치 | 어기면 |
| --- | --- | --- | --- |
| 1 | 서버는 `127.0.0.1`에서만 수신 | `server.js` `listen` | 네트워크에서 접근 불가 |
| 2 | 모든 API 요청에 `X-Kanbash-Key` 헤더의 로그인 키 필요. EventSource(`/api/stream`)와 터미널 WebSocket만 `?k=`로 보냄. 페이지, 스크립트, 아이콘에는 키가 필요 없음(데이터가 없음) ([ADR 0006](docs/adr/0006-sign-in-key-in-local-storage.md)) | `server.js` `keyOk` | 401 |
| 2a | 보드가 여는 브라우저는 토큰이 아니라 일회용 코드(`/?c=…`)를 받음. 코드는 한 번만, 60초 동안 쓸 수 있음(출력된 링크는 10분). 페이지가 `/api/signin`에서 코드를 로그인 키로 바꿔 `localStorage`에 30일 보관하고 주소창에서 코드를 지움 ([ADR 0005](docs/adr/0005-one-time-sign-in-code.md), [ADR 0006](docs/adr/0006-sign-in-key-in-local-storage.md)) | `lib/routes/signin.js`, `lib/signin.js`, `public/app.js` | 401 |
| 2c | 어떤 응답도 쿠키를 설정하지 않음. 예전 보드의 `cb_token` 쿠키로는 아무것도 열리지 않음. `/api/signin`이 한 번 키로 바꿔 주고 쿠키를 지움. 토큰을 교체하면 모든 키가 끝남 | `lib/routes/signin.js`, `lib/signin.js` `checkKey` | 401 |
| 2b | "이 포트에 우리 보드가 있나?" 확인은 토큰이나 키가 아니라 무작위 nonce를 보냄. 토큰을 가진 보드만 답할 수 있음 (HMAC-SHA256) | `lib/signin.js` `probe` | 다른 프로그램으로 취급 |
| 3 | `Host` 헤더는 `127.0.0.1:<port>` 또는 `localhost:<port>`만 (DNS 리바인딩 방어). URL을 해석하기 전에 확인 | `server.js` 요청 처리와 `upgrade` | 421 (HTTP), 403 (WebSocket) |
| 3a | 예상하지 못한 오류는 500으로 답하고 보드를 멈추지 않음. 1MB 넘는 본문은 413, 경로의 잘못된 `%` 이스케이프는 400 | `server.js` 오류 경계, `lib/http.js` `readBody`, `decode` | 500 / 413 / 400 |
| 4 | 다른 출처의 POST/PUT/DELETE 거부 | `server.js` `route`, `lib/http.js` `sameOrigin` | 403 |
| 5 | 터미널 WebSocket은 로그인 키(`?k=`)와 같은 출처의 `Origin` 필요 | `server.js` `upgrade` | 403 |
| 6 | 데이터 폴더는 0700, 파일(토큰, 보드 데이터, 서비스 로그)은 0600. 시작할 때마다 확인 | `lib/store.js` `secureDir` | — |
| 7 | 토큰은 출력하지 않음. 대화형 터미널과 `npm run url`은 일회용 코드가 든 링크(한 번만, 10분)를 받고, 서비스 로그에는 주소만 남음. 예전 `?t=<토큰>` 북마크도 아직 로그인됨 | `server.js` `shownUrl`, `scripts/url.js`, `lib/signin.js` `signInLink` | — |
| 8 | 세션 글은 화면에 보이기 전에 이스케이프 | `public/app.js` `esc` | — |
| 9 | 보드는 에이전트 파일을 스스로 쓰지 않음. 상태 훅은 "적용"을 두 번 누른 뒤에만, 백업을 먼저 만들고 `~/.claude/settings.json`과 `~/.codex/hooks.json`을 고침. 메시지 도구는 에이전트 자신의 `mcp add`를 실행 | `lib/hookconfig.js`, `lib/mcpconfig.js` | — |
| 10 | "세션 중지"와 "백그라운드 세션 모두 재시작"은 먼저 확인 | `public/app.js` | — |
| 11 | 에이전트는 보드 토큰을 받지 않음. 훅과 MCP 도구는 `/api/events`와 `/mcp`만 여는 에이전트 토큰(`events-token`)을 씀 | `lib/routes/agent.js` `agentToken` | 401 |
| 12 | `/mcp`는 브라우저를 거부. 도구 호출에는 호출한 프로세스와 맞는 세션 정보가 필요: 보드가 연결에서 그 프로세스를 찾고 부모 프로세스까지 확인 ([ADR 0003](docs/adr/0003-agent-identity-for-mcp-tools.md)) | `lib/routes/agent.js` (`/mcp`), `server.js` `identify`; `lib/peer.js` | 403 |
| 13 | 어떤 도구도 호출자의 신원을 인자로 받지 않음 | `lib/mcp.js` | — |
| 14 | 두 세션 사이의 첫 메시지는 내가 허용할 때까지 대기. 메시지 수에 제한이 있음 | `lib/messages.js` | 보류 / 도구 오류 |
| 15 | 태스크 하나는 한 번에 한 번만 시작. 같은 태스크를 시작하는 두 번째 창은 메시지를 받고 아무것도 시작하지 않음 | `server.js` `lockStart` | — |
| 16 | 보드가 세션에 입력하는 글에서는 줄바꿈과 탭을 뺀 제어 문자를 지움. 확인 명령의 출력이 붙여 넣기를 끝내고 키를 입력할 수 없음. 출력은 저장소에서 온 데이터라고 표시된 코드 블록으로 전달됨 ([ADR 0004](docs/adr/0004-automations-on-state-changes.md) A7) | `lib/panes.js` `cleanTyped`, `lib/automations.js` `failureMessage` | — |
| 17 | 카드 제목에는 제어 문자를 쓸 수 없음 (`POST /api/cards`, `propose_task`) | `lib/spec.js` `CONTROL_CHAR`, `lib/routes/cards.js`, `server.js` `runTool` | 400 `bad-title` |
| 18 | Windows: `.cmd` 셸 래퍼인 에이전트 CLI는 모든 인자를 따옴표로 감싸 `cmd.exe`로 실행. `" & \| < > ^ % !`나 줄바꿈이 든 인자는 거부하고 창에 오류를 보여 줌 | `lib/platform.js` `cmdLine` | 태스크가 시작되지 않음 |
| 19 | 터미널 링크는 파일과 폴더를 설정의 편집기에서만 열고, OS 기본 앱으로는 절대 열지 않음. OS 실행 명령(`-a` 없는 `open`, `xdg-open`, `start`)인 편집기 설정은 거부됨. URL은 http와 https만 염 | `lib/routes/open.js`, `lib/editor.js` `isOpener`, `public/term-links.js` | 409 `editor-opener`; 다른 스킴은 아무 일도 안 함 |

## 하지 말 것

- 포트를 밖으로 열지 마세요: ngrok, 터널, 포트 포워딩, 리버스 프록시, `0.0.0.0` 바인딩 모두 안 됩니다. 보드에는 TLS도 사용자 계정도 없습니다.
- 로그인 링크(`?c=…`, 또는 예전 `?t=…` 북마크)나 `token` 파일을 공유하지 마세요. 출력된 링크는 한 번만, 10분 안에 쓸 수 있습니다. 예전 `?t=` 링크에는 토큰 자체가 들어 있습니다.
- 다른 사람도 로그인하는 컴퓨터에서는, 내 홈 폴더를 나만 읽을 수 있는 경우가 아니면 보드를 실행하지 마세요.

## 토큰 교체

토큰이 새었을 수 있을 때 (어딘가에 붙여 넣음, 오래된 로그, 공용 컴퓨터):

1. `~/.kanbash/token`을 지웁니다 (또는 `$KANBASH_DIR/token`, 0.2.0 이전 설치는 `~/.claude-board/token`).
2. 재시작합니다: `npm run service:restart`, 또는 멈췄다가 `npm start`.
3. `npm run url`의 새 링크를 엽니다. 예전 로그인 키와 링크는 모두 동작하지 않습니다.

## 알려진 위험

| 위험 | 설명 |
| --- | --- |
| 세션 간 프롬프트 인젝션 | 악의적인 파일을 읽은 세션이 다른 세션에 지시를 보낼 수 있습니다. 받는 세션에는 "다른 세션에서 온 것"으로 표시되지만, 이는 힌트일 뿐 보장은 아닙니다 |
| 브라우저 확장 | 모든 사이트 권한이 있는 확장은 이 페이지를 읽고 조작할 수 있습니다 |
| 의존성 | `node-pty`, `ws`, `@xterm/*`, `package-lock.json`에 고정 |
| 내 계정으로 실행되는 다른 로컬 프로그램 | 토큰을 포함해 내 파일을 읽을 수 있습니다. 보드는 내 사용자 계정 자체로부터는 방어하지 않습니다 |
| 셸을 쓸 수 있는 에이전트 | 보드 토큰을 읽어 터미널을 열거나, 다른 세션의 프로세스 아래에서 프로그램을 실행해 그 세션인 척할 수 있습니다. 신원 확인은 정보만 고쳐 쓰는 모델을 막습니다. 첫 연락의 허용 / 차단으로 새로 생기는 세션 쌍을 매번 확인할 수 있습니다 |
| 보드와 같은 출처의 스크립트는 로그인 키를 읽을 수 있음 | 페이지는 키를 `localStorage`에 보관합니다. `http://127.0.0.1:<port>`에서 실행되는 스크립트(XSS)는 키를 읽어 최대 30일 동안 보드를 쓸 수 있습니다. 완화: 보드는 세션 글을 보여 주기 전에 모두 이스케이프합니다(규칙 8). 2026-12-09 코드 리뷰에서 XSS는 발견되지 않았습니다. 다른 포트와 사이트는 키를 읽을 수 없습니다 ([ADR 0006](docs/adr/0006-sign-in-key-in-local-storage.md)). 토큰을 교체하면 모든 키가 끝납니다 |
| [ADR 0006](docs/adr/0006-sign-in-key-in-local-storage.md) 이전 보드의 쿠키 | 예전 보드는 토큰을 `cb_token` 쿠키로 설정했고, 브라우저는 이 쿠키를 `127.0.0.1`의 모든 포트로 보냅니다. 업데이트한 보드를 처음 열면 쿠키가 지워집니다. 그 전이거나 의심스러우면 토큰을 교체하세요 |

## 지난 문제

- 0.1.1(2026-12-08) 이전에는 서비스 로그에 로그인 링크가 다른 로컬 사용자도 읽을 수 있게 저장되었습니다. 예전 버전을 서비스로 실행했다면 토큰을 교체하세요.
