//! One ssh process per connected host: bootstrap, upload, then framed RPC.
//!
//! Independent of Tauri so it can be driven from tests and examples; the app
//! plugs in a [`SessionSink`] that turns callbacks into window events.

use crate::askpass::{self, AskpassEnv};
use crate::hosts;
use ratatosk_protocol::{
    read_frame_raw, write_frame, ClientMsg, ErrorCode, Event, Request, Response, RpcError,
    RpcResult, ServerMsg, PROTOCOL_VERSION,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// ssh options for every session.
///
/// Compression pays off: graph pages are large, very repetitive JSON. The
/// rest neutralizes `~/.ssh/config` directives that would break or burden a
/// Ratatosk session: a configured `RemoteCommand` (ssh refuses a command-line
/// command next to it), forwards (bind conflicts with a terminal or a second
/// session), X11 forwarding and TTY allocation (would mangle the binary
/// stream). Agent forwarding is left to the user's config: git on the server
/// runs ssh for Fetch, Pull and Push, and with `ForwardAgent yes` it signs in
/// to the remote with the keys on this computer, as in the user's terminal.
pub const SSH_OPTIONS: &[&str] = &[
    "-T",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "Compression=yes",
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardX11=no",
];

/// How long to wait for `Hello` once the server was started.
const HELLO_TIMEOUT: Duration = Duration::from_secs(30);
/// Bootstrap may go this long without progress (a boot line, an upload
/// finishing) before the attempt is given up. Paused while a prompt is open
/// or an upload is being written.
const BOOT_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const PING_INTERVAL: Duration = Duration::from_secs(10);
const PING_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a graceful disconnect (stdin EOF) may take before the ssh process is killed.
const GRACEFUL_EXIT: Duration = Duration::from_secs(3);
/// Kept tail of ssh's stderr, for error messages.
const STDERR_KEEP: usize = 16 * 1024;
/// Longest bootstrap line read before `RATATOSK_READY`.
const MAX_BOOT_LINE: u64 = 8 * 1024;

// ───────────────────────── events ─────────────────────────

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConnState {
    Connecting,
    Uploading,
    Ready,
    Closed,
}

/// Payload of the `ratatosk://connection` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionEvent {
    pub session_id: String,
    pub state: ConnState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u32>,
}

pub trait SessionSink: Send + Sync + 'static {
    fn connection(&self, ev: ConnectionEvent);
    fn repo_event(&self, session_id: &str, event: Event);
    /// `client_id`: the UI's own id for the request, when it gave one.
    fn progress(&self, session_id: &str, request_id: u64, client_id: Option<&str>, line: String);
    /// The session ended (ssh exited); called once, after the `closed` event.
    fn closed(&self, _session_id: &str) {}
}

// ───────────────────────── options ─────────────────────────

/// A connect attempt in progress, so the UI can cancel it (`disconnect` with
/// the id from the `connecting` event) and the bootstrap watchdog can stop it.
pub struct Attempt {
    cancelled: AtomicBool,
    timed_out: AtomicBool,
    done: AtomicBool,
    /// Set while the upload is being written (slow links take a while).
    uploading: AtomicBool,
    last_activity: Mutex<Instant>,
    child: Mutex<Option<Arc<Mutex<Child>>>>,
}

impl Default for Attempt {
    fn default() -> Self {
        Attempt {
            cancelled: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            done: AtomicBool::new(false),
            uploading: AtomicBool::new(false),
            last_activity: Mutex::new(Instant::now()),
            child: Mutex::new(None),
        }
    }
}

impl Attempt {
    /// Stops the attempt: ssh is killed and `connect` fails with "cancelled".
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.kill_child();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn kill_child(&self) {
        let child = lock(&self.child).clone();
        if let Some(c) = child {
            let _ = lock(&c).kill();
        }
    }

    fn touch(&self) {
        *lock(&self.last_activity) = Instant::now();
    }

    fn idle_for(&self) -> Duration {
        lock(&self.last_activity).elapsed()
    }
}

/// Ends the bootstrap if it makes no progress for [`BOOT_IDLE_TIMEOUT`]
/// (e.g. a shell rc file that hangs), not counting time spent on prompts or
/// writing the upload.
fn start_boot_watchdog(
    attempt: Arc<Attempt>,
    askpass: Option<Arc<askpass::Askpass>>,
    session_id: String,
) {
    let _ = std::thread::Builder::new()
        .name("ssh-boot-watchdog".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            if attempt.done.load(Ordering::SeqCst) || attempt.is_cancelled() {
                return;
            }
            let paused = attempt.uploading.load(Ordering::SeqCst)
                || askpass
                    .as_ref()
                    .is_some_and(|a| a.has_open_prompt(&session_id));
            if paused {
                attempt.touch();
            } else if attempt.idle_for() > BOOT_IDLE_TIMEOUT {
                log::warn!("session {session_id}: bootstrap made no progress, giving up");
                attempt.timed_out.store(true, Ordering::SeqCst);
                attempt.kill_child();
                return;
            }
        });
}

/// Marks the attempt finished (stops the watchdog) when dropped.
struct AttemptDone(Arc<Attempt>);

impl Drop for AttemptDone {
    fn drop(&mut self) {
        self.0.done.store(true, Ordering::SeqCst);
    }
}

pub struct ConnectOptions {
    /// ssh config alias or `user@host[:port]`.
    pub target: String,
    /// Version directory on the server (`~/.ratatosk/bin/<version>`).
    pub version: String,
    /// Directories holding `<arch>/ratatosk`, searched in order.
    pub server_dirs: Vec<PathBuf>,
    pub askpass: Option<AskpassEnv>,
    /// Used to tell "the user cancelled a prompt" apart from other failures.
    pub askpass_server: Option<Arc<askpass::Askpass>>,
    /// Extra ssh options placed before the destination (tests).
    pub extra_ssh_args: Vec<String>,
    /// Overrides the ssh executable (tests).
    pub ssh_path: Option<PathBuf>,
    /// Handle to cancel this attempt from elsewhere.
    pub attempt: Option<Arc<Attempt>>,
    /// The exe that answers `serve` for `:local` (default: this app; tests).
    pub local_exe: Option<PathBuf>,
    /// Extra environment for the local server and the git it runs (the read-only view's
    /// credentials for fetching missing file contents; never written to a file or a log).
    pub local_env: Vec<(String, String)>,
    /// Agent, agentless or auto (see [`crate::agentless`]).
    pub mode: crate::agentless::ConnectMode,
}

impl ConnectOptions {
    pub fn new(target: impl Into<String>) -> Self {
        ConnectOptions {
            target: target.into(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            server_dirs: Vec::new(),
            askpass: None,
            askpass_server: None,
            extra_ssh_args: Vec::new(),
            ssh_path: None,
            attempt: None,
            local_exe: None,
            local_env: Vec::new(),
            mode: crate::agentless::ConnectMode::default(),
        }
    }
}

// ───────────────────────── bootstrap ─────────────────────────

/// The remote command: `sh -c '<script>'`. One line, no single quotes inside,
/// so it survives bash, zsh, fish and csh as the login shell.
///
/// Upload path: the file is written with umask 077, its SHA-256 is checked
/// with the first tool found (sha256sum, shasum, openssl, busybox), and only a
/// verified file is made executable and moved into place. Exit codes: 90 write
/// failed, 91 checksum mismatch, 92 no checksum tool. Each attempt writes its
/// own temp file (`ratatosk.tmp.<pid>`), stale ones are swept. The caller's umask is
/// restored before `exec`, so files git creates through the server are normal.
///
/// `expected` is the SHA-256 of each bundled binary by resource arch (`x86_64`,
/// `aarch64`). An installed binary is reused only when its checksum matches the one
/// for the server's arch; otherwise (a stale binary of the same version, e.g. a dev or
/// patch rebuild) it is uploaded again. An admin pre-install of the release asset has
/// the same checksum and is kept. Without a checksum tool, or without an expected sum
/// for the arch, the installed binary is used as before.
pub fn bootstrap_command(version: &str, expected: &[(&str, String)]) -> String {
    // The version is ours, but keep anything shell-active out regardless.
    let version: String = version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_'))
        .collect();
    // Only a well-formed SHA-256 reaches the script; anything else counts as unknown.
    let hex = |v: &str| -> String {
        if v.len() == 64 && v.chars().all(|c| c.is_ascii_hexdigit()) {
            v.to_ascii_lowercase()
        } else {
            String::new()
        }
    };
    let sum_for = |arch: &str| {
        expected
            .iter()
            .find(|(a, _)| *a == arch)
            .map(|(_, s)| hex(s))
            .unwrap_or_default()
    };
    let (x86, arm) = (sum_for("x86_64"), sum_for("aarch64"));
    let script = [
        // A login script may have printed text without a final newline; the
        // markers below must start a line of their own.
        "echo".into(),
        format!("V={version}; D=\"$HOME/.ratatosk/bin/$V\"; B=\"$D/ratatosk\""),
        // First checksum tool found; empty H when there is none.
        "h() { if command -v sha256sum >/dev/null 2>&1; then H=$(sha256sum \"$1\"); elif command -v shasum >/dev/null 2>&1; then H=$(shasum -a 256 \"$1\"); elif command -v openssl >/dev/null 2>&1; then H=$(openssl dgst -sha256 -r \"$1\"); elif command -v busybox >/dev/null 2>&1; then H=$(busybox sha256sum \"$1\"); else H=; fi; H=${H%% *}; }".into(),
        format!("case $(uname -m) in x86_64|amd64|x64) E={x86} ;; aarch64|arm64) E={arm} ;; *) E= ;; esac"),
        "if [ -x \"$B\" ]; then h \"$B\"; if [ -z \"$E\" ] || [ -z \"$H\" ] || [ \"$H\" = \"$E\" ]; then echo RATATOSK_READY; exec \"$B\" serve; fi; fi".into(),
        "echo \"RATATOSK_NEED $(uname -s) $(uname -m)\"".into(),
        "IFS= read -r SIZE; IFS= read -r SUM".into(),
        // One temp file per attempt: parallel first connects must not share it.
        "T=\"$B.tmp.$$\"; M=$(umask); umask 077".into(),
        "mkdir -p \"$D\" || exit 90".into(),
        // Leftovers of attempts that died mid-upload (older than 10 minutes).
        "find \"$D\" -maxdepth 1 -name \"ratatosk.tmp.*\" -mmin +10 -exec rm -f {} + 2>/dev/null"
            .into(),
        LEGACY_CLEANUP.into(),
        "head -c \"$SIZE\" > \"$T\" || { rm -f \"$T\"; exit 90; }".into(),
        "h \"$T\"; if [ -z \"$H\" ]; then rm -f \"$T\"; exit 92; fi".into(),
        "[ \"$H\" = \"$SUM\" ] || { rm -f \"$T\"; exit 91; }".into(),
        "umask \"$M\"".into(),
        "chmod 755 \"$T\" && mv -f \"$T\" \"$B\" && echo RATATOSK_READY && exec \"$B\" serve".into(),
    ]
    .join("; ");
    format!("sh -c '{script}'")
}

/// Part of an upload: removes `~/.strata/bin`, where the app kept its server binaries before it
/// was renamed from Strata, but only when it holds nothing else: every entry is a real folder
/// (not a link) containing a `strata` file and at most `strata.tmp.*` leftovers. Then
/// `~/.strata` goes too if it ends up empty. Nothing else under `~/.strata` is touched.
pub const LEGACY_CLEANUP: &str = concat!(
    "O=\"$HOME/.strata/bin\"; if [ -d \"$O\" ]; then [ -L \"$O\" ] || { K=1; ",
    "for v in \"$O\"/* \"$O\"/.*; do case ${v##*/} in .|..) continue ;; esac; ",
    "[ -e \"$v\" ] || [ -L \"$v\" ] || continue; ",
    "if [ -L \"$v\" ]; then K=0; elif [ -d \"$v\" ] && [ -f \"$v/strata\" ]; then ",
    "for f in \"$v\"/* \"$v\"/.*; do case ${f##*/} in .|..) continue ;; esac; ",
    "[ -e \"$f\" ] || [ -L \"$f\" ] || continue; ",
    "case ${f##*/} in strata|strata.tmp.*) if [ -L \"$f\" ]; then K=0; elif [ -f \"$f\" ]; then :; else K=0; fi ;; *) K=0 ;; esac; done; ",
    "else K=0; fi; done; ",
    "if [ \"$K\" = 1 ]; then rm -rf \"$O\"; rmdir \"$HOME/.strata\" 2>/dev/null; fi; }; fi"
);

/// Normalizes `uname -m` to our resource directory names. Only 64-bit userlands map:
/// `armv8l` (and `armv7l`, `i686`, …) is a 32-bit userland where neither bundled
/// binary runs, so it gets the "no program for this server" message.
pub fn map_arch(uname_m: &str) -> Option<&'static str> {
    match uname_m.trim().to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" | "x64" => Some("x86_64"),
        "aarch64" | "arm64" => Some("aarch64"),
        _ => None,
    }
}

