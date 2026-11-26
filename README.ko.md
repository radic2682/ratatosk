<p align="center">
  <img src="design/logo/ratatosk-icon.png" width="96" alt="Ratatosk 로고">
</p>

<h1 align="center">Ratatosk</h1>

<p align="center">
  SSH 서버에 있는 저장소를 다루는 데스크톱 Git 클라이언트입니다.<br>
  서버에는 작은 실행 파일 하나만 둡니다. 포트도, 포워딩도, Node도, 바깥으로 나가는 통신도 없습니다.
</p>

<p align="center"><sub>이전 이름 Strata</sub></p>

<p align="center">
  <img alt="Version 0.2.7" src="https://img.shields.io/badge/version-0.2.7-2563eb">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24c8db">
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows-0078d4">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-16a34a">
</p>

<p align="center"><a href="README.md">English</a></p>

<p align="center">
  <img src="design/screens/main-light.png" width="900" alt="원격 서버의 저장소를 연 Ratatosk 화면. 왼쪽에 브랜치, 가운데에 커밋 그래프, 오른쪽에 작업 중인 변경과 커밋 칸이 있습니다">
</p>
<p align="center">
  <img src="design/screens/main-photos-dark.png" width="900" alt="어두운 테마에서 프로필 사진을 켠 같은 창">
</p>

> **상태:** 알파입니다. 둘러보기, 스테이징, 커밋, 동기화는 동작하지만 화면과 동작은 버전마다 바뀔 수 있습니다.

## 왜 Ratatosk인가

코드는 빌드 서버나 실험실 장비, 클라우드 VM에 있습니다. 그곳에서 터미널 git은 잘 돌지만, 이력을 읽고 부분 단위로 스테이징하는 일은 번거롭습니다. 데스크톱 Git 클라이언트는 저장소가 내 PC에 있어야 하고, 원격 편집기는 큰 서버 프로그램을 설치하고 포트를 포워딩합니다.

- **큰 저장소에서도 빠릅니다.** 이력과 그래프는 데이터가 있는 서버에서 읽고, 화면에 보이는 줄만 SSH로 보냅니다. 그래프의 선 배치도 서버에서 계산합니다.
- **바로 반영됩니다.** 서버가 작업 폴더를 지켜봅니다. 터미널이나 빌드 스크립트에서 파일을 바꾸면 변경 목록과 그래프가 알아서 바뀝니다.
- **제대로 된 그래프.** 브랜치, Merge, 태그를 선과 이름표로 그립니다. 커밋을 줄지어 놓은 목록이 아닙니다.
- **내 PC도 됩니다.** "이 컴퓨터"를 고르면 Ratatosk가 돌아가는 PC의 저장소를 같은 그래프와 도구로 엽니다. SSH는 필요 없고, 이미 설치된 Git을 씁니다.
- **클론하지 않고 바로 봅니다.** GitHub, GitLab, Forgejo 계정을 연결하면 시작 화면에 내 저장소가 뜹니다. 하나를 누르면 폴더를 고를 필요 없이 읽기 전용으로 열립니다. 그래프, 커밋, diff, 브랜치, Pull Request를 볼 수 있고, 작업하고 싶을 때 Clone하면 됩니다.
- **닫힌 망에 맞습니다.** Ratatosk는 정적 실행 파일 하나를 서버의 내 홈 폴더에 올립니다. 이미 쓰고 있는 SSH 연결로 앱과 이야기합니다. 포트를 열지 않고, 포트 포워딩이 필요 없고, 서버에 Node나 Python이 없어도 되고, 스스로는 어떤 네트워크 연결도 만들지 않습니다.

## 동작 방식

```
 내 PC (Windows)                                     SSH 서버 (Linux x86_64/ARM64)
+-------------------+      +-----------+           +--------------------------------+
| Ratatosk 앱         | ---> | ssh.exe   | ==SSH==>  | sh (처음 한 번 준비 스크립트)  |
| (Tauri + React)   | <--- | (OpenSSH) |           |   -> ratatosk serve              |
+-------------------+      +-----------+           |        저장소 읽기 (gix)       |
    ssh의 표준 입출력으로 길이가 붙은                |        쓰기는 git 실행         |
    JSON 프레임을 주고받습니다                       |        파일 감시 (inotify)     |
                                                    +--------------------------------+
```

