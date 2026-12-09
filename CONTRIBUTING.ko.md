# Kanbash에 기여하기

[English](CONTRIBUTING.md) · **한국어**

관심 가져 주셔서 고맙습니다. 버그 제보, 아이디어, 문서 수정, 풀 리퀘스트 모두 환영합니다.

## 시작하기 전에

- **버그**: OS, Node 버전, `claude --version`, 그리고 무엇을 봤는지 적어 [이슈](https://github.com/yommyjooin/kanbash/issues/new/choose)를 열어 주세요. 버그 상당수는 에이전트 업데이트로 파일 형식이 바뀌어서 생깁니다. 쓰고 있는 에이전트와 버전을 꼭 적어 주세요.
- **기능**: 작은 수정보다 큰 것은 먼저 이슈를 열어 주세요. 코드를 쓰기 전에 방향을 맞추기 위해서입니다.
- **보안 문제**: 이슈로 올리지 마세요. [SECURITY.ko.md](SECURITY.ko.md)를 보세요.

## 개발 환경

```bash
git clone https://github.com/yommyjooin/kanbash.git
cd kanbash
npm install
KANBASH_PORT=4778 KANBASH_DIR=/tmp/kanbash-dev npm start
```

포트와 데이터 폴더를 따로 쓰면 평소 쓰는 보드와 개발용 보드가 섞이지 않습니다. 빌드 단계는 없습니다. 파일을 고치고 서버를 재시작하면 됩니다 (`public/`은 페이지 새로고침).

## 프로젝트 구조

| 경로 | 내용 |
| --- | --- |
| `server.js` | HTTP + WebSocket 서버, API, 터미널 pty, `/mcp` |
| `lib/collect.js` | `claude agents`와 `~/.claude`에서 Claude Code 세션 읽기 |
| `lib/providers/` | 다른 에이전트: `codex.js`, `opencode.js`, `antigravity.js` (`observed.js`는 SQLite 리더들의 공통 부분) |
| `lib/agents.js`, `lib/usage.js`, `lib/instructions.js` | 설정 → 에이전트: 버전, 토큰 사용량, 규칙 파일 |
| `lib/hosted.js` | 보드 전용 소켓의 tmux에서 도는 호스팅 태스크 |
| `lib/changes.js`, `lib/snapshot.js`, `lib/turns.js`, `lib/touched.js` | git 변경 사항, 마지막 턴 스냅샷 |
| `lib/overlap.js`, `lib/hosting.js`, `lib/prlinks.js` | 같은 파일 경고, 켜야 동작하는 풀 리퀘스트 조회, 에이전트 글의 PR 링크 |
| `lib/worktrees.js`, `lib/identity.js` | 워크트리 목록·추가·안전한 삭제, git common dir 하나당 저장소 하나 |
| `lib/mcp.js`, `lib/messages.js`, `lib/peer.js`, `lib/mcpconfig.js` | 에이전트용 메시지 도구, 메시지 저장, 호출자 신원 확인, "메시지 연결" |
| `lib/events.js`, `lib/hookconfig.js` | 에이전트 훅의 상태 이벤트, "상태 연결" |
| `lib/store.js`, `lib/labels.js`, `lib/spec.js` | 보드 데이터, 라벨, 스펙 프롬프트 |
| `lib/platform.js`, `lib/env.js`, `lib/service.js` | OS 차이, 환경 변수, 백그라운드 서비스 |
| `public/` | 브라우저 앱: 프레임워크 없는 HTML, CSS, JavaScript. `office.js`와 `office-world.js`가 오피스를 그림 |
| `public/i18n.js` | 모든 UI 문구, 한국어와 영어 |
| `desktop/` | Electron 데스크톱 앱. 빌드 도구는 이 폴더 안에만 |
| `scripts/` | `mcp-stdio.js`와 `notify.js`(에이전트가 실행), 서비스, 워크트리, 스모크 실행, zip, 아이콘 |
| `test/` | `node:test` 테스트. `test/fixtures/`에 가짜 에이전트 CLI |
| `docs/adr/` | 아키텍처 결정 기록 |

## 지침

- **빌드 단계 없음, 의존성 최소.** 서버는 순수 Node(20+), `public/`은 순수 브라우저 JavaScript입니다. 의존성을 추가하려면 먼저 이슈에서 물어봐 주세요.
- **에이전트 파일은 방어적으로 읽기.** 내부 형식이라 예고 없이 바뀝니다. 필드가 없거나 이름이 바뀌면 오류가 아니라 빠진 정보로 보여야 합니다.
- **에이전트 파일을 스스로 쓰지 않기.** 사용자 모르게 저장소를 바꾸는 git 명령(add, commit, stash, checkout)도 실행하지 않습니다. 보드 상태는 데이터 폴더에 둡니다. 에이전트 설정은 두 번 누르는 "적용"으로만 바꿉니다 (SECURITY.ko.md 규칙 9).
- **보안 규칙 지키기**: [SECURITY.ko.md](SECURITY.ko.md#규칙). 서버, 토큰, WebSocket을 건드리는 변경은 규칙이 여전히 지켜진다는 설명을 풀 리퀘스트에 적어 주세요.
- **두 언어 모두.** 새 UI 문구는 `public/i18n.js`의 `ko`와 `en`에 모두 넣습니다. 문서도 영어·한국어 파일이 둘 다 있으면 둘 다 고칩니다 (`README.md` / `README.ko.md`, `docs/reference.md` / `docs/reference.ko.md`). 한쪽 언어를 못 쓰면 풀 리퀘스트에 적어 주세요. 도와드리겠습니다.
- **스타일**: 탭, 작은따옴표, 세미콜론, 한 줄 140자 안팎. 주변 코드에 맞춰 주세요.

## 변경 확인

| 명령 | 확인하는 것 | 필요한 것 |
| --- | --- | --- |
| `npm test` | 파서와 HTTP API. 테스트 파일마다 임시 홈 폴더와 가짜 에이전트 CLI(`test/fixtures/`)로 자기 보드를 띄움 | Node와 git. 일부 테스트는 tmux와 `sqlite3`가 필요하고, 없으면 건너뜀 |
| `npm run smoke` | 설치되어 로그인된 에이전트마다 짧은 프롬프트 하나를 보내고, 보드가 그 세션 파일을 읽는지 확인. 에이전트 릴리스 사이의 형식 변화를 잡아냄 | 로그인된 에이전트 CLI. 토큰을 조금 씀 |

풀 리퀘스트를 열기 전에:

1. `npm test`가 통과해야 합니다 (CI가 Linux와 macOS에서 실행합니다).
2. 건드린 부분에 대해 [확인 방법](docs/reference.ko.md#확인-방법)을 따라가 봅니다. 에이전트 파일을 읽는 방식을 바꿨다면 `npm run smoke`도 실행합니다.
3. UI를 바꿨다면 풀 리퀘스트에 스크린샷을 넣어 주세요.

새 코드에는 테스트를 함께 넣어 주세요. 바꾼 영역의 `test/` 파일 옆에 추가하면 됩니다.

## 커밋과 풀 리퀘스트

- 커밋 메시지는 `type: 요약` 형식, type은 `feat`, `fix`, `docs`, `refactor`, `chore` (예: `fix: keep the board token out of logs`). 커밋 메시지는 영어로 써 주세요.
- 풀 리퀘스트 하나에 주제 하나. 템플릿을 채워 주세요.
- 사용자가 알아챌 변경은 [CHANGELOG.md](CHANGELOG.md)의 `Unreleased`에 한 줄 추가해 주세요.

## 행동 강령

친절하게, 선의를 전제로. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)를 보세요.