/// What a line printed before `RATATOSK_READY` means.
#[derive(Debug, PartialEq, Eq)]
pub enum BootLine {
    Ready,
    Need {
        os: String,
        arch: String,
    },
    /// Anything else (shell rc noise); ignored.
    Other,
}

pub fn parse_boot_line(line: &str) -> BootLine {
    let line = line.trim_end_matches(['\r', '\n']).trim();
    if line == "RATATOSK_READY" {
        return BootLine::Ready;
    }
    if let Some(rest) = line.strip_prefix("RATATOSK_NEED ") {
        let mut parts = rest.split_whitespace();
        let os = parts.next().unwrap_or("").to_string();
        let arch = parts.next().unwrap_or("").to_string();
        return BootLine::Need { os, arch };
    }
    BootLine::Other
}

/// Finds the bundled server binary for a `uname -s`/`uname -m` pair.
pub fn find_server_binary(dirs: &[PathBuf], os: &str, arch: &str) -> Result<PathBuf, String> {
    let unsupported = || {
        tr!(
            format!("이 서버({os} {arch})용 실행 파일이 없습니다. 지금은 Linux x86_64와 aarch64 서버만 지원합니다."),
            format!("There's no server program for this machine ({os} {arch}). Ratatosk supports Linux x86_64 and aarch64 servers for now.")
        )
    };
    if !os.eq_ignore_ascii_case("linux") {
        return Err(unsupported());
    }
    let Some(dir) = map_arch(arch) else {
        return Err(unsupported());
    };
    dirs.iter()
        .map(|d| d.join(dir).join("ratatosk"))
        .find(|p| p.is_file())
        .ok_or_else(unsupported)
}

/// SHA-256 (hex) of each bundled server binary, by resource arch, for the bootstrap's
/// "is the installed binary current" check. Missing files are skipped.
pub fn bundled_checksums(dirs: &[PathBuf]) -> Vec<(&'static str, String)> {
    ["x86_64", "aarch64"]
        .into_iter()
        .filter_map(|arch| {
            let path = dirs
                .iter()
                .map(|d| d.join(arch).join("ratatosk"))
                .find(|p| p.is_file())?;
            let bytes = std::fs::read(path).ok()?;
            let sum = Sha256::digest(&bytes);
            Some((arch, sum.iter().map(|b| format!("{b:02x}")).collect()))
        })
        .collect()
}

/// `<size>\n<sha256hex>\n` header for the upload.
pub fn upload_header(bytes: &[u8]) -> String {
    let sum = Sha256::digest(bytes);
    let hex: String = sum.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}\n{}\n", bytes.len(), hex)
}

// ───────────────────────── error text ─────────────────────────
//
// Error strings handed to the UI: a short sentence pair (what happened, what
// to do) on the first line, then optionally a blank line and the raw ssh
// output for a "details" toggle.

/// A diagnosed failure: headline plus raw details.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub summary: String,
    /// ssh's own output (tail), or an exit code note; may be empty.
    pub detail: String,
    /// The summary is a catch-all, not a specific diagnosis.
    generic: bool,
    /// `detail` is only an exit-code note.
    detail_is_code: bool,
}

impl Failure {
    /// Replaces a catch-all headline with a more fitting one for the context.
    pub fn retitle(mut self, title: impl Into<String>) -> Self {
        if self.generic {
            self.summary = title.into();
            self.generic = false;
            if self.detail_is_code {
                self.detail.clear();
                self.detail_is_code = false;
            }
        }
        self
    }

    pub fn message(&self) -> String {
        if self.detail.trim().is_empty() {
            self.summary.clone()
        } else {
            format!("{}\n\n{}", self.summary, self.detail.trim())
        }
    }
}

/// Joins a headline and optional details the way the UI expects.
pub fn with_details(summary: &str, details: &str) -> String {
    if details.trim().is_empty() {
        summary.to_string()
    } else {
        format!("{summary}\n\n{}", details.trim())
    }
}

fn msg_connect_failed() -> String {
    tr!(
        "서버에 연결하지 못했습니다. 주소와 계정을 확인하세요.",
        "Couldn't connect to the server. Check the address and account."
    )
    .into()
}

/// Diagnoses a failed ssh/bootstrap from its exit code and stderr.
pub fn diagnose(exit_code: Option<i32>, stderr: &str) -> Failure {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .filter(|l| !l.starts_with("Warning: Permanently added"))
        .filter(|l| {
            !l.starts_with("**")
                && !l.contains("post-quantum")
                && !l.contains("store now, decrypt later")
        })
        .collect();
    let low = lines.join("\n").to_lowercase();
    let has = |s: &str| low.contains(&s.to_lowercase());

    let mut generic = false;
    let summary: String = if has("REMOTE HOST IDENTIFICATION HAS CHANGED") {
        tr!(
            "서버의 호스트 키가 바뀌었습니다. 관리자에게 확인한 뒤 known_hosts에서 지우세요.",
            "The server's host key has changed. Check with the server admin, then remove its entry from known_hosts."
        )
        .into()
    } else if has("Host key verification failed") {
        tr!(
            "호스트 키를 확인하지 못했습니다. 다시 연결해서 키를 확인하세요.",
            "Couldn't verify the host key. Connect again and confirm the key."
        )
        .into()
    } else if has("Permission denied (publickey)") {
        // The server offers no password login: only a registered key gets in.
        tr!(
            "로그인하지 못했습니다. 이 서버는 키로만 로그인합니다. 사용자 이름을 확인하고, 이 컴퓨터의 공개 키를 서버에 등록하세요.",
            "Couldn't log in. This server only accepts keys. Check the user name and add this computer's public key to the server."
        )
        .into()
    } else if has("Permission denied")
        || has("Too many authentication failures")
        || has("no more authentication methods")
    {
        tr!(
            "로그인하지 못했습니다. 사용자 이름과 키 또는 비밀번호를 확인하세요.",
            "Couldn't log in. Check the user name and your key or password."
        )
        .into()
    } else if has("Could not resolve hostname")
        || has("No such host is known")
        || has("Name or service not known")
    {
        tr!(
            "서버 주소를 찾지 못했습니다. 주소를 확인하세요.",
            "Couldn't find the server. Check the address."
        )
        .into()
    } else if has("Connection refused") {
        tr!(
            "서버에 연결하지 못했습니다. 주소와 포트를 확인하세요.",
            "Couldn't connect to the server. Check the address and port."
        )
        .into()
    } else if has("Network is unreachable") || has("No route to host") || has("unreachable") {
        tr!(
            "서버에 닿지 않습니다. 네트워크 연결을 확인하세요.",
            "Can't reach the server. Check your network connection."
        )
        .into()
    } else if has("timed out") || has("Timeout, server") {
        tr!(
            "서버가 응답하지 않습니다. 네트워크와 서버 상태를 확인하세요.",
            "The server isn't responding. Check your network and the server."
        )
        .into()
    } else if has("Connection reset")
        || has("Connection closed by")
        || has("kex_exchange_identification")
    {
        tr!(
            "서버가 연결을 끊었습니다. 잠시 뒤 다시 연결하세요.",
            "The server closed the connection. Try again in a moment."
        )
        .into()
    } else if has("Bad configuration option")
        || has("Bad owner or permissions")
        || has("Can't open user config")
    {
        tr!(
            "ssh 설정 파일에 문제가 있습니다. 설정 파일을 확인하세요.",
            "There's a problem with your ssh config. Check the config file."
        )
        .into()
    } else {
        match exit_code {
            Some(90) => tr!(
                "서버에 실행 파일을 저장하지 못했습니다. 홈 폴더의 디스크 공간과 권한을 확인하세요.",
                "Couldn't save the server program. Check disk space and permissions in your home folder on the server."
            )
            .into(),
            Some(91) => tr!("업로드한 실행 파일이 손상되었습니다. 다시 연결하세요.", "The uploaded server program was corrupted. Connect again.").into(),
            Some(92) => tr!(
                "서버에서 파일 검사 도구(sha256sum)를 찾지 못했습니다. coreutils를 설치하세요.",
                "Couldn't find a checksum tool (sha256sum) on the server. Install coreutils there or ask the server admin."
            )
            .into(),
            Some(126) | Some(127) => tr!(
                "서버에서 ratatosk를 실행하지 못했습니다. 홈 폴더에서 프로그램을 실행할 수 있는지 확인하세요.",
                "Couldn't run ratatosk on the server. Check that programs can run from your home folder."
            )
            .into(),
            _ => {
                generic = true;
                msg_connect_failed()
            }
        }
    };

    // Keep the tail of the output short enough for a details box.
    let tail = &lines[lines.len().saturating_sub(8)..];
    let mut detail = tail.join("\n");
    let count = detail.chars().count();
    if count > 800 {
        detail = detail.chars().skip(count - 800).collect();
    }
    let mut f = Failure {
        summary,
        detail,
        generic,
        detail_is_code: false,
    };
    if f.detail.is_empty() {
        if let Some(c) = exit_code {
            f.detail = tr!(format!("종료 코드 {c}"), format!("exit code {c}"));
            f.detail_is_code = true;
        }
    }
    f
}

/// [`diagnose`] as a UI message.
pub fn describe_failure(exit_code: Option<i32>, stderr: &str) -> String {
    diagnose(exit_code, stderr).message()
}

/// Why a session's ssh ended unexpectedly. Before `Hello` (the server failed
/// to start) the exit code matters; afterwards it is just noise.
pub fn describe_drop(exit_code: Option<i32>, stderr: &str, before_hello: bool) -> String {
    if before_hello {
        diagnose(exit_code, stderr)
            .retitle(tr!(
                "서버 프로그램을 시작하지 못했습니다. 다시 연결하세요.",
                "Couldn't start the server program. Connect again."
            ))
            .message()
    } else {
        // A live session dropped (network loss, laptop sleep, server killed):
        // one fixed headline so the UI can offer to reconnect; the specific
        // diagnosis and ssh's words go to the details.
        let f = diagnose(None, stderr);
        let mut details = if f.generic {
            f.detail.clone()
        } else {
            format!("{}\n{}", f.summary, f.detail)
        };
        if details.trim().is_empty() {
            if let Some(c) = exit_code {
                details = tr!(format!("ssh 종료 코드 {c}"), format!("ssh exit code {c}"));
            }
        }
        with_details(
            tr!(
                "연결이 끊겼습니다. 다시 연결하세요.",
                "The connection was lost. Connect again."
            ),
            &details,
        )
    }
}

