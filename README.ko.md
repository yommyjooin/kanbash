<div align="center">

# Kanbash

**내 컴퓨터의 모든 Claude Code 세션을 위한 칸반 보드와 터미널.**

[English](README.md) · **한국어**

[![CI](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml/badge.svg)](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A520-339933)
![macOS · Linux · Windows (실험적)](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows%20(exp.)-lightgrey)

![Kanbash 데모: 카드에서 세션 터미널을 열고, 변경 사항을 확인하고, 두 번째 세션을 옆에 분할한 뒤 알림함을 여는 모습](docs/media/demo.gif)

</div>

Claude Code 세션을 다섯 개쯤 동시에 돌리다 보면 이렇게 됩니다. 하나는 질문을 남기고 멈춰 있고, 하나는 한 시간 전에 끝났고, 둘은 서로 다른 워크트리에서 같은 파일을 고치고 있고, 어느 터미널 탭이 어느 세션인지 모르겠습니다.

Kanbash는 이 세션들을 로컬 보드 하나에 모읍니다. 카드를 누르면 그 세션의 라이브 터미널이 보드 옆에 열립니다. 세션들이 나를 기다리는 질문은 알림함 하나에 모입니다. 카드마다 세션이 바꾼 코드가 보이고, 두 세션이 같은 줄을 건드리면 경고합니다.

`127.0.0.1`에서만 돌고, Claude Code가 `~/.claude`에 이미 남기는 기록을 읽기만 합니다. 그곳에 쓰지는 않습니다.

## 기능

- **모든 세션을 보드 하나에.** 백그라운드(`claude --bg`)와 인터랙티브 세션을 대기, 진행 중, 내 확인 필요, 유휴, 완료 열로 나눕니다. 카드에 태스크, 서브에이전트, 브랜치, 워크트리가 보입니다.
- **붙었다 떨어지는 터미널.** 카드를 누르면 그 세션에 붙습니다. 카드를 끌어다 창을 분할하고, 하나를 최대화하고, 터미널만 새 창으로 옮길 수 있습니다.
- **알림함 하나.** 답하지 않은 `AskUserQuestion`, `needs input:` 줄, 막힌 작업을 모든 세션에서 모읍니다. "터미널에서 답하기"로 바로 이동합니다.
- **세션별 코드 변경.** 카드에 `+추가 −삭제 · 파일 수`, 터미널 옆 변경 사항 창에 마지막 턴·커밋 전·브랜치 전체 diff.
- **같은 파일 경고.** 한 저장소의 서로 다른 워크트리에서 같은 파일(또는 같은 줄)을 바꾸는 세션 카드에 칩이 붙습니다.
- **계약이 있는 태스크 카드.** 목표, 할 일, 하지 말 것, 완료 조건, 확인 방법. 새 카드는 이 스펙을 첫 프롬프트로 세션을 시작합니다.
- **세션 ↔ 세션 메시지.** 한 세션에게 다른 세션으로 메시지를 보내게 하고, 대화 흐름을 따라갑니다.
- **Codex도.** Codex CLI 세션은 읽기 전용 카드로 보입니다.
- **한국어·영어 UI.**

## 스크린샷

| | |
| --- | --- |
| ![한국어 UI의 다섯 열 보드](docs/media/board-ko.png) | ![보드 아래에 분할된 두 세션 터미널](docs/media/terminals.png) |
| **보드.** 모든 세션을 상태별로 한 곳에. (한국어 UI) | **터미널.** 카드를 패널로 끌어다 분할. |
| ![터미널 옆 변경 사항 창의 줄 단위 diff](docs/media/changes.png) | ![대기 중인 질문 두 개가 있는 알림함](docs/media/inbox.png) |
| **변경 사항.** 세션이 바꾼 내용을 터미널 옆에서. | **알림함.** 세션들이 나를 기다리는 모든 것. |
| ![목표·하지 말 것·완료 조건·확인 방법이 있는 새 태스크 폼](docs/media/new-task.png) | ![세션 간 대화가 있는 통신 현황 패널](docs/media/messages.png) |
| **새 태스크.** 세션이 따를 스펙. | **통신 현황.** 세션 간 대화. |

화질이 더 좋은 [데모 MP4](docs/media/demo.mp4)는 `docs/media`에 있습니다.

## 요구 사항