1. Ratatosk는 Windows OpenSSH 클라이언트(`ssh.exe`)를 평소 설정 그대로 실행합니다. 그래서 `~/.ssh/config`, `ProxyJump`, 키, 에이전트가 터미널과 똑같이 동작합니다. 비밀번호, OTP, 암호 문구, 호스트 키 확인은 앱의 창으로 묻습니다.
2. 그 연결 하나로 짧은 셸 스크립트를 실행합니다. `~/.ratatosk/bin/<버전>/ratatosk`가 이미 있으면 그것을 실행합니다. 없으면 앱이 이 버전에 들어 있는 실행 파일을 같은 연결로 보내고, 스크립트가 SHA-256을 확인한 뒤 실행 권한을 주고 제자리로 옮깁니다.
3. 그다음 `ratatosk serve`가 연결의 표준 입출력으로 Ratatosk 프로토콜을 주고받습니다. 연결이 끊기면 함께 끝납니다.

**서버에 남는 것:** 내 홈 폴더의 파일 하나, `~/.ratatosk/bin/<버전>/ratatosk`입니다. root로 실행되는 것도, 시스템 전체에 설치되는 것도, 연결을 끊은 뒤 계속 도는 것도 없습니다. Ratatosk 버전이 바뀌면 버전 폴더가 하나 더 생깁니다.

**지우는 방법:** 폴더를 지우면 됩니다.

```sh
rm -rf ~/.ratatosk
```

**미리 설치하기 (관리자용):** 사용자가 프로그램을 올릴 수 없는 곳이라면 관리자가 미리 넣어 둘 수 있습니다. 릴리스마다 설치 파일 옆에 `ratatosk-<버전>-x86_64-unknown-linux-musl`, `ratatosk-<버전>-aarch64-unknown-linux-musl`과 각각의 `.sha256` 파일을 올립니다. `uname -m`에 맞는 것을 고릅니다. 해시를 확인한 뒤 각 사용자의 홈 폴더에 넣습니다.

```sh
# x86_64 서버 기준입니다. ARM64 서버(uname -m이 aarch64)는 aarch64-unknown-linux-musl 파일을 씁니다.
sha256sum -c ratatosk-0.1.0-x86_64-unknown-linux-musl.sha256
install -D -m 755 ratatosk-0.1.0-x86_64-unknown-linux-musl ~/.ratatosk/bin/0.1.0/ratatosk
```

파일이 이미 있으면 Ratatosk는 그것을 쓰고 아무것도 올리지 않습니다. 자세한 내용은 [FAQ](docs/FAQ.ko.md)에 있습니다.

## 기능