/// [`describe_drop`] for a session on this computer: no ssh, so the words and the
/// diagnosis differ. A stop of the local server before `Hello` is a start failure.
pub fn describe_local_drop(exit_code: Option<i32>, stderr: &str, before_hello: bool) -> String {
    let mut details = stderr.trim().to_string();
    if details.chars().count() > 800 {
        let skip = details.chars().count() - 800;
        details = details.chars().skip(skip).collect();
    }
    if let Some(c) = exit_code {
        let code = tr!(format!("종료 코드 {c}"), format!("exit code {c}"));
        details = if details.is_empty() {
            code
        } else {
            format!("{details}\n{code}")
        };
    }
    with_details(
        if before_hello {
            tr!(
                "이 컴퓨터의 서버 프로그램을 시작하지 못했습니다. 앱을 다시 시작하세요.",
                "Couldn't start the server program on this computer. Restart the app."
            )
        } else {
            tr!(
                "이 컴퓨터의 서버 프로그램이 멈췄습니다. 다시 여세요.",
                "The server program on this computer stopped. Open it again."
            )
        },
        &details,
    )
}

fn closed_error() -> RpcError {
    RpcError {
        code: ErrorCode::Disconnected,
        message: tr!(
            "연결이 끊겼습니다. 다시 연결하세요.",
            "The connection was lost. Connect again."
        )
        .into(),
    }
}

// ───────────────────────── ssh executable ─────────────────────────

/// Where the system ssh lives, tried before PATH.
///
/// Windows: `%SystemRoot%\System32\OpenSSH\ssh.exe`. macOS and Linux:
/// `/usr/bin/ssh` (the system client; on macOS the one that knows the
/// Keychain). A GUI app on macOS gets a minimal PATH, so the usual
/// package-manager locations are listed after PATH as well.
fn system_ssh_candidates() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("windir"))
            .map(|root| {
                vec![PathBuf::from(root)
                    .join("System32")
                    .join("OpenSSH")
                    .join("ssh.exe")]
            })
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        vec![PathBuf::from("/usr/bin/ssh")]
    }
}

/// Fallbacks after PATH (macOS GUI apps don't see a shell's PATH).
fn extra_ssh_candidates() -> Vec<PathBuf> {
    if cfg!(windows) {
        Vec::new()
    } else {
        ["/usr/local/bin/ssh", "/opt/homebrew/bin/ssh", "/bin/ssh"]
            .iter()
            .map(PathBuf::from)
            .collect()
    }
}

/// The system ssh (see [`system_ssh_candidates`]), else `ssh` on PATH, else
/// the usual package-manager locations.
pub fn find_ssh() -> Option<PathBuf> {
    if let Some(p) = system_ssh_candidates().into_iter().find(|p| p.is_file()) {
        return Some(p);
    }
    let name = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    std::env::var_os("PATH")
        .and_then(|path| {
            std::env::split_paths(&path)
                .map(|d| d.join(name))
                .find(|p| p.is_file())
        })
        .or_else(|| extra_ssh_candidates().into_iter().find(|p| p.is_file()))
}

pub(crate) fn msg_ssh_missing() -> String {
    if cfg!(windows) {
        tr!(
            "ssh를 찾지 못했습니다. Windows 설정의 선택적 기능에서 OpenSSH 클라이언트를 설치하세요.",
            "Couldn't find ssh. Install OpenSSH Client from Optional features in Windows Settings."
        )
        .into()
    } else if cfg!(target_os = "macos") {
        tr!(
            "ssh를 찾지 못했습니다. /usr/bin/ssh가 있는지 확인하세요.",
            "Couldn't find ssh. Check that /usr/bin/ssh exists."
        )
        .into()
    } else {
        tr!(
            "ssh를 찾지 못했습니다. 패키지 관리자로 OpenSSH 클라이언트(openssh-client)를 설치하세요.",
            "Couldn't find ssh. Install the OpenSSH client (openssh-client) with your package manager."
        )
        .into()
    }
}

/// Sets up a helper process (ssh) the way every platform needs it:
///
/// - Windows: no console window. The caller puts it into a [`job::Job`].
/// - macOS/Linux: its own session and process group (`setsid`), so it has no
///   controlling terminal (ssh then asks through `SSH_ASKPASS`, never on a tty)
///   and [`job::Job`] can kill it with everything it started (askpass,
///   ProxyCommand helpers) in one `killpg`.
/// - Linux also: `PR_SET_PDEATHSIG` = SIGKILL, so ssh dies with the app even
///   when the app crashes. The signal follows the *thread* that spawned the
///   child, so spawn through [`spawn_child`], which uses a thread that lives as
///   long as the app. macOS has no equivalent: the exit hook (`prepare_exit`)
///   and the job's drop kill the group, and on a crash ssh still sees stdin EOF.
pub(crate) fn configure_child(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        #[cfg(target_os = "linux")]
        // SAFETY: getpid has no preconditions.
        let parent = unsafe { libc::getpid() };
        // SAFETY: only async-signal-safe calls (setsid, prctl, getppid, _exit)
        // run between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                #[cfg(target_os = "linux")]
                {
                    if libc::prctl(
                        libc::PR_SET_PDEATHSIG,
                        libc::SIGKILL as libc::c_ulong,
                        0,
                        0,
                        0,
                    ) == -1
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    // The app died between fork and prctl: nobody will ever kill us.
                    if libc::getppid() != parent {
                        libc::_exit(1);
                    }
                }
                Ok(())
            });
        }
    }
}

/// Spawns a command set up with [`configure_child`]. On Linux the spawn
/// happens on one long-lived thread (see there); elsewhere directly.
pub(crate) fn spawn_child(cmd: Command) -> std::io::Result<Child> {
    #[cfg(target_os = "linux")]
    {
        spawner::spawn(cmd)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut cmd = cmd;
        cmd.spawn()
    }
}

#[cfg(target_os = "linux")]
mod spawner {
    //! `PR_SET_PDEATHSIG` fires when the thread that forked the child exits,
    //! and the tokio blocking pool retires idle threads after a few seconds.
    //! All helper processes are therefore forked by this one thread, which
    //! lives as long as the app.

    use std::process::{Child, Command};
    use std::sync::{mpsc, OnceLock};

    type Job = (Command, mpsc::Sender<std::io::Result<Child>>);

    static TX: OnceLock<Option<mpsc::Sender<Job>>> = OnceLock::new();

    pub fn spawn(mut cmd: Command) -> std::io::Result<Child> {
        let tx = TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<Job>();
            std::thread::Builder::new()
                .name("child-spawner".into())
                .spawn(move || {
                    for (mut cmd, reply) in rx {
                        let _ = reply.send(cmd.spawn());
                    }
                })
                .ok()
                .map(|_| tx)
        });
        let Some(tx) = tx else {
            // No spawner thread: the child then dies with this thread instead.
            return cmd.spawn();
        };
        let (reply_tx, reply_rx) = mpsc::channel();
        if let Err(mpsc::SendError((c, _))) = tx.send((cmd, reply_tx)) {
            cmd = c;
            return cmd.spawn();
        }
        reply_rx
            .recv()
            .unwrap_or_else(|_| Err(std::io::Error::other("the spawner thread is gone")))
    }
}

// ───────────────────────── child process plumbing ─────────────────────────

pub(crate) mod job {
    //! One job object per session holds ssh and everything it starts
    //! (askpass, ProxyCommand/ProxyJump helpers). Those descendants inherit
    //! our stdout pipe, so while any of them lives we would never see EOF;
    //! terminating the job once ssh has exited closes them all. The job also
    //! kills its members when its last handle closes, so an app crash leaves
    //! nothing behind.
    //!
    //! macOS/Linux: the same idea with a process group. ssh is started as the
    //! leader of its own session and group (`setsid`, see
    //! [`configure_child`](super::configure_child)), its helpers inherit the
    //! group, and terminating is one `killpg`. Dropping the job kills the group
    //! too. The group id is forgotten after the first kill, so a later kill can
    //! never hit a recycled id.

    #[cfg(windows)]
    pub struct Job(windows_sys::Win32::Foundation::HANDLE);

    #[cfg(unix)]
    pub struct Job {
        pgid: std::sync::atomic::AtomicI32,
    }

    #[cfg(not(any(windows, unix)))]
    pub struct Job;

    // SAFETY: a job handle is a process-wide kernel handle; any thread may use it.
    #[cfg(windows)]
    unsafe impl Send for Job {}
    #[cfg(windows)]
    unsafe impl Sync for Job {}

    #[cfg(windows)]
    impl Job {
        pub fn new() -> Option<Job> {
            use windows_sys::Win32::System::JobObjects::{
                CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            };
            // SAFETY: plain Win32 calls with valid arguments; the handle is owned by Job.
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return None;
                }
                let job = Job(h);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    return None;
                }
                Some(job)
            }
        }

        /// False if Windows refused (e.g. a parent job that forbids nesting).
        pub fn adopt(&self, child: &std::process::Child) -> bool {
            use std::os::windows::io::AsRawHandle;
            self.adopt_handle(child.as_raw_handle())
        }

        /// [`adopt`](Self::adopt) for a process handle from elsewhere (a pty child).
        pub fn adopt_handle(&self, process: std::os::windows::io::RawHandle) -> bool {
            use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
            // SAFETY: both handles are valid for the duration of the call.
            unsafe { AssignProcessToJobObject(self.0, process as _) != 0 }
        }

        /// Kills everything still in the job.
        pub fn terminate(&self) {
            use windows_sys::Win32::System::JobObjects::TerminateJobObject;
            // SAFETY: valid job handle.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    #[cfg(windows)]
    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: we own the handle; closing it kills remaining members.
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }

    #[cfg(unix)]
    impl Job {
        pub fn new() -> Option<Job> {
            Some(Job {
                pgid: std::sync::atomic::AtomicI32::new(0),
            })
        }

        /// The child must lead its own process group (`setsid` before exec).
        pub fn adopt(&self, child: &std::process::Child) -> bool {
            self.adopt_pid(child.id())
        }

        /// [`adopt`](Self::adopt) by pid (a pty child, which is a session leader).
        pub fn adopt_pid(&self, pid: u32) -> bool {
            match i32::try_from(pid) {
                Ok(p) if p > 1 => {
                    self.pgid.store(p, std::sync::atomic::Ordering::SeqCst);
                    true
                }
                _ => false,
            }
        }

        /// Kills everything still in the group (once).
        pub fn terminate(&self) {
            let p = self.pgid.swap(0, std::sync::atomic::Ordering::SeqCst);
            if p > 1 {
                // SAFETY: plain syscall; ESRCH (group already gone) is fine.
                unsafe {
                    libc::killpg(p, libc::SIGKILL);
                }
            }
        }
    }

    #[cfg(unix)]
    impl Drop for Job {
        fn drop(&mut self) {
            self.terminate();
        }
    }

    #[cfg(not(any(windows, unix)))]
    impl Job {
        pub fn new() -> Option<Job> {
            None
        }
        pub fn adopt(&self, _child: &std::process::Child) -> bool {
            true
        }
        pub fn terminate(&self) {}
    }
}

/// Once ssh exits, ends whatever it left running (see [`job`]).
fn watch_child(child: Arc<Mutex<Child>>, job: Arc<Option<job::Job>>) {
    let _ = std::thread::Builder::new()
        .name("ssh-watch".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(200));
            let exited = !matches!(lock(&child).try_wait(), Ok(None));
            if exited {
                if let Some(j) = job.as_ref() {
                    j.terminate();
                }
                return;
            }
        });
}

/// Collects ssh's stderr in the background, keeping the tail.
#[derive(Clone, Default)]
struct StderrTail(Arc<Mutex<Vec<u8>>>);

