# Kanbash에 기여하기

[English](CONTRIBUTING.md) · **한국어**

관심 가져 주셔서 고맙습니다. 버그 제보, 아이디어, 문서 수정, 풀 리퀘스트 모두 환영합니다.

## 시작하기 전에

- **버그**: OS, Node 버전, `claude --version`, 그리고 무엇을 봤는지 적어 [이슈](https://github.com/yommyjooin/kanbash/issues/new/choose)를 열어 주세요. 버그 상당수는 Claude Code 업데이트로 파일 형식이 바뀌어서 생깁니다. 쓰고 있는 Claude Code 버전을 꼭 적어 주세요.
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
| `server.js` | HTTP + WebSocket 서버, API, 터미널 pty |
| `lib/collect.js` | `claude agents`와 `~/.claude`에서 세션 읽기 |
| `lib/changes.js`, `lib/snapshot.js`, `lib/turns.js` | git 변경 사항, 마지막 턴 스냅샷 |
| `lib/overlap.js` | 같은 파일 경고 |
| `lib/hosting.js` | 켜야 동작하는 풀 리퀘스트 조회 (GitHub, GitLab, Bitbucket) |
| `lib/providers/codex.js` | Codex 세션 |
| `lib/platform.js`, `lib/env.js` | OS 차이, 환경 변수 |
| `public/` | 브라우저 앱: 프레임워크 없는 HTML, CSS, JavaScript |
| `public/i18n.js` | 모든 UI 문구, 한국어와 영어 |
| `scripts/` | 서비스 설치, zip 패키징, postinstall |
| `docs/adr/` | 아키텍처 결정 기록 |

## 지침

- **빌드 단계 없음, 의존성 최소.** 서버는 순수 Node(20+), `public/`은 순수 브라우저 JavaScript입니다. 의존성을 추가하려면 먼저 이슈에서 물어봐 주세요.
- **Claude Code 파일은 방어적으로 읽기.** 내부 형식이라 예고 없이 바뀝니다. 필드가 없거나 이름이 바뀌면 오류가 아니라 빠진 정보로 보여야 합니다.
- **`~/.claude`에 절대 쓰지 않기.** 저장소를 바꾸는 git 명령(add, commit, stash, checkout)도 실행하지 않습니다. 보드 상태는 데이터 폴더에 둡니다.
- **보안 규칙 지키기**: [SECURITY.ko.md](SECURITY.ko.md#규칙). 서버, 토큰, WebSocket을 건드리는 변경은 규칙이 여전히 지켜진다는 설명을 풀 리퀘스트에 적어 주세요.
- **두 언어 모두.** 새 UI 문구는 `public/i18n.js`의 `ko`와 `en`에 모두 넣습니다. 문서도 영어·한국어 파일이 둘 다 있으면 둘 다 고칩니다 (`README.md` / `README.ko.md`, `docs/reference.md` / `docs/reference.ko.md`). 한쪽 언어를 못 쓰면 풀 리퀘스트에 적어 주세요. 도와드리겠습니다.
- **스타일**: 탭, 작은따옴표, 세미콜론, 한 줄 140자 안팎. 주변 코드에 맞춰 주세요.

## 변경 확인

아직 테스트 스위트가 없습니다. 풀 리퀘스트를 열기 전에:

1. 고친 파일 모두 `node --check`가 통과해야 합니다 (CI가 전체 파일에 실행합니다).
2. 건드린 부분에 대해 [확인 방법](docs/reference.ko.md#확인-방법)을 따라가 봅니다.
3. UI를 바꿨다면 풀 리퀘스트에 스크린샷을 넣어 주세요.

`lib/` 파서의 테스트는 아주 반가운 기여입니다.

## 커밋과 풀 리퀘스트

- 커밋 메시지는 `type: 요약` 형식, type은 `feat`, `fix`, `docs`, `refactor`, `chore` (예: `fix: keep the board token out of logs`). 커밋 메시지는 영어로 써 주세요.
- 풀 리퀘스트 하나에 주제 하나. 템플릿을 채워 주세요.
- 사용자가 알아챌 변경은 [CHANGELOG.md](CHANGELOG.md)의 `Unreleased`에 한 줄 추가해 주세요.

## 행동 강령

친절하게, 선의를 전제로. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)를 보세요.