- **연결:** `~/.ssh/config`의 서버 목록에서 고르거나 `user@host:port`를 직접 적습니다. ssh가 묻는 비밀번호, OTP, 암호 문구, 호스트 키는 창으로 뜹니다. 연결 중에 취소할 수 있습니다.
- **저장소 열기:** 서버의 폴더를 둘러보고, 폴더 아래의 저장소를 찾고, 서버에서 clone하거나 새로 만듭니다. clone할 때는 연결한 GitHub, GitLab, Forgejo 계정의 저장소 목록에서 고를 수 있습니다. 최근 저장소는 서버마다 기억합니다. 저장소마다 탭 하나를 쓰고, 여러 서버를 한꺼번에 열 수 있습니다.
- **읽기 전용 보기:** 연결한 계정의 저장소를 시작 화면에서 폴더 없이 엽니다. 앱의 데이터 폴더에 작은 사본을 두고(이력을 먼저 받고, 파일 내용은 diff에 필요할 때만 받습니다), 다음에 열 때는 바뀐 것만 받습니다. 쓰는 기능은 모두 숨기고, Fetch, 그래프, 커밋 정보, diff, 브랜치, 태그, Pull Request는 그대로 둡니다. 토큰은 git의 환경 변수로만, 그 계정의 서버에만 보냅니다.
- **그래프:** 둥글게 꺾이는 선, 브랜치와 태그 이름표, 맨 위의 작업 중인 변경 줄을 보여 주는 커밋 그래프입니다. 브랜치를 숨기거나 일부만 볼 수 있습니다. 커밋 점에 Gravatar 사진을 넣을 수 있습니다(기본은 꺼짐).
- **변경:** 파일, 부분, 고른 줄 단위로 스테이징, 빼기, 버리기를 합니다. 문법 강조, 단어 단위 표시, 공백 무시, 나란히 보기와 한 줄 보기, 이미지 비교, 크게 보기를 지원합니다.
- **커밋:** Amend, sign-off, hook 건너뛰기, 공동 작성자, 서버의 커밋 템플릿, 마지막 커밋 되돌리기를 지원합니다.
- **브랜치와 기록:** 전환, 만들기, 이름 바꾸기, 지우기, Merge, Rebase를 합니다. Cherry-pick, Revert, Reset(soft, mixed, hard), 두 커밋 비교와 작업 폴더 비교, 파일 기록과 blame도 됩니다.
- **충돌:** Merge, Rebase, Cherry-pick, Revert가 진행 중이면 계속, 건너뛰기, 중단 버튼이 있는 알림 줄이 뜹니다. 파일마다 우리 것이나 상대 것을 고를 수 있습니다.
- **동기화:** Fetch(모든 원격, prune), Pull(기본, Fast-forward만, Merge, Rebase), 진행 상황과 취소가 되는 Push, Push가 거부되면 강제 Push(lease)를 고를 수 있습니다. 자동 Fetch는 설정에서 켭니다. 원격과 태그(주석 태그, Push, 원격에서 지우기)도 관리합니다.
- **Stash:** 메시지를 붙이거나 고른 파일만 Stash합니다. 보기, 적용, Pop, 지우기, 모두 지우기를 합니다.
- **Pull Request (선택):** 설정의 계정에서 GitHub(Enterprise 포함), GitLab(직접 운영하는 서버 포함), Gitea/Forgejo 계정을 연결하면 열린 Pull Request나 Merge Request를 CI 상태와 함께 보고, 내용을 읽고, 로컬 브랜치로 받고, 브랜치나 Push 직후에 새로 만들고, 열린 이슈를 볼 수 있습니다. 계정을 연결하기 전에는 네트워크를 쓰지 않습니다. 토큰은 운영체제의 자격 증명 저장소에만 둡니다.
- **Launchpad:** 연결한 모든 계정과 열린 탭을 한 화면에 모읍니다. 내 검토를 기다리는 Pull Request, CI와 리뷰 상태가 붙은 내 Pull Request, 나에게 맡겨진 이슈, 열린 저장소마다 브랜치, 올릴 커밋과 받을 커밋, 바뀐 파일 수를 봅니다. 걸러 보고, 새로 고치고, Pull Request를 열거나 저장소 탭으로 갑니다.
- **작업 공간:** 열린 저장소를 이름 붙인 묶음으로 저장하고 한 번에 엽니다. 각 탭은 누를 때 다시 연결합니다. 서버 이름과 경로만 담은 JSON 파일로 팀과 나눕니다.
- **충돌 미리 알림:** Fetch할 때마다 내가 바꾼 파일을, 내 브랜치에 Merge되지 않은 다른 사람의 원격 브랜치(최근에 바뀐 30개)와 비교합니다. 겹치면 툴바에 알림이 뜨고, 파일과 브랜치, 작성자 목록과 변경 목록의 파일마다 표시를 보여 줍니다.
- **AI 커밋 메시지 (선택):** 메시지 만들기를 누르면 스테이징한 변경으로 저장소의 말투에 맞는 커밋 메시지 초안을 씁니다. Anthropic과 OpenAI 호환 서버를 쓰며 Ollama, LM Studio, vLLM 같은 로컬 서버도 됩니다. 설정의 AI에서 제공자를 고르고, 버튼을 누르고, 무엇을 어디로 보내는지 한 번 확인하기 전에는 아무것도 보내지 않습니다. 키는 운영체제의 자격 증명 저장소에만 둡니다.
- **어디서나:** 우클릭 메뉴, 명령 팔레트(`Ctrl+P`), 단축키, Remote-SSH로 VS Code에서 열기, 저장소의 ssh 명령 복사를 지원합니다. 설정은 `Ctrl+,`로 엽니다.
- **처음 쓸 때:** 화면을 짧게 안내하고, 서버 없이 둘러볼 수 있는 예제 저장소가 들어 있습니다(네트워크를 쓰지 않습니다). 앱을 다시 열면 지난번 탭을 다시 열지 묻고, 각 탭은 누를 때 다시 연결합니다.