impl StderrTail {
    fn spawn(mut r: impl Read + Send + 'static) -> (Self, std::thread::JoinHandle<()>) {
        let tail = StderrTail::default();
        let t = tail.clone();
        let h = std::thread::Builder::new()
            .name("ssh-stderr".into())
            .spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    match r.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut s = lock(&t.0);
                            s.extend_from_slice(&buf[..n]);
                            if s.len() > STDERR_KEEP {
                                let cut = s.len() - STDERR_KEEP;
                                s.drain(..cut);
                                // The cut may split a character; drop the partial line.
                                if let Some(p) = s.iter().position(|b| *b == b'\n') {
                                    s.drain(..=p);
                                }
                            }
                        }
                    }
                }
            })
            .expect("spawn stderr thread");
        (tail, h)
    }

    fn text(&self) -> String {
        decode_ssh_output(&lock(&self.0))
    }
}

/// ssh escapes non-ASCII bytes in its messages as `\ooo` (octal), and on
/// Windows those bytes (e.g. localized socket errors) are in the ANSI code
/// page. Undo both so the user sees readable text.
pub fn decode_ssh_output(raw: &[u8]) -> String {
    let mut bytes = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'\\'
            && i + 3 < raw.len()
            && raw[i + 1..i + 4].iter().all(|b| (b'0'..=b'7').contains(b))
            && raw[i + 1] <= b'3'
        {
            let v = (raw[i + 1] - b'0') * 64 + (raw[i + 2] - b'0') * 8 + (raw[i + 3] - b'0');
            if v >= 0x80 {
                bytes.push(v);
                i += 4;
                continue;
            }
        }
        bytes.push(raw[i]);
        i += 1;
    }
    // Line by line: ssh's own (ANSI) messages and the server's UTF-8 output
    // can be mixed, and one odd line must not garble the rest.
    let mut out = String::with_capacity(bytes.len());
    for (i, line) in bytes.split(|b| *b == b'\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        match std::str::from_utf8(line) {
            Ok(s) => out.push_str(s),
            Err(_) => out.push_str(
                &decode_ansi(line).unwrap_or_else(|| String::from_utf8_lossy(line).into_owned()),
            ),
        }
    }
    out
}

#[cfg(windows)]
fn decode_ansi(bytes: &[u8]) -> Option<String> {
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_ACP};
    if bytes.is_empty() || bytes.len() > i32::MAX as usize {
        return None;
    }
    // SAFETY: lengths passed match the buffers.
    unsafe {
        let n = MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            bytes.len() as i32,
            std::ptr::null_mut(),
            0,
        );
        if n <= 0 {
            return None;
        }
        let mut wide = vec![0u16; n as usize];
        let n = MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            bytes.len() as i32,
            wide.as_mut_ptr(),
            n,
        );
        if n <= 0 {
            return None;
        }
        wide.truncate(n as usize);
        Some(String::from_utf16_lossy(&wide))
    }
}

#[cfg(not(windows))]
fn decode_ansi(_bytes: &[u8]) -> Option<String> {
    None
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// How long [`reap`] waits for a killed child to be gone before giving up on it.
const KILL_WAIT: Duration = Duration::from_secs(2);

/// Waits up to `timeout` for the child, then kills it. Returns the exit code if known.
fn reap(child: &Mutex<Child>, timeout: Duration) -> Option<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        {
            let mut c = lock(child);
            match c.try_wait() {
                Ok(Some(st)) => return st.code(),
                Ok(None) if Instant::now() >= deadline => {
                    let _ = c.kill();
                    break;
                }
                Ok(None) => {}
                Err(_) => {
                    let _ = c.kill();
                    return None;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    // Killed: poll for the exit without holding the lock (a blocking `wait` under it would
    // freeze every `kill`/`cancel` that needs the same lock) and give up after a bound.
    let end = Instant::now() + KILL_WAIT;
    while Instant::now() < end {
        if let Ok(Some(st)) = lock(child).try_wait() {
            return st.code();
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    None
}

// ───────────────────────── session ─────────────────────────

type Reply = Box<dyn FnOnce(RpcResult) + Send>;

struct Pending {
    reply: Reply,
    client_id: Option<String>,
}

/// What we know about the server side, for diagnostics.
#[derive(Debug, Clone, Default)]
pub struct SessionMeta {
    pub hello: Option<ServerMsg>,
    pub repo: Option<ratatosk_protocol::RepoInfo>,
}

pub struct Session {
    pub id: String,
    pub target: String,
    /// Served by this app's own exe on this computer (no ssh).
    pub local: bool,
    /// ssh's stdin, or the agentless engine's input (see [`crate::agentless`]).
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    pending: Mutex<HashMap<u64, Pending>>,
    next_id: AtomicU64,
    child: Arc<Mutex<Child>>,
    /// Keeps the job (and with it ssh's helpers) alive as long as the session.
    _job: Arc<Option<job::Job>>,
    closed: AtomicBool,
    user_closed: AtomicBool,
    stderr: StderrTail,
    meta: Mutex<SessionMeta>,
    /// Why the session ended (the `closed` event's detail), once it has.
    close_detail: Mutex<Option<String>>,
    /// A local session keeps its askpass token until it ends (see `connect_local`).
    prompts: Mutex<Option<AbandonPrompts>>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("id", &self.id)
            .field("target", &self.target)
            .finish()
    }
}

/// Result of a successful connect.
pub struct Connected {
    pub session: Arc<Session>,
    pub hello: ServerMsg,
    pub latency_ms: Option<u32>,
}

/// Connects, bootstraps and waits for `Hello`. Blocking; run it off the UI thread.
/// Errors are UI messages: a short headline, then optional details after a blank line.
pub fn connect(opts: ConnectOptions, sink: Arc<dyn SessionSink>) -> Result<Connected, String> {
    connect_with_id(uuid::Uuid::new_v4().to_string(), opts, sink)
}

/// Closes the askpass prompts of a connection attempt when dropped.
struct AbandonPrompts(Option<Arc<askpass::Askpass>>, String);

impl Drop for AbandonPrompts {
    fn drop(&mut self) {
        if let Some(a) = &self.0 {
            a.abandon_session(&self.1);
        }
    }
}

/// Points the ssh that `cmd` runs (or that git runs under it) at the app's askpass relay.
/// The token is registered for `session_id` and stays valid until
/// [`askpass::Askpass::abandon_session`] for it.
fn set_askpass_env(cmd: &mut Command, opts: &ConnectOptions, session_id: &str) {
    for v in [
        askpass::ENV_PORT,
        askpass::ENV_TOKEN,
        askpass::ENV_TARGET,
        askpass::ENV_SESSION,
    ] {
        cmd.env_remove(v);
    }
    if let Some(ap) = &opts.askpass {
        let token = opts
            .askpass_server
            .as_ref()
            .map(|a| a.register_attempt(session_id))
            .unwrap_or_else(|| ap.token.clone());
        let path = cmd
            .get_envs()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .and_then(|(_, v)| v.map(|v| v.to_os_string()))
            .or_else(|| std::env::var_os("PATH"));
        for (k, v) in askpass::ssh_env(ap, &token, opts.target.trim(), session_id, path) {
            cmd.env(k, v);
        }
    }
}

fn msg_cancelled() -> String {
    tr!("연결을 취소했습니다.", "Connection cancelled.").into()
}

fn msg_boot_stalled() -> String {
    tr!(
        "서버 준비가 끝나지 않습니다. 셸 시작 파일(.bashrc 등)이 멈추지 않는지 확인하세요.",
        "The server didn't get ready. Check that your shell startup files (.bashrc etc.) don't hang."
    )
    .into()
}

/// Repositories on this computer: no ssh, no bootstrap. The server is this app's
/// own exe run as `serve`; from `Hello` on it is the same session as a remote one.
fn connect_local(
    session_id: String,
    opts: ConnectOptions,
    sink: Arc<dyn SessionSink>,
) -> Result<Connected, String> {
    let attempt = opts.attempt.clone().unwrap_or_default();
    let _attempt_done = AttemptDone(attempt.clone());
    if attempt.is_cancelled() {
        return Err(msg_cancelled());
    }
    if crate::local::git_version().is_none() {
        return Err(crate::local::msg_git_missing());
    }
    sink.connection(ConnectionEvent {
        session_id: session_id.clone(),
        state: ConnState::Connecting,
        detail: Some(opts.target.trim().to_string()),
        latency_ms: None,
    });
    let mut cmd = crate::local::server_command(opts.local_exe.as_deref())
        .map_err(|e| msg_local_start_failed(&e))?;
    for (k, v) in &opts.local_env {
        cmd.env(k, v);
    }
    // The ssh that git starts (fetch, pull, push, clone) asks through the app. The token
    // lives as long as the session, so it can ask at any time, and ends with the session.
    let prompts = AbandonPrompts(opts.askpass_server.clone(), session_id.clone());
    set_askpass_env(&mut cmd, &opts, &session_id);
    configure_child(&mut cmd);
    let job = Arc::new(job::Job::new());
    if job.is_none() {
        log::warn!("session {session_id}: could not create a job object");
    }
    let mut child = spawn_child(cmd).map_err(|e| msg_local_start_failed(&e))?;
    if let Some(j) = job.as_ref() {
        if !j.adopt(&child) {
            log::warn!("session {session_id}: could not put the local server into its job object");
        }
    }
    let stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (stderr_tail, stderr_thread) = StderrTail::spawn(stderr);
    let child = Arc::new(Mutex::new(child));
    watch_child(child.clone(), job.clone());
    *lock(&attempt.child) = Some(child.clone());
    if attempt.is_cancelled() {
        attempt.kill_child();
    }
    start_session(
        session_id,
        opts.target.trim().to_string(),
        true,
        &attempt,
        SpawnedServer {
            child,
            job,
            stderr: stderr_tail,
            stderr_thread,
            prompts: Some(prompts),
        },
        Some(Box::new(stdin)),
        Box::new(BufReader::new(stdout)),
        sink,
    )
}

fn msg_local_start_failed(e: &std::io::Error) -> String {
    with_details(
        tr!(
            "이 컴퓨터의 서버 프로그램을 시작하지 못했습니다. 앱을 다시 시작하세요.",
            "Couldn't start the server program on this computer. Restart the app."
        ),
        &e.to_string(),
    )
}

pub fn connect_with_id(
    session_id: String,
    opts: ConnectOptions,
    sink: Arc<dyn SessionSink>,
) -> Result<Connected, String> {
    if crate::local::is_local_target(&opts.target) {
        return connect_local(session_id, opts, sink);
    }
    let target = hosts::resolve_target(&opts.target, &hosts::alias_names())?;
    // However this attempt ends, prompts it left open can no longer be answered.
    let _prompts = AbandonPrompts(opts.askpass_server.clone(), session_id.clone());
    let attempt = opts.attempt.clone().unwrap_or_default();
    let _attempt_done = AttemptDone(attempt.clone());
    let ssh = opts
        .ssh_path
        .clone()
        .or_else(find_ssh)
        .ok_or_else(msg_ssh_missing)?;
    if attempt.is_cancelled() {
        return Err(msg_cancelled());
    }

    sink.connection(ConnectionEvent {
        session_id: session_id.clone(),
        state: ConnState::Connecting,
        detail: Some(opts.target.trim().to_string()),
        latency_ms: None,
    });

    let mut cmd = Command::new(&ssh);
    cmd.args(SSH_OPTIONS);
    if let Some(port) = target.port {
        cmd.arg("-p").arg(port.to_string());
    }
    cmd.args(&opts.extra_ssh_args);
    cmd.arg("--")
        .arg(&target.destination)
        .arg(remote_command(&opts));
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    set_askpass_env(&mut cmd, &opts, &session_id);
    configure_child(&mut cmd);

    // Created before the spawn so ssh joins it as early as std allows.
    let job = Arc::new(job::Job::new());
    if job.is_none() {
        log::warn!("session {session_id}: could not create a job object");
    }
    let mut child = spawn_child(cmd).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            msg_ssh_missing()
        } else {
            with_details(
                tr!(
                    "ssh를 실행하지 못했습니다. 앱을 다시 시작하세요.",
                    "Couldn't start ssh. Restart the app."
                ),
                &e.to_string(),
            )
        }
    })?;
    if let Some(j) = job.as_ref() {
        if !j.adopt(&child) {
            log::warn!("session {session_id}: could not put ssh into its job object");
        }
    }

    let stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (stderr_tail, stderr_thread) = StderrTail::spawn(stderr);
    let child = Arc::new(Mutex::new(child));
    watch_child(child.clone(), job.clone());
    *lock(&attempt.child) = Some(child.clone());
    if attempt.is_cancelled() {
        // Cancelled while spawning.
        attempt.kill_child();
    }
    attempt.touch();
    start_boot_watchdog(
        attempt.clone(),
        opts.askpass_server.clone(),
        session_id.clone(),
    );

    let user_cancelled = |opts: &ConnectOptions| {
        opts.askpass_server
            .as_ref()
            .map(|a| a.take_cancelled(&session_id))
            .unwrap_or(false)
    };
    // On any failure before Hello: stop ssh, wait for its stderr, explain.
    let fail = |child: &Mutex<Child>| -> Failure {
        let code = reap(child, Duration::from_millis(1500));
        let _ = stderr_thread_join(&stderr_thread);
        let fixed = |summary: String| Failure {
            summary,
            detail: String::new(),
            generic: false,
            detail_is_code: false,
        };
        if attempt.is_cancelled() || user_cancelled(&opts) {
            return fixed(msg_cancelled());
        }
        let f = diagnose(code, &stderr_tail.text());
        if attempt.timed_out.load(Ordering::SeqCst) {
            // We killed ssh; its exit code says nothing.
            let detail = if f.detail_is_code {
                String::new()
            } else {
                f.detail
            };
            return Failure {
                summary: msg_boot_stalled(),
                detail,
                generic: false,
                detail_is_code: false,
            };
        }
        f
    };

    let mut reader = BufReader::new(stdout);
    let mut stdin = Some(stdin);
    let mut agentless: Option<crate::agentless::LoopInfo> = None;

    // ── bootstrap: lines until RATATOSK_READY ──
    loop {
        let mut line = Vec::new();
        match (&mut reader)
            .take(MAX_BOOT_LINE)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => {
                drop(stdin.take());
                return Err(fail(&child).message());
            }
            Ok(_) => attempt.touch(),
        }
        // agentless mode switch: the sh loop is ready, or auto mode fell back
        match crate::agentless::parse_boot_line(&String::from_utf8_lossy(&line)) {
            Some(crate::agentless::BootLine::Ready(info)) => {
                agentless = Some(info);
                break;
            }
            Some(crate::agentless::BootLine::FellBack { reason }) => {
                log::info!("session {session_id}: no agent ({reason}), agentless mode");
                let w = stdin.as_mut().expect("stdin present until READY");
                let payload = crate::agentless::loop_payload();
                if w.write_all(&payload).and_then(|_| w.flush()).is_err() {
                    drop(stdin.take());
                    return Err(fail(&child).message());
                }
                continue;
            }
            Some(crate::agentless::BootLine::Failed { what }) => {
                drop(stdin.take());
                let _ = lock(&child).kill();
                let _ = reap(&child, Duration::from_millis(1500));
                return Err(msg_agentless_failed(&what));
            }
            None => {}
        }
        match parse_boot_line(&String::from_utf8_lossy(&line)) {
            BootLine::Ready => break,
            BootLine::Other => continue,
            BootLine::Need { os, arch } => {
                let path = match find_server_binary(&opts.server_dirs, &os, &arch) {
                    Ok(p) => p,
                    Err(_) if no_upload_fallback(&opts, stdin.as_mut()) => continue,
                    Err(msg) => {
                        drop(stdin.take());
                        let _ = lock(&child).kill();
                        let _ = reap(&child, Duration::from_millis(1500));
                        return Err(msg);
                    }
                };
                let bytes = match std::fs::read(&path) {
                    Ok(b) => b,
                    Err(_) if no_upload_fallback(&opts, stdin.as_mut()) => continue,
                    Err(e) => {
                        drop(stdin.take());
                        let _ = lock(&child).kill();
                        let _ = reap(&child, Duration::from_millis(1500));
                        return Err(with_details(
                            tr!(
                                "앱에 든 서버 프로그램을 읽지 못했습니다. 앱을 다시 설치하세요.",
                                "Couldn't read the server program bundled with the app. Reinstall the app."
                            ),
                            &format!("{}: {e}", path.display()),
                        ));
                    }
                };
                sink.connection(ConnectionEvent {
                    session_id: session_id.clone(),
                    state: ConnState::Uploading,
                    detail: Some(format!(
                        "{os} {arch} · {:.1} MB",
                        bytes.len() as f64 / 1_048_576.0
                    )),
                    latency_ms: None,
                });
                attempt.uploading.store(true, Ordering::SeqCst);
                let w = stdin.as_mut().expect("stdin present until READY");
                let sent = w
                    .write_all(upload_header(&bytes).as_bytes())
                    .and_then(|_| w.write_all(&bytes))
                    .and_then(|_| w.flush());
                attempt.uploading.store(false, Ordering::SeqCst);
                attempt.touch();
                if sent.is_err() {
                    drop(stdin.take());
                    return Err(fail(&child)
                        .retitle(tr!(
                            "업로드가 중간에 끊겼습니다. 다시 연결하세요.",
                            "The upload was interrupted. Connect again."
                        ))
                        .message());
                }
            }
        }
    }
    // Ready: the watchdog's job is done; Hello has its own timeout.
    attempt.done.store(true, Ordering::SeqCst);

    // ── framed phase ──
    let (writer, reader) = frame_transport(stdin.take(), reader, agentless, &session_id);
    start_session(
        session_id,
        opts.target.trim().to_string(),
        false,
        &attempt,
        SpawnedServer {
            child,
            job,
            stderr: stderr_tail,
            stderr_thread,
            prompts: None,
        },
        writer,
        reader,
        sink,
    )
}

