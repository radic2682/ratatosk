//! Repositories on this computer.
//!
//! The target [`LOCAL_TARGET`] means "no ssh": the session runs `ratatosk serve`
//! from the app's own exe (a subcommand answered before Tauri starts, see
//! [`run_server_if_requested`]) and talks to it over the same framed stdio as
//! with a remote server. Terminals open a local shell, VS Code opens the folder
//! directly.

pub use ratatosk_protocol::LOCAL_TARGET;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{Command, Stdio};

/// True for the reserved "this computer" target.
pub fn is_local_target(target: &str) -> bool {
    target.trim() == LOCAL_TARGET
}

/// `args` (without the program name) are one of the subcommands the app exe
/// answers as the server: `serve`, or what git calls back during a rebase.
pub fn is_server_command(args: &[String]) -> bool {
    match args.first().map(String::as_str) {
        Some("serve") => args.len() == 1,
        Some("__rebase-todo" | "__rebase-editor" | "__rebase-capture") => args.len() == 3,
        _ => false,
    }
}

/// Runs the server when this process was started as `ratatosk-app serve` (or as a
/// rebase editor) and exits; returns at once otherwise. Call it first in `main`:
/// no window, no single-instance check, no Tauri.
pub fn run_server_if_requested() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !is_server_command(&args) {
        return;
    }
    let code = ratatosk_server::run_cli(&args).unwrap_or(2);
    std::process::exit(code);
}

/// The command that starts the server for this computer: this exe, `serve`
/// (`exe` overrides it, for tests that run from another binary).
pub fn server_command(exe: Option<&std::path::Path>) -> std::io::Result<Command> {
    let exe = match exe {
        Some(e) => e.to_path_buf(),
        None => std::env::current_exe()?,
    };
    let mut cmd = Command::new(exe);
    cmd.arg("serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = path_with_git_dirs() {
        cmd.env("PATH", path);
    }
    Ok(cmd)
}

/// Where git usually lives when the app was started with a thinner PATH than a
/// terminal has (a GUI app on macOS; a fresh install that the running Explorer
/// has not picked up yet on Windows).
fn git_dirs() -> Vec<PathBuf> {
    let mut v = Vec::new();
    #[cfg(windows)]
    {
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(p) = std::env::var_os(var) {
                v.push(PathBuf::from(p).join("Git").join("cmd"));
            }
        }
        if let Some(p) = std::env::var_os("LOCALAPPDATA") {
            v.push(PathBuf::from(p).join("Programs").join("Git").join("cmd"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        v.push(PathBuf::from("/usr/local/bin"));
        v.push(PathBuf::from("/opt/homebrew/bin"));
    }
    v
}

fn git_probe(path: Option<&OsString>) -> Option<String> {
    let mut c = Command::new("git");
    if let Some(p) = path {
        c.env("PATH", p);
    }
    c.arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut c);
    let out = c.output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The PATH to give the server when git is not on the app's own PATH but in one
/// of the usual places; `None` when the app's PATH already finds git.
fn path_with_git_dirs() -> Option<OsString> {
    if git_probe(None).is_some() {
        return None;
    }
    let mut dirs = git_dirs();
    dirs.extend(std::env::split_paths(&std::env::var_os("PATH")?));
    let joined = std::env::join_paths(dirs).ok()?;
    git_probe(Some(&joined)).map(|_| joined)
}

/// A `git` command for what the app runs itself (the read-only view's cache): the PATH the
/// server would get, no console window, no repository environment inherited.
pub fn git_command() -> Command {
    let mut c = Command::new("git");
    if let Some(p) = path_with_git_dirs() {
        c.env("PATH", p);
    }
    for v in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
        c.env_remove(v);
    }
    hide_window(&mut c);
    c
}

/// `git --version` as the server would see it (`None`: no git found).
pub fn git_version() -> Option<String> {
    git_probe(None).or_else(|| path_with_git_dirs().and_then(|p| git_probe(Some(&p))))
}

/// Why a local connect cannot even start, when git is missing.
pub fn msg_git_missing() -> String {
    if cfg!(windows) {
        tr!(
            "이 컴퓨터에 Git이 없습니다. Git for Windows를 설치한 뒤 다시 여세요.",
            "Git isn't installed on this computer. Install Git for Windows, then open it again."
        )
        .into()
    } else {
        tr!(
            "이 컴퓨터에 Git이 없습니다. Git을 설치한 뒤 다시 여세요.",
            "Git isn't installed on this computer. Install Git, then open it again."
        )
        .into()
    }
}

/// No console window for a helper started from the GUI process (Windows).
pub fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// The shell for a local terminal: `pwsh.exe` if it is on PATH, else Windows
/// PowerShell; `$SHELL` (then `/bin/sh`) elsewhere.
pub fn terminal_shell() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(p) = find_on_path("pwsh.exe") {
            return p;
        }
        if let Some(root) = std::env::var_os("SystemRoot") {
            let p = PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe");
            if p.is_file() {
                return p;
            }
        }
        PathBuf::from("powershell.exe")
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("SHELL")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/bin/sh"))
    }
}

#[cfg(windows)]
fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn local_target_is_the_reserved_string_only() {
        assert!(is_local_target(":local"));
        assert!(is_local_target("  :local "));
        assert!(!is_local_target("local"));
        assert!(!is_local_target("dev@local"));
        assert!(!is_local_target(""));
        // never a valid ssh destination, so it cannot shadow a host
        assert!(crate::hosts::resolve_target(LOCAL_TARGET, &[]).is_err());
    }

    #[test]
    fn server_subcommands_are_recognized() {
        assert!(is_server_command(&args(&["serve"])));
        assert!(is_server_command(&args(&["__rebase-todo", "dir", "file"])));
        assert!(is_server_command(&args(&[
            "__rebase-editor",
            "dir",
            "file"
        ])));
        assert!(is_server_command(&args(&["__rebase-capture", "a", "b"])));
        // the wrong shape, or something that is not ours: the app starts normally
        assert!(!is_server_command(&args(&["serve", "extra"])));
        assert!(!is_server_command(&args(&["__rebase-todo", "dir"])));
        assert!(!is_server_command(&args(&["--version"])));
        assert!(!is_server_command(&args(&[])));
        assert!(!is_server_command(&args(&["C:\\repo"])));
    }

    #[test]
    fn git_missing_message_names_the_fix() {
        assert!(!msg_git_missing().is_empty());
    }

    #[test]
    fn terminal_shell_is_never_empty() {
        assert!(!terminal_shell().as_os_str().is_empty());
    }
}