<p align="center">
  <img src="design/screens/tour-light.png" width="720" alt="예제 저장소에서 브랜치 칩을 가리키는 처음 사용 안내">
</p>
<p align="center">
  <img src="design/screens/merge-editor-light.png" width="720" alt="병합 편집기. 위에 기준, 우리 것, 상대 것이 있고 아래 결과에서 충돌마다 고릅니다">
</p>
<p align="center">
  <img src="design/screens/terminal-light.png" width="720" alt="커밋 그래프 아래에 붙은 터미널. 서버의 저장소 폴더에서 열립니다">
</p>
<p align="center">
  <img src="design/screens/view-light.png" width="720" alt="연결한 계정의 저장소를 읽기 전용으로 연 화면. 그래프와 커밋 정보가 보이고, 그래프 위에 웹에서 열기와 Clone 버튼이 있습니다">
</p>
<p align="center">
  <img src="design/screens/pr-panel-light.png" width="720" alt="그래프 위에 연 Pull Request. 검사, 리뷰 상태와 설명이 보입니다">
</p>
<p align="center">
  <img src="design/screens/launchpad-light.png" width="720" alt="Launchpad. 왼쪽에 열린 저장소, 최근 저장소, 작업 공간이 있고 오른쪽에 검토 요청, 내 PR, 맡은 이슈가 있습니다">
</p>
<p align="center">
  <img src="design/screens/ai-message-light.png" width="720" alt="메시지 만들기 버튼 옆에 스테이징한 변경으로 쓴 커밋 메시지 초안">
</p>
- **바로 반영:** Ratatosk 밖에서 서버의 파일이 바뀌면 화면에 저절로 반영되고, 무엇이 바뀌었는지 짧게 알려 줍니다.
- **한국어와 영어, 밝은 테마와 어두운 테마:** 시스템 언어와 테마를 따르고, 직접 고를 수도 있습니다.

## 단축키