/// What the framed phase needs from whichever process carries the protocol
/// (ssh, or this app's own exe for repositories on this computer).
struct SpawnedServer {
    /// Closes the session's askpass prompts when it ends (local sessions only).
    prompts: Option<AbandonPrompts>,
    child: Arc<Mutex<Child>>,
    job: Arc<Option<job::Job>>,
    stderr: StderrTail,
    stderr_thread: std::thread::JoinHandle<()>,
}

/// From the first byte of the framed phase: starts the reader, waits for
/// `Hello`, checks the protocol version, pings once and starts the pinger.
#[allow(clippy::too_many_arguments)]
fn start_session(
    session_id: String,
    target: String,
    local: bool,
    attempt: &Attempt,
    server: SpawnedServer,
    writer: Option<Box<dyn Write + Send>>,
    reader: Box<dyn Read + Send>,
    sink: Arc<dyn SessionSink>,
) -> Result<Connected, String> {
    let SpawnedServer {
        child,
        job,
        stderr: stderr_tail,
        stderr_thread,
        prompts,
    } = server;
    let session = Arc::new(Session {
        id: session_id.clone(),
        target,
        local,
        writer: Mutex::new(writer),
        pending: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
        child,
        _job: job,
        closed: AtomicBool::new(false),
        user_closed: AtomicBool::new(false),
        stderr: stderr_tail.clone(),
        meta: Mutex::new(SessionMeta::default()),
        close_detail: Mutex::new(None),
        prompts: Mutex::new(prompts),
    });

    let (hello_tx, hello_rx) = mpsc::channel::<Result<ServerMsg, String>>();
    {
        let session = session.clone();
        let sink = sink.clone();
        std::thread::Builder::new()
            .name(format!(
                "{}-reader-{}",
                if local { "local" } else { "ssh" },
                &session_id[..8.min(session_id.len())]
            ))
            .spawn(move || reader_loop(session, sink, reader, hello_tx, stderr_thread))
            .map_err(|e| with_details(&msg_connect_failed(), &e.to_string()))?;
    }

    let hello = match hello_rx.recv_timeout(HELLO_TIMEOUT) {
        Ok(Ok(h)) => h,
        Ok(Err(msg)) => {
            session.user_closed.store(true, Ordering::SeqCst);
            session.kill();
            return Err(if attempt.is_cancelled() {
                msg_cancelled()
            } else {
                msg
            });
        }
        Err(_) => {
            session.user_closed.store(true, Ordering::SeqCst);
            session.kill();
            return Err(tr!(
                "서버 프로그램이 응답하지 않습니다. 다시 연결하세요.",
                "The server program isn't responding. Connect again."
            )
            .into());
        }
    };
    if let ServerMsg::Hello {
        protocol,
        server_version,
        ..
    } = &hello
    {
        if *protocol != PROTOCOL_VERSION {
            session.user_closed.store(true, Ordering::SeqCst);
            session.kill();
            return Err(with_details(
                tr!(
                    "서버와 앱의 버전이 맞지 않습니다. 앱을 업데이트하세요.",
                    "The server and app versions don't match. Update the app."
                ),
                &format!(
                    "server {server_version} (protocol {protocol}), app {} (protocol {PROTOCOL_VERSION})",
                    env!("CARGO_PKG_VERSION")
                ),
            ));
        }
    }

    lock(&session.meta).hello = Some(hello.clone());
    let latency_ms = session.ping(PING_TIMEOUT).ok();
    sink.connection(ConnectionEvent {
        session_id: session_id.clone(),
        state: ConnState::Ready,
        detail: None,
        latency_ms,
    });
    start_pinger(&session, sink);
    Ok(Connected {
        session,
        hello,
        latency_ms,
    })
}

fn stderr_thread_join(h: &std::thread::JoinHandle<()>) -> bool {
    // ssh has exited (or was killed), so stderr hits EOF promptly; wait briefly.
    let deadline = Instant::now() + Duration::from_millis(500);
    while !h.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    h.is_finished()
}

