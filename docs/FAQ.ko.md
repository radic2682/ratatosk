# Strata FAQ

[English](FAQ.md)

처음에 많이 묻는 질문과 짧은 답입니다. 여기 없는 질문은 [이슈](https://github.com/radic2682/strata/issues/new/choose)로 남겨 주세요.

## 설치

### "Windows의 PC 보호" 경고가 뜹니다

설치 파일에 아직 코드 서명이 없어서 Microsoft Defender SmartScreen이 알아보지 못합니다. **추가 정보**를 누르고 **실행**을 누르세요. 받은 파일이 게시된 파일과 같은지는 PowerShell에서 `Get-FileHash Strata_<버전>_x64-setup.exe`로 확인할 수 있습니다.

처음 설치할 때만 해당합니다. 업데이트는 코드 서명과 상관없이 설치 전에 Strata 자체 minisign 서명으로 확인합니다. 코드 서명 계획은 [CODE_SIGNING.md](CODE_SIGNING.md)에 있습니다.

### 어떤 환경을 지원하나요?

- **내 PC:** x64 Windows 10과 11, 기본 OpenSSH 클라이언트.
- **서버:** x86_64 또는 ARM64(aarch64) Linux와 git 2.20 이상. 서버 실행 파일은 정적으로 링크(musl)되어 시스템 라이브러리가 필요 없으므로, 오래된 배포판을 포함해 흔한 배포판에서 모두 동작합니다.

아직 지원하지 않는 것: macOS와 Linux 데스크톱, 32비트 ARM 서버, BSD 같은 Linux가 아닌 서버. 실행 파일이 없는 서버에 연결하면 Strata가 알려 줍니다.

## 서버 쪽

### 서버에 무엇을 설치하나요?

내 홈 폴더에 파일 하나, `~/.strata/bin/<버전>/strata`를 둡니다. 어떤 Strata 버전으로 처음 연결할 때 SSH 연결로 올리고, SHA-256을 확인한 뒤에 실행 권한을 줍니다.

그 밖에는 없습니다. root 권한, 시스템 패키지, 서비스, cron 작업이 필요 없고, 셸 설정이나 저장소 설정도 바꾸지 않습니다. 프로세스(`strata serve`)는 Strata가 연결되어 있는 동안만 돌고, 연결이 끊기면 끝납니다.

### 어떻게 지우나요?

```sh
rm -rf ~/.strata
```

`~/.strata/bin/`에서 오래된 버전만 골라 지워도 됩니다. 나중에 Strata가 다시 연결하면 실행 파일을 다시 올립니다.

### 서버가 인터넷에 연결되지 않아도 되나요?

됩니다. 서버 실행 파일은 스스로 네트워크에 연결하지 않고 포트도 열지 않습니다. 모든 내용은 내 PC에서 연 SSH 연결로 오갑니다. 원격 저장소에 연결하는 것은 Fetch, Pull, Push뿐이고, 내가 누를 때만 그렇습니다. 이때는 서버의 `git`이 터미널에서와 같은 원격과 인증 정보로 동작합니다.

내 PC도 서버 작업에는 인터넷이 필요 없습니다. SSH 말고 Strata가 기본으로 보내는 요청은 GitHub에 업데이트를 확인하는 것 하나입니다. Gravatar 프로필 사진은 기본으로 꺼져 있고, 켜면 gravatar.com에 요청을 보냅니다. Pull Request와 이슈 기능은 계정을 연결해야 켜지고, 그 뒤에는 그 계정의 서버에 있는 저장소에 대해서만 그 서버와 통신합니다.

### 회사에서 서버에 프로그램을 올리지 못하게 합니다

관리자가 미리 설치해 둘 수 있습니다. 릴리스마다 `strata-<버전>-x86_64-unknown-linux-musl`, `strata-<버전>-aarch64-unknown-linux-musl`과 각각의 `.sha256` 파일을 올립니다. `uname -m`에 맞는 것을 고릅니다. 해시를 확인하고 각 사용자의 자리에 넣습니다.

```sh
# x86_64 서버 기준입니다. ARM64 서버(uname -m이 aarch64)는 aarch64-unknown-linux-musl 파일을 씁니다.
sha256sum -c strata-0.1.0-x86_64-unknown-linux-musl.sha256
install -D -m 755 strata-0.1.0-x86_64-unknown-linux-musl ~/.strata/bin/0.1.0/strata
```

파일이 있으면 Strata는 그것을 쓰고 아무것도 올리지 않습니다. 정책상 필요하면 소스에서 직접 빌드해도 됩니다(`cargo build -p strata-server --release --target x86_64-unknown-linux-musl`, ARM64는 `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld`를 주고 `aarch64-unknown-linux-musl`).

정책 때문이든, 홈 폴더가 `noexec`이든, Strata용 실행 파일이 없는 서버이든 홈 폴더에 프로그램을 올리거나 실행할 수 없으면 Strata가 알아서 실행 파일 없는 방식으로 바꿉니다. 이때는 같은 SSH 연결로 서버의 `sh`와 `git`만 쓰고 아무것도 올리지 않습니다. 서버마다 실행 파일 사용, 실행 파일 없이, 자동(기본값) 중에서 고를 수 있습니다. 이 방식은 그래프를 내 PC에서 만들기 때문에 큰 저장소에서 더 느립니다. 실시간 반영도 파일을 지켜보는 대신 몇 초마다 확인합니다. 대화형 Rebase, 실행 취소와 다시 실행, worktree, 서브모듈과 LFS 명령, gitflow는 이 방식에서 쓸 수 없습니다.

### root로 실행되나요? 다른 사용자의 파일을 볼 수 있나요?

아닙니다. 로그인한 사용자로, 그 사용자의 권한 그대로 실행됩니다.

## 연결

### 내 SSH 설정을 쓰나요?

네. Windows OpenSSH 클라이언트(`ssh.exe`)를 실행하므로 `~/.ssh/config`, `known_hosts`, 키, `ssh-agent`, `ProxyJump`, `ProxyCommand` 같은 설정이 터미널과 똑같이 동작합니다. 서버 목록에는 설정 파일의 `Host` 항목 중 와일드카드가 없는 것이 나오고, `user@host:port`를 직접 적어도 됩니다.

### 서버가 OTP나 비밀번호를 묻습니다. 쓸 수 있나요?

네. ssh가 비밀번호, 일회용 코드, 키 암호 문구, 처음 보는 호스트 키를 물으면 Strata가 창으로 보여 주고 답을 ssh에 그대로 넘깁니다. 답은 저장하지도 기록하지도 않으므로, 터미널처럼 다음 연결 때 다시 묻습니다. 자꾸 묻는 것이 번거로우면 `ssh-agent`와 키 인증을 쓰거나, 정책이 허락하면 SSH 연결 공유를 쓰세요.

### ProxyJump나 점프 서버를 거쳐도 되나요?

됩니다. SSH 설정에 적어 두면 됩니다. 거치는 서버마다 묻는 내용이 같은 창으로 뜨고, 서버 실행 파일은 마지막 서버에만 둡니다.

### 연결이 안 됩니다. 무엇부터 보면 되나요?

PowerShell에서 같은 서버로 `ssh <서버>`를 실행해 보세요. 거기서 안 되면 Strata에서도 같은 이유로 안 됩니다. 거기서는 되는데 Strata에서만 안 되면 **진단 정보 복사**로 얻은 내용을 서버 이름을 가린 뒤 이슈로 남겨 주세요.

## 쓰기

### Strata가 내 저장소를 바꾸나요?

내가 시킬 때만 바꿉니다. 스테이징, 커밋, 브랜치 전환, Fetch, Pull, Push 같은 작업입니다. 모든 변경은 서버의 `git`으로 하므로 훅과 설정이 그대로 적용됩니다. 이력을 읽고 파일을 지켜보는 동안에는 저장소에 아무것도 쓰지 않습니다.

### Pull Request나 Merge Request를 볼 수 있나요?

**설정 > 계정**에서 계정을 연결하면 됩니다. GitHub과 GitHub Enterprise, GitLab과 직접 운영하는 GitLab, Gitea와 Forgejo를 지원합니다. 개인 액세스 토큰을 만들어 붙여 넣으세요. 화면에 토큰 만드는 페이지 링크가 있습니다. GitHub은 `repo`, GitLab은 `api`, Gitea/Forgejo는 저장소와 이슈 권한이 필요합니다. Strata는 토큰을 한 번 확인한 뒤, 원격이 그 서버에 있는 저장소의 열린 Pull Request를 CI 상태와 함께 보여 줍니다. 내용 읽기, 로컬 브랜치로 받기, 새로 만들기, 열린 이슈 보기를 할 수 있습니다. 원격 주소에 서버 이름 대신 ssh 별칭을 쓴다면 **다른 호스트 이름**에 별칭을 넣으세요.

### 토큰은 어디에 저장하나요?

운영체제의 자격 증명 저장소에만 저장합니다. Windows 자격 증명 관리자, macOS 키체인, Linux의 Secret Service입니다. 파일이나 로그에는 쓰지 않고, 넣은 뒤에는 화면에서도 다시 볼 수 없습니다. 계정을 연결하기 전에는 아무 데도 요청을 보내지 않고, 연결한 뒤에도 그 계정의 서버에만 HTTPS로 보냅니다. 연결을 끊으면 저장한 토큰을 지웁니다. 더 쓰지 않을 토큰이면 서버에서도 지우세요.

### 아주 큰 저장소에서도 괜찮나요?

네, 그런 저장소를 위해 만들었습니다. 이력은 서버에서 읽고 화면에 보이는 줄만 보냅니다. 파일 감시는 `.git/objects`를 건너뛰고, inotify 감시 개수가 시스템 한도에 닿으면 주기적으로 확인하는 방식으로 바꿉니다.