| 단축키 | 동작 |
| --- | --- |
| `Ctrl+P` / `Ctrl+Shift+P` | 명령 팔레트: 모든 동작을 찾아 실행 |
| `Ctrl+K` / `Ctrl+F` | 커밋 검색 |
| `Ctrl+/` | 단축키 보기 |
| `Ctrl+,` | 설정 열기 |
| `` Ctrl+` `` | 터미널 열고 닫기 |
| `Ctrl+T` | 새 탭 |
| `Ctrl+W` | 탭 닫기 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 다음 탭 / 이전 탭 |
| `↑` `↓` `PgUp` `PgDn` `Home` `End` | 그래프에서 커밋 이동 |
| `Shift+F10` / 메뉴 키 | 고른 커밋, 브랜치, 파일, Stash의 우클릭 메뉴 열기 |
| `Esc` | 창과 메뉴 닫기, 커밋 선택 풀기 |
| `Ctrl+Enter` | 커밋 (메시지 칸에서) |
| `Enter` / `Space` | 파일 고르기, 메뉴 항목 실행 |
| 클릭, `Shift`+클릭 | 바뀐 내용에서 줄 하나나 여러 줄 고르기(그다음 스테이징, 빼기, 버리기) |
| `↑` / `↓`, `Enter`, `Backspace` | 폴더 둘러보기: 이동, 열기, 위로 |

그래프 줄, 브랜치, 원격 브랜치, 태그, Stash, 원격, 파일에서 우클릭할 수 있습니다.

## 필요한 것

- **내 PC:** Windows 10 또는 11 (x64)과 기본 OpenSSH 클라이언트(`C:\Windows\System32\OpenSSH\ssh.exe`)가 필요합니다. 요즘 Windows에는 기본으로 깔려 있고, 없으면 설정 > 시스템 > 선택적 기능에서 설치합니다.
- **서버:** x86_64 또는 ARM64(aarch64) Linux에 `git` 2.20 이상과 POSIX 셸이 있으면 됩니다. root 권한, 추가 패키지, 열린 포트, 인터넷 연결은 필요 없습니다. 올린 실행 파일은 서버에 있는 `sha256sum`, `shasum`, `openssl`, `busybox` 중 하나로 확인합니다. 프로그램을 올리거나 실행할 수 없는 서버에서는 실행 파일 없는 방식으로 `sh`와 `git`만 씁니다([FAQ](docs/FAQ.ko.md) 참고).

macOS와 Linux 데스크톱, 32비트 ARM 서버, Linux가 아닌 서버는 아직 지원하지 않습니다.

## 설치

설치 파일은 [Releases](https://github.com/radic2682/ratatosk/releases) 페이지에 있습니다.

- `Ratatosk_<버전>_x64-setup.exe`: Windows 설치 파일입니다. 관리자 권한 없이 현재 사용자에게만 설치하고, 기본 위치는 `%LOCALAPPDATA%\Ratatosk`입니다. 설치 창에는 **설치** 단추, **설치 위치 바꾸기** 링크, 언어 메뉴(한국어 또는 English, 처음에는 Windows 언어)가 있습니다. Ratatosk는 설정에서 언어를 따로 고르기 전까지 여기서 고른 언어로 켜집니다. 시작 메뉴에 등록하고, 바탕화면 바로가기는 만들지 않습니다.
  - 앱 안에서 업데이트하면 같은 설치 창이 뜨고, 설정은 그대로 남습니다.
  - 지울 때는 Windows 설정 > 앱 > 설치된 앱에서 지웁니다. 설정과 기록(`%APPDATA%\dev.ratatosk.app`, `%LOCALAPPDATA%\dev.ratatosk.app`)은 남깁니다. 이것까지 지우려면 두 폴더를 직접 지우세요.
  - 스크립트로 설치할 때는 `Ratatosk_<버전>_x64-setup.exe /S`로 창 없이 설치합니다. 위치를 정하려면 `/D=<폴더>`를 맨 끝에 붙입니다. 창 없이 지우려면 `"%LOCALAPPDATA%\Ratatosk\uninstall.exe" /S`를 실행합니다.
- `ratatosk-<버전>-x86_64-unknown-linux-musl`, `ratatosk-<버전>-aarch64-unknown-linux-musl`과 각각의 `.sha256`: 관리자가 미리 설치할 때 쓰는 서버 실행 파일입니다. 앱에는 둘 다 들어 있습니다.
- 설치 파일에 아직 코드 서명이 없어서, 처음 실행할 때 Windows SmartScreen이 "Windows의 PC 보호"를 띄울 수 있습니다. **추가 정보**를 누르고 **실행**을 누르세요. 업데이트는 설치 전에 Ratatosk 자체 서명으로 확인합니다. [FAQ](docs/FAQ.ko.md)와 [docs/CODE_SIGNING.md](docs/CODE_SIGNING.md)를 참고하세요.

## 소스에서 빌드하기

Node.js 22 이상, Rust stable 툴체인, [Tauri 2 준비물](https://v2.tauri.app/start/prerequisites/)(Windows에서는 Microsoft C++ Build Tools와 WebView2)이 필요합니다. Linux 서버 실행 파일을 빌드하려면 WSL이나 `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl` 대상이 있는 Linux 장비가 필요합니다. 자세한 준비와 로컬 SSH 시험 서버 만드는 법은 [CONTRIBUTING.md](CONTRIBUTING.md)에 있습니다.

```bash
git clone https://github.com/radic2682/ratatosk.git
cd ratatosk/app
npm ci
npm run tauri dev
```

| 명령 | 하는 일 |
| --- | --- |
| `cd app && npm run tauri dev` | 데스크톱 앱을 개발 모드로 실행 |
| `cd app && npm run dev` | 가짜 서버로 화면만 브라우저에서 보기 |
| `cd app && npm test` | 프런트엔드 단위 시험 |
| `cd app && npm run build` | 타입 검사와 프런트엔드 빌드 |
| `cargo test --workspace` | Rust 시험 (프로토콜, 서버, 앱 백엔드) |
| `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings` | 서식과 린트 |
| `scripts/build-server.sh [--arch x86_64|aarch64|all]` | 정적 Linux 서버 실행 파일(musl, WSL)을 `app/src-tauri/resources/server/<arch>/ratatosk`에 빌드 (기본: 둘 다) |
| `node --test scripts/` | 릴리스 스크립트 시험 |
| `node scripts/release-scan.mjs` | 추적 파일에 개인 경로, 이메일, 금지어가 없는지 검사 |
| `node scripts/bump-version.mjs --check` | 버전이 적힌 곳을 모두 보여 주고, 서로 다르면 실패 |
| `node scripts/notices.mjs` | 의존성 목록으로 `THIRD_PARTY_NOTICES.md`를 다시 만듦 |
| `node scripts/release-local.mjs` | 이 PC에서 릴리스 계획, 빌드, 게시 (아래 참고) |

### 릴리스

릴리스는 Windows PC에서 빌드하고 GitHub CLI로 올립니다. GitHub Actions의 릴리스 워크플로는 손으로 시작할 때만 돕니다.

1. `node scripts/bump-version.mjs <버전>`을 실행하면 패키지 파일, `Cargo.lock`, README 배지의 버전이 모두 바뀌고 `docs/releases/v<버전>.md`가 생깁니다. 릴리스 노트를 영어로 채우고 커밋한 뒤, 태그는 직접 만들어 올립니다: `git tag v<버전>`, `git push origin v<버전>`. 릴리스 스크립트는 태그를 만들거나 올리지 않습니다.
2. 서명용 비밀 값은 환경 변수나 저장소 밖의 env 파일(기본 `C:\Workspace\.ratatosk-release\release.env`, 다른 곳이면 `RATATOSK_RELEASE_ENV`)에 한 줄에 하나씩 `KEY=VALUE`로 둡니다: `TAURI_SIGNING_PRIVATE_KEY`(또는 `TAURI_SIGNING_PRIVATE_KEY_PATH`), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`(비어 있어도 됩니다), `RATATOSK_UPDATER_PUBLIC_KEY`. 환경 변수에 이미 있는 값이 먼저입니다. 비밀 값은 출력하지 않습니다. 이름을 바꾸기 전의 설정도 그대로 씁니다. 새 이름이 없으면 `C:\Workspace\.strata-release\release.env`, `STRATA_RELEASE_ENV`, `STRATA_UPDATER_PUBLIC_KEY`를 읽습니다. GitHub Actions 워크플로는 공개 키를 지금도 저장소 시크릿 `STRATA_UPDATER_PUBLIC_KEY`에서 가져옵니다.
3. `node scripts/release-local.mjs`는 실제로 빌드하지 않고 계획과 빠진 것만 보여 줍니다.
4. `node scripts/release-local.mjs --build`는 시험, 린트, 배포 검사를 돌리고, 서버 실행 파일 두 개를 빌드하고(`scripts/build-server.sh` 또는 `--server-bin <arch>=<파일>`), 릴리스 설정을 확인하고, 업데이트 설정으로 설치 파일을 빌드해 `dist-release/v<버전>/`에 `latest.json`과 함께 모읍니다.
5. `node scripts/release-local.mjs --build --publish`는 여기에 더해 `gh release create --verify-tag`로 GitHub 릴리스를 만들고, `docs/releases/v<버전>.md`를 노트로 씁니다. 먼저 살펴보려면 `--draft`를, 이미 있는 릴리스의 파일을 바꾸려면 `--clobber`를 붙입니다.

## 보안과 개인 정보

Ratatosk에는 계정도, 사용 통계 수집도, 자체 서버도 없습니다. 내 SSH 클라이언트와 SSH 설정을 그대로 쓰고, 비밀번호나 OTP를 저장하지 않으며, 올린 서버 실행 파일은 해시를 확인한 뒤에 설치합니다. 서버 쪽 프로그램은 포트를 열지 않고 스스로 네트워크에 연결하지 않습니다. 업데이트에는 서명이 붙습니다. Gravatar 프로필 사진은 기본으로 꺼져 있습니다. Pull Request 기능은 계정을 연결해야 켜지고, 토큰은 운영체제의 자격 증명 저장소에만 둡니다. 지키는 약속 전체와 취약점 알리는 방법은 [SECURITY.md](SECURITY.md)에 있습니다.

## 기여하기

이슈와 풀 리퀘스트를 환영합니다. 준비, 돌려야 할 검사, 커밋 메시지 규칙은 [CONTRIBUTING.md](CONTRIBUTING.md)에 있습니다. 화면 문구는 [docs/copy-guide.md](docs/copy-guide.md)를 따릅니다.

## 라이선스

[MIT](LICENSE)입니다. 함께 쓰는 외부 구성 요소는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 있습니다.