fn reader_loop(
    session: Arc<Session>,
    sink: Arc<dyn SessionSink>,
    mut reader: Box<dyn Read + Send>,
    hello_tx: mpsc::Sender<Result<ServerMsg, String>>,
    stderr_thread: std::thread::JoinHandle<()>,
) {
    let mut hello_tx = Some(hello_tx);
    let reason: Option<String> = loop {
        let buf = match read_frame_raw(&mut reader) {
            Ok(Some(b)) => b,
            Ok(None) => break None,
            Err(e) => break Some(format!("{e}")),
        };
        // Typed decode straight from the bytes; the generic parse is only
        // for telling a broken frame's caller (pages run to megabytes, and
        // parsing them twice showed up in the IPC time).
        let msg: ServerMsg = match serde_json::from_slice(&buf) {
            Ok(m) => m,
            Err(e) => {
                let Ok(value) = serde_json::from_slice::<serde_json::Value>(&buf) else {
                    // Body consumed, framing intact; skip it.
                    log::warn!("session {}: unreadable frame: {e}", session.id);
                    continue;
                };
                // A response we can't decode must still release its caller.
                if value.get("type").and_then(|t| t.as_str()) == Some("response") {
                    if let Some(id) = value.get("id").and_then(|i| i.as_u64()) {
                        session.complete(
                            id,
                            RpcResult::Err {
                                error: RpcError {
                                    code: ErrorCode::Internal,
                                    message: with_details(
                                        tr!(
                                            "서버 응답을 읽지 못했습니다.",
                                            "Couldn't read the server's response."
                                        ),
                                        &e.to_string(),
                                    ),
                                },
                            },
                        );
                    }
                }
                continue;
            }
        };
        match msg {
            hello @ ServerMsg::Hello { .. } => {
                if let Some(tx) = hello_tx.take() {
                    let _ = tx.send(Ok(hello));
                }
            }
            _ if hello_tx.is_some() => {
                // Protocol violation: something before Hello.
                break Some("protocol error: message before hello".into());
            }
            ServerMsg::Response { id, result } => session.complete(id, result),
            ServerMsg::Event { event } => sink.repo_event(&session.id, event),
            ServerMsg::Progress { id, line } => {
                let client = session.client_id_of(id);
                sink.progress(&session.id, id, client.as_deref(), line)
            }
        }
    };

    // ── the connection is over ──
    drop(lock(&session.writer).take());
    let code = reap(&session.child, Duration::from_millis(1500));
    stderr_thread_join(&stderr_thread);
    let user = session.user_closed.load(Ordering::SeqCst);
    let detail = if user {
        None
    } else {
        let mut d = if session.local {
            describe_local_drop(code, &session.stderr.text(), hello_tx.is_some())
        } else {
            describe_drop(code, &session.stderr.text(), hello_tx.is_some())
        };
        if let Some(r) = &reason {
            d.push_str(if d.contains("\n\n") { "\n" } else { "\n\n" });
            d.push_str(r);
        }
        Some(d)
    };
    if let Some(tx) = hello_tx.take() {
        let _ = tx.send(Err(detail.clone().unwrap_or_else(|| {
            tr!("연결을 취소했습니다.", "Connection cancelled.").into()
        })));
        session.mark_closed();
        return; // connect() reports the failure; there is no session to close yet
    }
    *lock(&session.close_detail) = detail.clone();
    session.mark_closed();
    sink.connection(ConnectionEvent {
        session_id: session.id.clone(),
        state: ConnState::Closed,
        detail,
        latency_ms: None,
    });
    sink.closed(&session.id);
}

fn start_pinger(session: &Arc<Session>, sink: Arc<dyn SessionSink>) {
    let weak = Arc::downgrade(session);
    let _ = std::thread::Builder::new()
        .name("ssh-ping".into())
        .spawn(move || loop {
            let start = Instant::now();
            while start.elapsed() < PING_INTERVAL {
                std::thread::sleep(Duration::from_millis(250));
                match weak.upgrade() {
                    Some(s) if !s.is_closed() => {}
                    _ => return,
                }
            }
            let Some(s) = weak.upgrade() else { return };
            if let Ok(ms) = s.ping(PING_TIMEOUT) {
                if !s.is_closed() {
                    sink.connection(ConnectionEvent {
                        session_id: s.id.clone(),
                        state: ConnState::Ready,
                        detail: None,
                        latency_ms: Some(ms),
                    });
                }
            }
        });
}

impl Session {
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// The message the UI should see for a session that has ended.
    pub fn close_message(&self) -> String {
        lock(&self.close_detail).clone().unwrap_or_else(|| {
            tr!(
                "연결이 끊겼습니다. 다시 연결하세요.",
                "The connection was lost. Connect again."
            )
            .into()
        })
    }

    pub fn meta(&self) -> SessionMeta {
        lock(&self.meta).clone()
    }

    /// Remembers the open repo (from an `OpenRepo` answer) for diagnostics.
    pub fn note_response(&self, resp: &Response) {
        if let Response::Repo { info } = resp {
            lock(&self.meta).repo = Some(info.clone());
        }
    }

    /// One line for diagnostics: target, server version/arch, repo watch mode.
    pub fn summary(&self) -> String {
        let meta = self.meta();
        let server = match &meta.hello {
            Some(ServerMsg::Hello {
                server_version,
                protocol,
                arch,
                ..
            }) => {
                format!("server {server_version} (protocol {protocol}, {arch})")
            }
            _ => "server ?".into(),
        };
        let repo = match &meta.repo {
            Some(r) => format!(", repo watch {} ({} commits)", r.watch_mode, r.commit_count),
            None => String::new(),
        };
        let target = if self.local {
            "this computer"
        } else {
            self.target.as_str()
        };
        format!("{target}: {server}{repo}")
    }

    /// Sends a request; `reply` runs exactly once (with an error if the connection drops).
    /// Returns the request id. `client_id` is the UI's own handle for it.
    fn send(&self, req: Request, client_id: Option<String>, reply: Reply) -> Result<u64, RpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        {
            let mut pending = lock(&self.pending);
            if self.is_closed() {
                return Err(closed_error());
            }
            pending.insert(id, Pending { reply, client_id });
        }
        if let Err(e) = self.write_msg(&ClientMsg::Request { id, req }) {
            // The reply closure may already have been consumed by mark_closed.
            lock(&self.pending).remove(&id);
            return Err(e);
        }
        Ok(id)
    }

    /// Writes one frame to ssh's stdin in a single write. Two small writes
    /// (length, then body) become two TCP segments, and Nagle plus the
    /// server's delayed ACK then adds ~40 ms to every request.
    fn write_msg(&self, msg: &ClientMsg) -> Result<(), RpcError> {
        let mut buf = Vec::with_capacity(256);
        write_frame(&mut buf, msg).map_err(|e| RpcError {
            code: ErrorCode::BadRequest,
            message: with_details(
                tr!(
                    "요청을 보내지 못했습니다. 요청이 너무 큽니다.",
                    "Couldn't send the request. It's too large."
                ),
                &e.to_string(),
            ),
        })?;
        let mut w = lock(&self.writer);
        match w.as_mut() {
            Some(w) => w
                .write_all(&buf)
                .and_then(|_| w.flush())
                .map_err(|_| closed_error()),
            None => Err(closed_error()),
        }
    }

    fn complete(&self, id: u64, result: RpcResult) {
        let p = lock(&self.pending).remove(&id);
        if let Some(p) = p {
            (p.reply)(result);
        }
    }

    /// The UI's id for a pending request, if it gave one.
    fn client_id_of(&self, id: u64) -> Option<String> {
        lock(&self.pending)
            .get(&id)
            .and_then(|p| p.client_id.clone())
    }

    /// The wire id of a pending request the UI tagged with `client_id`.
    fn wire_id_of(&self, client_id: &str) -> Option<u64> {
        lock(&self.pending)
            .iter()
            .find(|(_, p)| p.client_id.as_deref() == Some(client_id))
            .map(|(id, _)| *id)
    }

    fn mark_closed(&self) {
        // Dropping the guard closes this session's open prompts and its askpass token.
        drop(lock(&self.prompts).take());
        let drained: Vec<Pending> = {
            let mut pending = lock(&self.pending);
            self.closed.store(true, Ordering::SeqCst);
            pending.drain().map(|(_, p)| p).collect()
        };
        for p in drained {
            (p.reply)(RpcResult::Err {
                error: closed_error(),
            });
        }
    }

    /// Request/response; resolves when the server answers or the connection drops.
    pub async fn rpc(self: &Arc<Self>, req: Request) -> Result<Response, RpcError> {
        self.rpc_tagged(req, None).await
    }

    /// [`rpc`](Self::rpc) with the UI's own id, usable with
    /// [`cancel_client`](Self::cancel_client) and echoed in progress events.
    pub async fn rpc_tagged(
        self: &Arc<Self>,
        req: Request,
        client_id: Option<String>,
    ) -> Result<Response, RpcError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let reply: Reply = Box::new(move |r| {
            let _ = tx.send(r);
        });
        // The pipe write can block on a stalled network; keep it off the async workers.
        let me = self.clone();
        tokio::task::spawn_blocking(move || me.send(req, client_id, reply))
            .await
            .map_err(|_| closed_error())??;
        match rx.await {
            Ok(RpcResult::Ok { value }) => {
                self.note_response(&value);
                Ok(value)
            }
            Ok(RpcResult::Err { error }) => Err(error),
            Err(_) => Err(closed_error()),
        }
    }

    /// Blocking variant with a timeout (the request stays pending server-side on timeout).
    pub fn rpc_blocking(&self, req: Request, timeout: Duration) -> Result<Response, RpcError> {
        let (tx, rx) = mpsc::channel();
        let id = self.send(
            req,
            None,
            Box::new(move |r| {
                let _ = tx.send(r);
            }),
        )?;
        match rx.recv_timeout(timeout) {
            Ok(RpcResult::Ok { value }) => Ok(value),
            Ok(RpcResult::Err { error }) => Err(error),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock(&self.pending).remove(&id);
                Err(RpcError {
                    code: ErrorCode::Internal,
                    message: tr!(
                        "서버가 응답하지 않습니다. 잠시 뒤 다시 시도하세요.",
                        "The server isn't responding. Try again in a moment."
                    )
                    .into(),
                })
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(closed_error()),
        }
    }

    /// Round trip in milliseconds.
    pub fn ping(&self, timeout: Duration) -> Result<u32, RpcError> {
        let start = Instant::now();
        match self.rpc_blocking(Request::Ping, timeout)? {
            Response::Pong => Ok(start
                .elapsed()
                .as_micros()
                .div_ceil(1000)
                .min(u32::MAX as u128) as u32),
            other => Err(RpcError {
                code: ErrorCode::Internal,
                message: format!("unexpected reply to ping: {other:?}"),
            }),
        }
    }

    /// Best-effort cancel of a streaming request.
    pub fn cancel(&self, request_id: u64) -> Result<(), RpcError> {
        self.write_msg(&ClientMsg::Cancel { id: request_id })
    }

    /// Cancel by the UI's id; a no-op when that request already finished.
    pub fn cancel_client(&self, client_id: &str) -> Result<(), RpcError> {
        match self.wire_id_of(client_id) {
            Some(id) => self.cancel(id),
            None => Ok(()),
        }
    }

    /// Graceful disconnect: closes stdin (the server exits on EOF), then kills
    /// ssh if it is still around after a few seconds. Returns immediately.
    pub fn disconnect(self: &Arc<Self>) {
        self.user_closed.store(true, Ordering::SeqCst);
        self.close_stdin();
        let me = self.clone();
        let _ = std::thread::Builder::new()
            .name("ssh-disconnect".into())
            .spawn(move || {
                let _ = reap(&me.child, GRACEFUL_EXIT);
            });
    }

    /// Same as [`disconnect`](Self::disconnect) but waits (at most `timeout`) for ssh to exit.
    pub fn disconnect_blocking(&self, timeout: Duration) {
        self.user_closed.store(true, Ordering::SeqCst);
        self.close_stdin();
        let _ = reap(&self.child, timeout);
    }

    /// Closes ssh's stdin (EOF ends `ratatosk serve`) unless a write is stuck
    /// holding the writer; then the caller's kill-after-grace takes over.
    fn close_stdin(&self) {
        if let Ok(mut w) = self.writer.try_lock() {
            drop(w.take());
        }
    }

    /// Kills ssh right away. The kill comes first so a write stuck on a full
    /// pipe fails and releases the writer.
    pub fn kill(&self) {
        self.user_closed.store(true, Ordering::SeqCst);
        let _ = lock(&self.child).kill();
        drop(lock(&self.writer).take());
    }
}

/// Resource candidates for `<arch>/ratatosk`: `<resource_dir>/server`, then (for
/// `cargo run`/dev builds) the source tree's `resources/server`.
pub fn default_server_dirs(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(r) = resource_dir {
        v.push(r.join("server"));
        v.push(r.join("resources").join("server"));
    }
    if cfg!(debug_assertions) {
        v.push(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("server"),
        );
    }
    v
}

// ───────────────────────── agentless mode switch ─────────────────────────
//
// Everything mode-specific lives in `crate::agentless`; the session only
// picks the remote command and, when the sh loop answered instead of
// `ratatosk serve`, reads and writes frames through the agentless engine.

