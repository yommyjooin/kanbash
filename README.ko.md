<div align="center">

# Kanbash

**내 컴퓨터의 모든 코딩 에이전트 세션을 위한 칸반 보드와 터미널.**
Claude Code · Codex · opencode · Antigravity

[English](README.md) · **한국어**

[![CI](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml/badge.svg)](https://github.com/yommyjooin/kanbash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A520-339933)
![macOS · Linux · Windows (실험적)](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows%20(exp.)-lightgrey)

![Kanbash 데모: 보드, 오피스 화면, 세션 터미널과 변경 사항, 검토 패널](docs/media/demo.gif)

</div>

에이전트 세션을 다섯 개쯤 동시에 돌리다 보면 이렇게 됩니다. 하나는 질문을 남기고 멈춰 있고, 하나는 한 시간 전에 끝났고, 둘은 서로 다른 워크트리에서 같은 파일을 고치고 있고, 어느 터미널 탭이 어느 세션인지 모르겠습니다.

Kanbash는 이 세션들을 로컬 보드 하나에 모읍니다. 카드를 누르면 그 세션의 라이브 터미널이 보드 옆에 열립니다. 나를 기다리는 질문, 승인, 결과는 **검토** 열에 모입니다. 카드마다 세션이 바꾼 코드가 보이고, 두 세션이 같은 줄을 건드리면 경고합니다. 새 태스크는 스펙을 써서 원하는 에이전트로, 자기 워크트리에서 시작합니다.

`127.0.0.1`에서만 돌고, 에이전트가 디스크에 이미 남기는 기록을 읽습니다. 에이전트 설정은 "적용"을 두 번 눌러야만 바꿉니다.

## 기능

- **모든 세션을 보드 하나에.** 대기, 진행 중, 검토, 유휴, 완료 · 중단. 카드에 태스크, 서브에이전트, 브랜치, 워크트리, 라벨, 완료 기준 체크리스트가 보입니다. 에이전트, 저장소, 라벨로 거를 수 있습니다.
- **에이전트 네 종류.** Claude Code는 모든 기능을, Codex, opencode, Antigravity는 열기, 이어가기, 시작하기를 지원합니다. 카드마다 에이전트, 모델, 버전이 보입니다. 설정 → 에이전트에서 에이전트별 버전, 로그인, 토큰 사용량, 규칙 파일을 봅니다.
- **붙었다 떨어지는 터미널.** 카드를 누르면 그 세션에 붙습니다. 카드나 창 제목을 끌어 분할하고 옮기고, 하나를 최대화하고, 터미널 전체를 새 창으로 옮길 수 있습니다. 창에 찍힌 링크나 파일 경로를 ⌘/Ctrl-클릭하면 브라우저나 에디터에서 엽니다.
- **검토.** 모든 에이전트의 질문, 권한 요청, 결과가 한 패널에 모이고, 답하기, "터미널에서 답하기", "답 없이 닫기", "결과를 모두 검토 완료로"를 쓸 수 있습니다. 상태 훅을 켜면 기다리는 세션이 1초 안에 이 열로 옵니다.
- **세션별 코드 변경.** 카드에 `+추가 −삭제 · 파일 수`. 터미널 옆 변경 사항 창에 마지막 턴, 커밋 안 된 것, 브랜치 전체 diff가 있고, 스펙의 확인 명령도 버튼 하나로 실행합니다.
- **같은 파일 경고.** 한 저장소의 서로 다른 워크트리에서 같은 파일이나 같은 줄을 바꾸는 세션 카드에 칩이 붙습니다. 상대 브랜치에 열린 풀 리퀘스트가 있으면 빨간색이 됩니다 (켜야 동작하고 읽기만 하는 GitHub, GitLab, Bitbucket 연동).
- **계약이 있는 태스크.** 할 일을 설명하고 에이전트에게 카드 초안을 맡기거나 직접 고칠 수 있는 템플릿에서 시작합니다: 목표, 할 일, 하지 말 것, 완료 기준, 확인 방법. 편집 또는 읽기 전용 모드, 태스크마다 자기 워크트리와 브랜치. 태스크는 시작하기 전까지 고칠 수 있습니다. "검토 요청"은 카드의 변경 내용을 Claude나 Codex에 읽기 전용으로 보내 두 번째 의견을 받습니다.
- **자동 실행 (기본은 꺼짐).** 태스크가 시작할 때, 결과를 알릴 때(실패를 에이전트에 다시 보낼 수 있는 확인 명령), 워크트리를 지우기 전에 내 명령을 실행합니다. 명령은 그 글 그대로를 내가 허용해야만 실행됩니다.
- **호스팅 태스크.** Codex, opencode, Antigravity 태스크는 보드 전용 소켓의 tmux에서 돌아서 보드를 재시작해도 살아 있습니다.
- **에이전트끼리 보드를 통해 대화.** MCP 도구로 세션 목록 보기, 메시지 보내기, 상태 알리기, 사용자에게 묻기, 태스크 제안을 합니다. 두 세션의 첫 메시지는 내가 허용해야 전달되고, 에이전트가 같은 저장소의 세션만 보게 제한할 수 있습니다.
- **오피스 화면.** 같은 카드를 걸어 다닐 수 있는 작은 사무실로 보여 줍니다. 세션은 저장소별 자리에 앉아 있다가, 질문이 있으면 내 자리로 걸어오고 결과는 회의실에서 발표합니다. 반려동물도 있습니다.
- **데스크톱 앱과 웹 앱 설치.** 검토 개수가 보이는 트레이 아이콘, 알림, 단축키. 한국어·영어 UI.

## 스크린샷

| | |
| --- | --- |
| ![한국어 UI의 보드: 다섯 열, 에이전트 필터, 라벨](docs/media/board-ko.png) | ![오피스 화면: 저장소별 자리의 세션들, 내 자리에서 기다리는 세 세션](docs/media/office-ko.png) |
| **보드.** 모든 세션을 상태별로, 에이전트·저장소·라벨로 거르기. | **오피스.** 같은 보드를 걸어 다니는 사무실로. |
| ![보드 아래에 분할된 두 세션 터미널](docs/media/terminals.png) | ![터미널 옆 변경 사항 창의 줄 단위 diff](docs/media/changes.png) |
| **터미널.** 카드를 패널로 끌어다 분할. | **변경 사항.** 세션이 바꾼 내용을 터미널 옆에서. |
| ![Claude Code와 Codex의 항목 세 개가 있는 검토 패널](docs/media/in-review.png) | ![설명, 템플릿, 에이전트, 완료 기준이 있는 새 태스크 폼](docs/media/new-task.png) |
| **검토.** 세션들이 나를 기다리는 모든 것. | **새 태스크.** 스펙 초안을 만들고 원하는 에이전트로 시작. |

더 보기: [메시지 패널](docs/media/messages.png) · [영어 UI](docs/media/board.png) · [데모 영상 (MP4)](docs/media/demo.mp4)

## 요구 사항

| 항목 | 필요한 것 |
| --- | --- |
| Node.js | 20 이상 |
| 로그인된 에이전트 CLI 하나 이상 | Claude Code(`claude`), Codex(`codex`), opencode(`opencode`), Antigravity(`agy`) 중 하나. Claude Code는 모든 기능을 쓰고, 다른 에이전트가 무엇을 쓰는지는 [다른 에이전트](docs/reference.ko.md#다른-에이전트)에 있습니다 |
| tmux 3.2 이상 (선택) | 호스팅된 Codex, opencode, Antigravity 태스크가 보드 재시작 뒤에도 살아 있게 합니다 |
| sqlite3 (선택) | Node에 `node:sqlite`가 없을 때 opencode, Antigravity 세션을 읽습니다 |
| macOS | 추가로 필요한 것 없음 |
| Linux | `node-pty` 빌드용 C++ 도구: `sudo apt install build-essential python3` (Debian/Ubuntu) |
| Windows | 추가로 필요한 것 없음. 실험적이며 테스트되지 않음 |

## 설치

```bash
git clone https://github.com/yommyjooin/kanbash.git
cd kanbash
npm install     # OS에 맞게 node-pty를 빌드하거나 풀어 둠
npm start       # 일회용 코드로 로그인된 보드를 엶
```

`npm start`는 한 번만, 60초 동안 쓸 수 있는 일회용 로그인 코드로 보드를 엽니다. 출력된 링크를 열어도 됩니다. 링크에도 일회용 코드가 들어 있고, 한 번만 10분 안에 쓸 수 있습니다. 그 뒤 페이지가 브라우저에 로그인 키를 30일 동안 보관해서, `http://127.0.0.1:4777/`을 북마크로 쓰거나 새 탭에서 열어도 됩니다. `npm run url`로 새 링크를 만들 수 있습니다. 다른 프로그램이 4777 포트를 쓰고 있으면 보드는 다음 빈 포트로 옮기고 그 포트를 기억합니다.

> [!WARNING]
> **보드는 곧 셸입니다.** 보드 토큰을 가진 사람은 누구든 내 권한으로, 내 모든 저장소에서 아무 명령이나 실행할 수 있습니다. 이 컴퓨터 안에서만 쓰세요. 포트를 밖으로 열지 말고(ngrok, 포트 포워딩, 리버스 프록시, `0.0.0.0`), 로그인 링크를 어디에도 붙여 넣지 마세요. [보안](#보안)을 참고하세요.

### 항상 켜 두기

| OS | 명령 | 하는 일 |
| --- | --- | --- |
| macOS | `npm run service:install` | launchd 에이전트 `local.kanbash`: 로그인 시 시작, 종료되면 재시작 |
| Linux | `npm run service:install` | systemd 사용자 유닛 `kanbash.service`. 로그아웃 후에도 유지하려면 `loginctl enable-linger $USER` |
| Windows | — | `npm start`로 실행하거나 데스크톱 앱을 쓰세요 |

`npm run service:status`, `service:restart`, `service:uninstall`로 관리합니다.

### 데스크톱 앱 (선택)

같은 보드를 창, 검토 개수가 보이는 트레이 아이콘, 알림, `Cmd/Ctrl+Shift+K` 단축키로 씁니다. 앱을 종료해도 보드는 멈추지 않습니다.

```bash
npm run desktop:install   # Electron 빌드 도구, desktop/ 안에만 (약 200MB)
npm run desktop           # 이 체크아웃에서 실행
npm run dist:mac          # 또는 .dmg 빌드 → dist/desktop/ (dist:win, dist:linux는 그 OS에서)
```

빌드는 서명되어 있지 않습니다. macOS에서는 앱을 한 번 연 뒤 시스템 설정 → 개인정보 보호 및 보안 → **그래도 열기**를 누르세요. 데스크톱 앱 없이도 설정 → 앱에서 보드를 웹 앱으로 설치하는 방법을 볼 수 있습니다 (Chrome, Edge, Safari).

### 업데이트

```bash
git pull && npm install && npm run service:restart   # 또는 멈췄다가 npm start
```

## 빠르게 써 보기

1. **세션을 평소처럼 시작합니다** (`claude --bg -n fix-login "…"`, `claude`, `codex`, `opencode`). 몇 초 안에 보드에 나타납니다.
2. **카드를 누르면** 보드 아래에 그 세션의 터미널이 열립니다. 창을 닫으면 분리(detach)만 됩니다.
3. **다른 카드를 끌어** 창의 왼쪽·오른쪽·위·아래 가장자리에 놓으면 분할됩니다. ⌘⇧Enter(Ctrl+Shift+Enter)로 포커스된 창을 최대화합니다.
4. **⌘⇧E (Ctrl+Shift+E)** 로 포커스된 터미널의 변경 사항 창을 엽니다: 마지막 턴, 커밋 안 된 것, 브랜치 전체.
5. **검토** 배지에 숫자가 뜨면 엽니다. "터미널에서 답하기"로 질문한 세션으로 바로 갑니다.
6. **"+ 새 태스크"**: 할 일을 설명하고 카드 초안을 만든 뒤, 에이전트와 저장소를 골라 바로 시작하거나 대기 열에 둡니다.
7. 상단의 **오피스**는 같은 보드를 걸어 다니는 사무실로 보여 줍니다 (방향키나 WASD로 이동, X로 상호작용).

상단의 `?`에 내 OS의 단축키가 모두 나와 있습니다. 설정 → 에이전트 → **상태 연결**과 **메시지 연결**로 상태 훅과 메시지 도구를 켭니다.

## 동작 방식

```
 claude agents --json  ─┐                                        ┌─▶ 브라우저 또는 데스크톱 앱의 보드
 ~/.claude, ~/.codex,  ─┼─▶ server.js (127.0.0.1, 포트 4777) ────┤
 opencode, Antigravity ─┘     │     ▲                            └─◀▶ 터미널 창 (WebSocket)
   (읽기 전용)                │     └── 상태 훅과 MCP 도구 (에이전트 토큰: /api/events와 /mcp만)
                              ├─ node-pty / tmux: claude attach, codex, opencode, agy, 또는 셸
                              └─ git, 읽기 전용, 세션 폴더마다
```

- 서버는 `claude agents`를 주기적으로 확인하고, 에이전트마다 자기 세션 파일을 증분으로 읽습니다. 모든 필드를 방어적으로 읽어서, 에이전트가 형식을 바꾸면 보드가 멈추는 대신 정보가 빠져 보입니다.
- 터미널은 WebSocket으로 전달되는 실제 pty입니다. 다른 에이전트의 호스팅 태스크는 보드 전용 소켓의 tmux에서 돕니다.
- 변경 사항은 로컬 git에서만 가져옵니다. 보드는 stage, commit, stash를 하지 않습니다. "마지막 턴" 스냅샷은 보드 자신의 데이터 폴더에 둡니다.
- 보드 데이터(스펙, 대기 카드, 라벨, 설정, 토큰)는 `~/.kanbash`에 있습니다.

Docker는 일부러 쓰지 않습니다. 보드가 내 로그인으로 에이전트를 실행하고, 에이전트의 데이터 폴더를 읽고, 내 저장소에서 셸을 열어야 하기 때문입니다.

## 설정

대부분의 설정은 상단의 ⚙에 있습니다: 언어, 에이전트, 저장소와 워크트리, 템플릿, 자동 실행, 화면 배치 프리셋, 에디터 명령, 호스팅 서비스, 앱. 환경 변수:

| 변수 | 기본값 | 용도 |
| --- | --- | --- |
| `KANBASH_PORT` | `4777`, 쓰이고 있으면 다음 빈 포트 | 수신 포트 (항상 `127.0.0.1`). 설정하면 보드가 포트를 옮기지 않음 |
| `KANBASH_DIR` | `~/.kanbash` | 보드 데이터: 토큰, 스펙, 대기 카드, 라벨, 설정, 스냅샷 |
| `KANBASH_ROOTS` | (설정값, 없으면 자동 탐지) | "새 태스크"의 저장소 폴더. `:`로 구분 (Windows는 `;`) |
| `KANBASH_CLAUDE`, `KANBASH_CODEX`, `KANBASH_OPENCODE`, `KANBASH_AGY` | (`PATH`, 그다음 로그인 셸에서 찾음) | 각 에이전트 CLI의 전체 경로 |
| `KANBASH_EXTRA_PATH` | (없음) | 에이전트 CLI를 더 찾아볼 폴더 |
| `KANBASH_TMUX` | (`PATH`에서 찾음) | 호스팅 태스크용 tmux 3.2 이상의 경로. 비우면 tmux를 쓰지 않음 |
| `KANBASH_CODEX_DAYS` | `30` | 며칠 전 Codex, opencode, Antigravity 세션까지 카드로 보여 줄지 |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | `~/.claude`, `~/.codex` | 에이전트 자체 설정. 보드도 같은 곳을 읽음 |

백그라운드 서비스는 설치할 때 이 값들을 복사해 둡니다. 값을 바꾼 뒤에는 `npm run service:install`을 다시 실행하세요. 전체 목록은 [레퍼런스](docs/reference.ko.md#환경-변수)에 있습니다.

> **Claude Board**(0.1.x)에서 올라오셨나요? 바꿀 것은 없습니다. 예전 `CLAUDE_BOARD_*` 변수, `~/.claude-board` 데이터 폴더, 키체인 항목이 그대로 동작합니다. 예전 서비스를 바꾸려면 `npm run service:install`을 한 번 실행하세요. [변경 기록](CHANGELOG.md)을 참고하세요.

## 문서

- [레퍼런스](docs/reference.ko.md): 열, 검토, 에이전트, 호스팅 태스크, 메시지, 터미널, 변경 사항, 워크트리, 라벨, 템플릿, 자동 실행, 오피스, 데스크톱 앱, 데이터 출처, 한계.
- [아키텍처 결정 기록](docs/adr/) (영문): 호스팅 서비스, 데스크톱 앱, MCP 도구의 에이전트 신원 확인, 자동 실행, 일회용 로그인 코드.
- [변경 기록](CHANGELOG.md) (영문) · [기여하기](CONTRIBUTING.ko.md) · [보안](SECURITY.ko.md)

## 보안

보드는 터미널을 열고 내 권한으로 에이전트를 실행합니다. 토큰을 SSH 키처럼 다루세요.

- `127.0.0.1`에서만 수신하고, `Host` 헤더를 확인하며(DNS 리바인딩 방어), 다른 출처의 쓰기 요청과 WebSocket을 거부합니다. 모든 API 요청에 로그인 키가 필요합니다(쿠키는 설정하지 않습니다). 보드가 여는 브라우저는 토큰이 아니라 일회용 코드를 받습니다.
- 에이전트는 보드 토큰을 받지 않습니다. 훅과 MCP 도구는 `/api/events`와 `/mcp`만 여는 별도의 에이전트 토큰을 씁니다. 보드는 어느 프로세스가 호출했는지 확인하므로, 모델이 다른 세션인 척할 수 없습니다.
- 보드는 에이전트 설정을 스스로 바꾸지 않습니다. 상태 훅과 메시지 도구는 "적용"을 두 번 눌러야 하고, 먼저 백업을 만듭니다.
- 호스팅 서비스는 호스트를 직접 켜기 전까지 꺼져 있고, 읽기만 합니다. 자동 실행도 직접 켜기 전까지 꺼져 있고, 저장소 안의 파일에서 명령을 읽지 않습니다.

**토큰이 새었을 수 있다면 교체하세요**: `~/.kanbash/token`을 지우고 재시작한 뒤 `npm run url`의 새 링크를 엽니다.

전체 규칙, 알려진 위험, 취약점 제보 방법: [SECURITY.ko.md](SECURITY.ko.md).

## 한계

- 다른 터미널 창에서 실행 중인 인터랙티브 Claude 세션은 미러링할 수 없습니다. 카드에 상태와 대화 기록 정보가 보이고, 복사본으로 이어서 열 수 있습니다.
- Kanbash는 에이전트 내부 형식(`~/.claude`, `~/.codex`, opencode와 Antigravity의 데이터베이스)을 읽습니다. 에이전트 업데이트 뒤 무언가 사라지면 [이슈를 열어 주세요](https://github.com/yommyjooin/kanbash/issues). `npm run smoke`로 설치된 에이전트를 확인할 수 있습니다.
- Antigravity 지원은 로그인된 상태로 실행해 보지 않고 만들어서 "확인 안 됨"으로 표시됩니다.
- Windows는 테스트되지 않았습니다. 메시지 도구는 `lsof`와 `ps`가 필요해서 Windows에서는 `peer-unsupported`로 답합니다.
- 상태는 페이지가 보이는 동안 4초마다 폴링으로 갱신합니다 (숨긴 탭은 기다림). 상태 훅을 켜면 기다리는 세션이 더 빨리 보입니다.
- 한국어 고정폭 글꼴(예: D2Coding)이 없으면 터미널의 한글 사이에 작은 틈이 보입니다.

## 기여

버그 제보, 아이디어, 풀 리퀘스트 모두 환영합니다. [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md)부터 읽어 주세요.

## 라이선스

[MIT](LICENSE) © Yejin Jang

Kanbash는 독립 프로젝트이며 Anthropic, OpenAI, Google, opencode 프로젝트와 제휴하거나 보증을 받지 않았습니다. Claude와 Claude Code는 Anthropic의 상표입니다.