| 항목 | 필요한 것 |
| --- | --- |
| Node.js | 20 이상 |
| Claude Code CLI | 설치 및 로그인 (`claude --version`이 동작) |
| macOS | 추가로 필요한 것 없음 |
| Linux | `node-pty` 빌드용 C++ 도구: `sudo apt install build-essential python3` (Debian/Ubuntu) |
| Windows | 추가로 필요한 것 없음. 실험적이며 테스트되지 않음 |

## 설치

```bash
git clone https://github.com/yommyjooin/kanbash.git
cd kanbash
npm install     # OS에 맞게 node-pty를 빌드하거나 풀어 둠
npm start       # 보드 URL(로그인 토큰 포함)을 출력하고 엶
```

출력된 URL을 한 번 열면 쿠키로 로그인이 유지되어, 그 뒤로는 `http://127.0.0.1:4777/`을 북마크로 쓰면 됩니다. `npm run url`로 로그인 URL을 다시 볼 수 있습니다.

> [!WARNING]
> **보드는 곧 셸입니다.** 보드 토큰을 가진 사람은 누구든 내 권한으로, 내 모든 저장소에서 아무 명령이나 실행할 수 있습니다. 이 컴퓨터 안에서만 쓰세요. 포트를 밖으로 열지 말고(ngrok, 포트 포워딩, 리버스 프록시, `0.0.0.0`), 로그인 링크를 어디에도 붙여 넣지 마세요. [보안](#보안)을 참고하세요.

### 항상 켜 두기

| OS | 명령 | 하는 일 |
| --- | --- | --- |
| macOS | `npm run service:install` | launchd 에이전트 `local.kanbash`: 로그인 시 시작, 종료되면 재시작 |
| Linux | `npm run service:install` | systemd 사용자 유닛 `kanbash.service`. 로그아웃 후에도 유지하려면 `loginctl enable-linger $USER` |
| Windows | — | `npm start`로 실행 (또는 작업 스케줄러에 직접 등록) |

`npm run service:status`, `service:restart`, `service:uninstall`로 관리합니다. 새 버전을 받은 뒤에는 `npm install && npm run service:restart`를 실행하세요.

### 업데이트

```bash
git pull && npm install && npm run service:restart   # 또는 멈췄다가 npm start
```

## 빠르게 써 보기

1. **세션을 평소처럼 시작합니다**: `claude --bg -n fix-login "…"` 또는 터미널에서 `claude`. 몇 초 안에 보드에 나타납니다.
2. **카드를 누르면** 보드 아래에 그 세션의 터미널이 열립니다. Claude Code에서처럼 입력하면 됩니다. 창을 닫으면 분리(detach)만 됩니다.
3. **다른 카드를 끌어** 창의 왼쪽·오른쪽·위·아래 가장자리에 놓으면 분할됩니다. ⌘⇧Enter(Ctrl+Shift+Enter)로 포커스된 창을 최대화합니다.
4. **창의 `±`** (또는 ⌘⇧E / Ctrl+Shift+E)로 변경 사항 창을 엽니다. 마지막 턴, 커밋 전, 브랜치 전체를 줄 단위 diff로 봅니다.
5. **알림함**에 숫자가 뜨면 엽니다. "터미널에서 답하기"로 질문한 세션으로 바로 갑니다.
6. **"+ 새 태스크"** 로 스펙을 쓰고 대기 열에 두거나 바로 세션을 시작합니다.

상단의 `?` 버튼에 내 OS의 단축키가 모두 나와 있습니다.

## 동작 방식

```
 claude agents --json ─┐                                   ┌─▶ 브라우저의 보드
 ~/.claude (읽기 전용) ─┼─▶ server.js  (127.0.0.1:4777) ───┤
 ~/.codex  (선택)      ─┘        │                         └─◀▶ 터미널 창 (WebSocket)
                                 ├─ node-pty: claude attach <id>, resume, 또는 셸
                                 └─ git, 읽기 전용, 세션 폴더마다
```

- 서버는 `claude agents`를 주기적으로 확인하고 Claude Code의 파일을 증분으로 읽습니다. `~/.claude`에는 쓰지 않습니다.
- 터미널은 `claude attach`, `claude --bg --resume` 또는 셸을 실행하는 실제 pty이며 WebSocket으로 전달됩니다.
- 변경 사항은 로컬 git에서만 가져옵니다. 보드는 stage, commit, stash를 하지 않습니다. "마지막 턴" 스냅샷은 보드 자신의 데이터 폴더에 둡니다.
- 보드 데이터(스펙, 대기 카드, 설정, 토큰)는 `~/.kanbash`에 있습니다.

Docker는 일부러 쓰지 않습니다. 보드가 내 로그인으로 호스트의 `claude`를 실행하고, `~/.claude`를 읽고, 내 저장소에서 셸을 열어야 하기 때문입니다.

## 설정

대부분의 설정은 상단의 ⚙에 있습니다: 언어, 저장소 폴더, 레이아웃 프리셋, 에디터 명령, 호스팅 서비스. 환경 변수:

| 변수 | 기본값 | 용도 |
| --- | --- | --- |
| `KANBASH_PORT` | `4777` | 수신 포트 (항상 `127.0.0.1`) |
| `KANBASH_DIR` | `~/.kanbash` | 보드 데이터: 토큰, 스펙, 대기 카드, 설정, 스냅샷 |
| `KANBASH_ROOTS` | (설정값, 없으면 자동 탐지) | "새 태스크"의 저장소 폴더. `:`로 구분 (Windows는 `;`) |
| `KANBASH_CLAUDE` | (`PATH`에서 찾음) | `claude` 실행 파일의 전체 경로 |
| `KANBASH_CODEX` | (`PATH`에서 찾음) | `codex` 실행 파일의 전체 경로 |
| `KANBASH_CODEX_DAYS` | `30` | 며칠 전 Codex 세션까지 보여 줄지 |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code 자체 설정. 보드도 같은 곳을 읽음 |

> **Claude Board**(0.1.x)에서 올라오셨나요? 바꿀 것은 없습니다. 예전 `CLAUDE_BOARD_*` 변수, `~/.claude-board` 데이터 폴더, 키체인 항목이 그대로 동작합니다. 예전 서비스를 바꾸려면 `npm run service:install`을 한 번 실행하세요. [변경 기록](CHANGELOG.md)을 참고하세요.

## 문서

- [레퍼런스](docs/reference.ko.md): 열 규칙, 알림함, 서브에이전트, 워크트리, 변경 사항, 터미널 키, 스펙 전달, 데이터 출처, 한계.
- [아키텍처 결정 기록](docs/adr/) (영문).
- [변경 기록](CHANGELOG.md) (영문).

## 보안

보드는 터미널을 열고 내 권한으로 `claude`를 실행합니다. 토큰을 SSH 키처럼 다루세요.

- `127.0.0.1`에서만 수신하고, `Host` 헤더를 확인하며(DNS 리바인딩 방어), 다른 출처의 쓰기 요청과 WebSocket을 거부합니다.
- 모든 요청에 토큰 쿠키(`HttpOnly`, `SameSite=Strict`)가 필요합니다. 데이터 폴더는 `0700`, 파일은 `0600`입니다.
- 토큰은 대화형 터미널에만 출력하고, 서비스 로그에는 남기지 않습니다.
- 호스팅 서비스(GitHub, GitLab, Bitbucket 풀 리퀘스트)는 호스트를 직접 켜기 전까지 꺼져 있고, 읽기만 합니다.

**토큰이 새었을 수 있다면 교체하세요**: `~/.kanbash/token`을 지우고 재시작한 뒤 `npm run url`의 새 링크를 엽니다.

알려진 위험, 전체 규칙, 취약점 제보 방법: [SECURITY.ko.md](SECURITY.ko.md).

## 한계

- 다른 터미널 창에서 실행 중인 인터랙티브 세션은 미러링할 수 없습니다. 카드에 상태와 대화 기록 정보가 보이고, 복사본으로 이어서 열 수 있습니다.
- 보드는 Claude Code 내부 형식(`~/.claude` 파일 형식, `claude agents --json`)에 기대고 있습니다. 모든 필드를 방어적으로 읽어서, 형식이 바뀌면 오류 대신 정보가 빠져 보입니다. Claude Code 업데이트 뒤 무언가 사라지면 [이슈를 열어 주세요](https://github.com/yommyjooin/kanbash/issues).
- Windows는 테스트되지 않았습니다. 세션 간 메시지는 macOS에서만 확인했습니다.
- 상태는 4초마다 폴링으로 갱신합니다.
- 한국어 고정폭 글꼴(예: D2Coding)이 없으면 터미널의 한글 사이에 작은 틈이 보입니다.

## 기여

버그 제보, 아이디어, 풀 리퀘스트 모두 환영합니다. [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md)부터 읽어 주세요.

## 라이선스

[MIT](LICENSE) © Yejin Jang

Kanbash는 독립 프로젝트이며 Anthropic과 제휴하거나 Anthropic의 보증을 받지 않았습니다. Claude와 Claude Code는 Anthropic의 상표입니다.