/// The remote command for the connect mode.
fn remote_command(opts: &ConnectOptions) -> String {
    use crate::agentless::{auto_bootstrap_command, loop_command, ConnectMode};
    let agent = || bootstrap_command(&opts.version, &bundled_checksums(&opts.server_dirs));
    match opts.mode {
        ConnectMode::Agent => agent(),
        ConnectMode::Agentless => loop_command(),
        ConnectMode::Auto => {
            let agent = agent();
            auto_bootstrap_command(&agent).unwrap_or(agent)
        }
    }
}

/// In auto mode, tells the bootstrap to fall back instead of uploading
/// (no bundled program for this server). False in the other modes.
fn no_upload_fallback(opts: &ConnectOptions, stdin: Option<&mut ChildStdin>) -> bool {
    if opts.mode != crate::agentless::ConnectMode::Auto {
        return false;
    }
    stdin.is_some_and(|w| {
        w.write_all(crate::agentless::NO_UPLOAD.as_bytes())
            .and_then(|_| w.flush())
            .is_ok()
    })
}

/// Where frames go and come from: ssh itself, or the agentless engine.
fn frame_transport(
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    agentless: Option<crate::agentless::LoopInfo>,
    session_id: &str,
) -> (Option<Box<dyn Write + Send>>, Box<dyn Read + Send>) {
    match (agentless, stdin) {
        (Some(info), Some(stdin)) => {
            let (w, r) =
                crate::agentless::start(Box::new(stdin), Box::new(stdout), info, session_id);
            (Some(w), r)
        }
        (_, stdin) => (
            stdin.map(|s| Box::new(s) as Box<dyn Write + Send>),
            Box::new(stdout),
        ),
    }
}

fn msg_agentless_failed(what: &str) -> String {
    let detail = match what {
        "git" => "git not found on the server",
        "tmp" => "no writable temporary directory on the server",
        other => other,
    };
    with_details(
        tr!(
            "서버에서 git을 실행할 수 없습니다. 서버에 git이 설치되어 있는지 확인하세요.",
            "Couldn't run git on the server. Check that git is installed there."
        ),
        detail,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_drops_never_talk_about_ssh() {
        let before = describe_local_drop(Some(101), "thread panicked", true);
        let after = describe_local_drop(None, "", false);
        assert!(before.contains("thread panicked"));
        assert!(before.contains("101"));
        assert_ne!(before.split("\n\n").next(), after.split("\n\n").next());
        for m in [&before, &after] {
            assert!(!m.to_lowercase().contains("ssh"), "{m}");
        }
    }

    /// A child that will not exit on its own.
    fn long_child() -> Child {
        #[cfg(windows)]
        let mut cmd = Command::new("ping");
        #[cfg(windows)]
        cmd.args(["-n", "60", "127.0.0.1"]);
        #[cfg(not(windows))]
        let mut cmd = Command::new("sleep");
        #[cfg(not(windows))]
        cmd.arg("60");
        cmd.stdout(std::process::Stdio::null())
            .spawn()
            .expect("spawn a long-running child")
    }

    #[test]
    fn reap_kills_within_a_bound_and_never_holds_the_lock_while_waiting() {
        let child = Arc::new(Mutex::new(long_child()));
        let t0 = Instant::now();
        reap(&child, Duration::from_millis(100));
        assert!(t0.elapsed() < Duration::from_secs(4), "{:?}", t0.elapsed());
        assert!(matches!(lock(&child).try_wait(), Ok(Some(_))));
        // The lock is free afterwards, so `kill`/`cancel` cannot hang on it.
        assert!(child.try_lock().is_ok());
    }

    /// csh and tcsh expand `!` (history) even inside single quotes, so a `!` in
    /// a remote command line fails there with "<word>: Event not found."
    #[test]
    fn remote_command_lines_have_no_bang() {
        let sums = [("x86_64", "a".repeat(64)), ("aarch64", "b".repeat(64))];
        let agent = bootstrap_command("1.2.3", &sums);
        let auto = crate::agentless::auto_bootstrap_command(&agent).expect("auto bootstrap");
        for (name, cmd) in [
            ("agent", agent.as_str()),
            ("auto", auto.as_str()),
            ("agentless", &crate::agentless::loop_command()),
            (
                "terminal",
                &crate::terminal::remote_command("~/a!b/c").unwrap(),
            ),
        ] {
            assert!(!cmd.contains('!'), "{name} command has a '!': {cmd}");
        }
    }

    #[test]
    fn bootstrap_is_one_line_without_single_quotes_inside() {
        let cmd = bootstrap_command("1.2.3", &[]);
        assert!(cmd.starts_with("sh -c '") && cmd.ends_with('\''));
        let inner = &cmd[7..cmd.len() - 1];
        assert!(!inner.contains('\''));
        assert!(!inner.contains('\n'));
        assert!(
            inner.starts_with("echo; V=1.2.3; D=\"$HOME/.ratatosk/bin/$V\"; B=\"$D/ratatosk\"; ")
        );
        assert!(inner.contains("echo \"RATATOSK_NEED $(uname -s) $(uname -m)\""));
        assert!(
            inner.contains("|| exit 90") && inner.contains("exit 91") && inner.contains("exit 92")
        );
        assert!(inner.contains("umask 077"));
        assert_eq!(
            bootstrap_command("1.0; rm -rf ~", &[]),
            bootstrap_command("1.0rm-rf", &[])
        );
        assert!(inner.ends_with("exec \"$B\" serve"));
    }

    #[test]
    fn local_server_gets_askpass_and_view_env() {
        let mut opts = ConnectOptions::new(crate::local::LOCAL_TARGET.to_string());
        opts.askpass = Some(AskpassEnv {
            exe: PathBuf::from("ratatosk-app"),
            port: 4242,
            token: "placeholder".into(),
        });
        opts.local_env = vec![("GIT_CONFIG_COUNT".into(), "1".into())];
        let mut cmd = Command::new("serve");
        for (k, v) in &opts.local_env {
            cmd.env(k, v);
        }
        set_askpass_env(&mut cmd, &opts, "sess-1");
        let envs: HashMap<String, String> = cmd
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert_eq!(envs["SSH_ASKPASS_REQUIRE"], "force");
        assert_eq!(envs["SSH_ASKPASS"], "ratatosk-app");
        assert_eq!(envs[askpass::ENV_PORT], "4242");
        assert_eq!(envs[askpass::ENV_SESSION], "sess-1");
        assert_eq!(envs[askpass::ENV_TARGET], crate::local::LOCAL_TARGET);
        assert_eq!(envs["GIT_CONFIG_COUNT"], "1");
        assert!(!envs.contains_key("GIT_SSH_COMMAND"));
        #[cfg(windows)]
        {
            // found by name, and the PATH set for git stays behind it
            opts.askpass.as_mut().unwrap().exe = PathBuf::from("C:\\홍길동\\ratatosk.exe");
            let mut cmd = Command::new("serve");
            cmd.env("PATH", "C:\\git");
            set_askpass_env(&mut cmd, &opts, "sess-1");
            let path = cmd.get_envs().find(|(k, _)| *k == "PATH").unwrap().1;
            assert_eq!(path.unwrap(), "C:\\홍길동;C:\\git");
        }
    }

    #[test]
    #[cfg(not(windows))]
    fn bootstrap_parses_in_sh() {
        let cmd = bootstrap_command("0.0.0", &[("x86_64", "ab12".into())]);
        let inner = &cmd[7..cmd.len() - 1];
        let st = Command::new("sh")
            .arg("-n")
            .arg("-c")
            .arg(inner)
            .status()
            .unwrap();
        assert!(st.success());
    }

    /// A fresh directory under the system temp dir (removed again on drop).
    struct Scratch(PathBuf);
    impl Scratch {
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn scratch_dir(tag: &str) -> Scratch {
        let p = std::env::temp_dir().join(format!("ratatosk-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Scratch(p)
    }

    #[test]
    fn bootstrap_checks_the_installed_binary_against_the_bundle() {
        let x = "a".repeat(64);
        let cmd = bootstrap_command(
            "1.2.3",
            &[
                ("x86_64", x.clone()),
                ("aarch64", "b".repeat(64) + "; rm -rf ~"),
            ],
        );
        let inner = &cmd[7..cmd.len() - 1];
        assert!(!inner.contains('\''));
        assert!(inner.contains(&format!("x86_64|amd64|x64) E={x} ;;")));
        // A malformed sum never reaches the script; that arch just isn't checked.
        assert!(inner.contains("aarch64|arm64) E= ;;"));
        assert!(!inner.contains("rm -rf ~"));
        // Reuse only when the checksum matches (or can't be checked).
        assert!(inner.contains("[ -z \"$E\" ] || [ -z \"$H\" ] || [ \"$H\" = \"$E\" ]"));
        // Without bundled sums the arch case still parses and E stays empty.
        let none = bootstrap_command("1.2.3", &[]);
        assert!(none.contains("x86_64|amd64|x64) E= ;;"));
    }

    #[test]
    #[cfg(not(windows))]
    fn bootstrap_reuses_only_a_matching_binary() {
        use std::io::Write;
        let home = scratch_dir("boot-reuse");
        let dir = home.path().join(".ratatosk/bin/9.9.9");
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("ratatosk");
        let body = b"#!/bin/sh\necho served\n";
        std::fs::File::create(&bin)
            .unwrap()
            .write_all(body)
            .unwrap();
        std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let sum: String = Sha256::digest(body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let arch = match std::env::consts::ARCH {
            "aarch64" => "aarch64",
            _ => "x86_64",
        };
        let run = |sums: &[(&str, String)]| {
            let cmd = bootstrap_command("9.9.9", sums);
            let out = Command::new("sh")
                .arg("-c")
                .arg(&cmd[7..cmd.len() - 1])
                .env("HOME", home.path())
                .stdin(Stdio::null())
                .output()
                .unwrap();
            // as after a login script that ended without a newline
            let text = format!("welcome{}", String::from_utf8_lossy(&out.stdout));
            text.lines().nth(1).unwrap_or_default().to_string()
        };
        assert!(run(&[(arch, sum.clone())]).starts_with("RATATOSK_READY"));
        assert!(run(&[(arch, "0".repeat(64))]).starts_with("RATATOSK_NEED"));
        assert!(run(&[]).starts_with("RATATOSK_READY"));
    }

    #[test]
    fn upload_removes_the_old_strata_binaries_only() {
        let cmd = bootstrap_command("1.2.3", &[]);
        let upload = cmd.find("head -c").unwrap();
        // Runs on upload, after the reuse check.
        assert!(cmd.find(LEGACY_CLEANUP).is_some_and(|at| at < upload));
        assert!(!LEGACY_CLEANUP.contains('\''));
        assert!(crate::agentless::auto_bootstrap_command(&cmd)
            .unwrap()
            .contains(LEGACY_CLEANUP));
    }

    #[test]
    #[cfg(not(windows))]
    fn legacy_cleanup_in_sh() {
        let run = |name: &str, setup: &[&str]| -> Scratch {
            let home = scratch_dir(name);
            for p in setup {
                let path = home.path().join(p);
                if p.ends_with('/') {
                    std::fs::create_dir_all(&path).unwrap();
                } else {
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(&path, b"x").unwrap();
                }
            }
            // The exit status is not checked: an `rmdir` that finds ~/.strata in use fails quietly.
            Command::new("sh")
                .arg("-c")
                .arg(LEGACY_CLEANUP)
                .env("HOME", home.path())
                .status()
                .unwrap();
            home
        };
        // Only old version folders: all of it goes, and the empty ~/.strata too.
        let h = run(
            "legacy-only",
            &[
                ".strata/bin/0.1.0/strata",
                ".strata/bin/0.2.0/strata",
                ".strata/bin/0.2.0/strata.tmp.9",
            ],
        );
        assert!(!h.path().join(".strata").exists());
        // Something else under ~/.strata stays.
        let h = run(
            "legacy-other",
            &[".strata/bin/0.1.0/strata", ".strata/tmp.5/"],
        );
        assert!(!h.path().join(".strata/bin").exists());
        assert!(h.path().join(".strata/tmp.5").is_dir());
        // Anything unexpected inside bin keeps all of it.
        for (name, extra) in [
            ("legacy-file", ".strata/bin/0.1.0/notes"),
            ("legacy-top", ".strata/bin/README"),
            ("legacy-dir", ".strata/bin/x/"),
        ] {
            let h = run(name, &[".strata/bin/0.1.0/strata", extra]);
            assert!(
                h.path().join(".strata/bin/0.1.0/strata").is_file(),
                "{name}"
            );
            assert!(
                h.path().join(extra.trim_end_matches('/')).exists(),
                "{name}"
            );
        }
    }

    #[test]
    fn bundled_checksums_hash_each_arch() {
        let d = scratch_dir("checksums");
        std::fs::create_dir_all(d.path().join("x86_64")).unwrap();
        std::fs::write(d.path().join("x86_64/ratatosk"), b"abc").unwrap();
        let sums = bundled_checksums(&[d.path().to_path_buf()]);
        assert_eq!(
            sums,
            vec![(
                "x86_64",
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".to_string()
            )]
        );
    }

    #[test]
    fn boot_lines() {
        assert_eq!(parse_boot_line("RATATOSK_READY\n"), BootLine::Ready);
        assert_eq!(parse_boot_line("RATATOSK_READY\r\n"), BootLine::Ready);
        assert_eq!(
            parse_boot_line("RATATOSK_NEED Linux x86_64\n"),
            BootLine::Need {
                os: "Linux".into(),
                arch: "x86_64".into()
            }
        );
        assert_eq!(
            parse_boot_line("RATATOSK_NEED Linux\n"),
            BootLine::Need {
                os: "Linux".into(),
                arch: "".into()
            }
        );
        assert_eq!(parse_boot_line("Welcome to the server\n"), BootLine::Other);
        assert_eq!(parse_boot_line("echo RATATOSK_READY"), BootLine::Other);
    }

    #[test]
    fn arch_mapping() {
        assert_eq!(map_arch("x86_64"), Some("x86_64"));
        assert_eq!(map_arch("amd64"), Some("x86_64"));
        assert_eq!(map_arch("aarch64"), Some("aarch64"));
        assert_eq!(map_arch("arm64"), Some("aarch64"));
        assert_eq!(map_arch("ARM64"), Some("aarch64"));
        assert_eq!(map_arch("armv7l"), None);
        assert_eq!(map_arch("armv8l"), None);
        assert_eq!(map_arch("armv8"), None);
        assert_eq!(map_arch("i686"), None);
        assert_eq!(map_arch("riscv64"), None);
    }

    #[test]
    fn server_binary_lookup() {
        let dir = std::env::temp_dir().join(format!("ratatosk-res-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("x86_64")).unwrap();
        std::fs::write(dir.join("x86_64").join("ratatosk"), b"bin").unwrap();
        let dirs = vec![PathBuf::from("/nonexistent"), dir.clone()];
        assert_eq!(
            find_server_binary(&dirs, "Linux", "amd64").unwrap(),
            dir.join("x86_64").join("ratatosk")
        );
        let head = |os, arch| find_server_binary(&dirs, os, arch).unwrap_err();
        assert!(
            head("Linux", "aarch64").starts_with("이 서버(Linux aarch64)용 실행 파일이 없습니다.")
        );
        assert!(
            head("Darwin", "x86_64").starts_with("이 서버(Darwin x86_64)용 실행 파일이 없습니다.")
        );
        assert!(head("Linux", "mips").starts_with("이 서버(Linux mips)용 실행 파일이 없습니다."));
        assert!(
            head("Linux", "armv8l").starts_with("이 서버(Linux armv8l)용 실행 파일이 없습니다.")
        );
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn server_binary_picks_aarch64_when_bundled() {
        let dir = std::env::temp_dir().join(format!("ratatosk-res-{}", uuid::Uuid::new_v4()));
        for arch in ["x86_64", "aarch64"] {
            std::fs::create_dir_all(dir.join(arch)).unwrap();
            std::fs::write(dir.join(arch).join("ratatosk"), arch.as_bytes()).unwrap();
        }
        let dirs = vec![dir.clone()];
        for (uname, want) in [
            ("aarch64", "aarch64"),
            ("arm64", "aarch64"),
            ("x86_64", "x86_64"),
        ] {
            assert_eq!(
                find_server_binary(&dirs, "Linux", uname).unwrap(),
                dir.join(want).join("ratatosk")
            );
        }
        assert!(find_server_binary(&dirs, "Linux", "armv8l").is_err());
        assert!(find_server_binary(&dirs, "Linux", "armv7l").is_err());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn bundled_resources_have_both_architectures() {
        let res = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("server");
        let dirs = vec![res.clone()];
        for (uname, want) in [("x86_64", "x86_64"), ("aarch64", "aarch64")] {
            if res.join(want).join("ratatosk").is_file() {
                assert_eq!(
                    find_server_binary(&dirs, "Linux", uname).unwrap(),
                    res.join(want).join("ratatosk")
                );
            }
        }
    }

    #[test]
    fn header_has_size_and_sha256() {
        assert_eq!(
            upload_header(b"abc"),
            "3\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n"
        );
    }

    #[test]
    fn failure_messages() {
        let first = |code, s: &str| {
            describe_failure(code, s)
                .lines()
                .next()
                .unwrap()
                .to_string()
        };
        let starts = |code, s: &str, want: &str| {
            let got = first(code, s);
            assert!(got.starts_with(want), "{s:?}: got {got:?}, want {want:?}…");
        };
        starts(
            Some(255),
            "dev@localhost: Permission denied (publickey,password).",
            "로그인하지 못했습니다. 사용자 이름과 키 또는 비밀번호를",
        );
        starts(
            Some(255),
            "dev@nas: Permission denied (publickey).",
            "로그인하지 못했습니다. 이 서버는 키로만 로그인합니다.",
        );
        starts(
            Some(255),
            "Received disconnect from 1.2.3.4: Too many authentication failures",
            "로그인하지 못했습니다.",
        );
        starts(
            Some(255),
            "ssh: Could not resolve hostname nope: No such host is known.",
            "서버 주소를 찾지 못했습니다.",
        );
        starts(
            Some(255),
            "ssh: connect to host localhost port 1: Connection refused",
            "서버에 연결하지 못했습니다. 주소와 포트를",
        );
        starts(
            Some(255),
            "ssh: connect to host 10.255.255.1 port 22: Connection timed out",
            "서버가 응답하지 않습니다.",
        );
        starts(
            Some(255),
            "ssh: connect to host h port 22: Network is unreachable",
            "서버에 닿지 않습니다.",
        );
        starts(
            Some(255),
            "Host key verification failed.",
            "호스트 키를 확인하지 못했습니다.",
        );
        starts(
            Some(255),
            "@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.",
            "서버의 호스트 키가 바뀌었습니다.",
        );
        starts(
            Some(255),
            "C:\\x/.ssh/config: line 3: Bad configuration option: foo",
            "ssh 설정 파일에 문제가 있습니다.",
        );
        starts(Some(90), "", "서버에 실행 파일을 저장하지 못했습니다.");
        starts(Some(91), "", "업로드한 실행 파일이 손상되었습니다.");
        starts(
            Some(92),
            "",
            "서버에서 파일 검사 도구(sha256sum)를 찾지 못했습니다.",
        );
        starts(
            Some(127),
            "sh: 1: /home/x/.ratatosk/bin/0.1.0/ratatosk: not found",
            "서버에서 ratatosk를 실행하지 못했습니다.",
        );
        starts(None, "", "서버에 연결하지 못했습니다. 주소와 계정을");
        // Noise is dropped from the details; details follow a blank line.
        let full = describe_failure(
            Some(255),
            "Warning: Permanently added 'x' (ED25519) to the list of known hosts.\r\nConnection closed by 1.2.3.4 port 22\r\n",
        );
        assert_eq!(full, "서버가 연결을 끊었습니다. 잠시 뒤 다시 연결하세요.\n\nConnection closed by 1.2.3.4 port 22");
        assert_eq!(
            describe_failure(Some(1), ""),
            "서버에 연결하지 못했습니다. 주소와 계정을 확인하세요.\n\n종료 코드 1"
        );
        // Every headline is a full sentence.
        for code in [None, Some(90), Some(91), Some(127), Some(255)] {
            assert!(first(code, "").ends_with('.'));
        }
        // Details are capped.
        let long: String = (0..50)
            .map(|i| format!("line {i} {}\n", "x".repeat(40)))
            .collect();
        let f = diagnose(Some(255), &long);
        assert!(f.detail.chars().count() <= 800);
        assert!(f.detail.ends_with(&"x".repeat(40)));
    }

    #[test]
    fn drop_messages() {
        let lost = "연결이 끊겼습니다. 다시 연결하세요.";
        let not_started = "서버 프로그램을 시작하지 못했습니다. 다시 연결하세요.";
        assert_eq!(
            describe_drop(Some(-1), "", false),
            format!("{lost}\n\nssh 종료 코드 -1")
        );
        assert_eq!(describe_drop(None, "", false), lost);
        assert_eq!(
            describe_drop(Some(255), "Timeout, server localhost not responding.", false),
            format!(
                "{lost}\n\n서버가 응답하지 않습니다. 네트워크와 서버 상태를 확인하세요.\nTimeout, server localhost not responding."
            )
        );
        assert_eq!(
            describe_drop(Some(0), "something odd", false),
            format!("{lost}\n\nsomething odd")
        );
        assert!(
            describe_drop(Some(127), "sh: 1: exec: /x/ratatosk: not found", true)
                .starts_with("서버에서 ratatosk를 실행하지 못했습니다.")
        );
        assert_eq!(describe_drop(Some(139), "", true), not_started);
        assert_eq!(
            describe_drop(Some(1), "boom", true),
            format!("{not_started}\n\nboom")
        );
        let upload = "업로드가 중간에 끊겼습니다. 다시 연결하세요.";
        assert_eq!(diagnose(Some(-1), "").retitle(upload).message(), upload);
        assert_eq!(
            diagnose(Some(255), "Connection reset by 1.2.3.4")
                .retitle(upload)
                .message(),
            "서버가 연결을 끊었습니다. 잠시 뒤 다시 연결하세요.\n\nConnection reset by 1.2.3.4"
        );
        assert_eq!(with_details("a.", " "), "a.");
        assert_eq!(with_details("a.", "b\n"), "a.\n\nb");
    }

    #[test]
    fn ssh_output_unescaping() {
        assert_eq!(decode_ssh_output(b"plain text\n"), "plain text\n");
        // UTF-8 bytes escaped by ssh come back as text.
        assert_eq!(
            decode_ssh_output(b"err: \\352\\260\\200\\353\\202\\230."),
            "err: 가나."
        );
        // ASCII-range escapes and short/odd sequences are left alone.
        assert_eq!(decode_ssh_output(b"a\\101 b\\9 c\\12"), "a\\101 b\\9 c\\12");
        assert_eq!(decode_ssh_output(b"C:\\Users\\x"), "C:\\Users\\x");
    }

    #[test]
    fn connection_event_json_shape() {
        let ev = ConnectionEvent {
            session_id: "s".into(),
            state: ConnState::Ready,
            detail: None,
            latency_ms: Some(12),
        };
        assert_eq!(
            serde_json::to_value(&ev).unwrap(),
            serde_json::json!({"sessionId": "s", "state": "ready", "latencyMs": 12})
        );
    }
}
