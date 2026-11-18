//! "Open in VS Code": `code --remote ssh-remote+<target> <path>` without a shell.
//!
//! `code` on Windows is `bin\code.cmd`, a batch file; running it would need
//! cmd.exe. Instead we do what it does: start `Code.exe` with
//! `ELECTRON_RUN_AS_NODE=1` and its `cli.js`.

use std::path::{Path, PathBuf};
use std::process::Command;

/// A VS Code install: `Code.exe` and (when found) its `cli.js`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Install {
    pub exe: PathBuf,
    pub cli_js: Option<PathBuf>,
}

fn msg_not_installed() -> String {
    tr!(
        "VS Code를 찾지 못했습니다. VS Code와 Remote - SSH 확장을 설치하세요.",
        "Couldn't find VS Code. Install VS Code and the Remote - SSH extension."
    )
    .into()
}

/// Install directories to look at: next to a `code` found on PATH, then the
/// per-user and per-machine default locations.
#[cfg(windows)]
fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&path) {
            if d.join("code.cmd").is_file() || d.join("code").is_file() {
                if let Some(parent) = d.parent() {
                    dirs.push(parent.to_path_buf());
                }
            }
        }
    }
    for (var, sub) in [
        ("LOCALAPPDATA", "Programs\\Microsoft VS Code"),
        ("ProgramFiles", "Microsoft VS Code"),
        ("ProgramFiles(x86)", "Microsoft VS Code"),
    ] {
        if let Some(base) = std::env::var_os(var) {
            dirs.push(PathBuf::from(base).join(sub));
        }
    }
    dirs
}

/// `cli.js` as referenced by `bin\code.cmd` (newer builds keep it in a
/// versioned folder), else any `…\resources\app\out\cli.js` in the install.
pub fn find_cli_js(dir: &Path) -> Option<PathBuf> {
    if let Ok(cmd) = std::fs::read_to_string(dir.join("bin").join("code.cmd")) {
        if let Some(rel) = cli_js_from_code_cmd(&cmd) {
            let p = dir.join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let direct = dir.join("resources").join("app").join("out").join("cli.js");
    if direct.is_file() {
        return Some(direct);
    }
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| {
            e.path()
                .join("resources")
                .join("app")
                .join("out")
                .join("cli.js")
        })
        .find(|p| p.is_file())
}

/// Extracts `<rel>` from `"%~dp0..\<rel>\resources\app\out\cli.js"`.
pub fn cli_js_from_code_cmd(cmd: &str) -> Option<String> {
    let start = cmd.find("%~dp0..\\")? + "%~dp0..\\".len();
    let rest = &cmd[start..];
    let end = rest.find("cli.js")? + "cli.js".len();
    let rel = &rest[..end];
    // Only the second quoted path ends in cli.js; skip the Code.exe one.
    if rel.contains('"') {
        let after_exe = rest.find("\"%~dp0..\\")? + "\"%~dp0..\\".len();
        let rest2 = &rest[after_exe..];
        let end2 = rest2.find("cli.js")? + "cli.js".len();
        return Some(rest2[..end2].to_string());
    }
    Some(rel.to_string())
}

/// macOS/Linux: the `code` launcher is a shell script with a shebang, so it is
/// run directly. PATH first, then the standard install locations.
#[cfg(not(windows))]
pub fn find_install() -> Option<Install> {
    let mut candidates: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).map(|d| d.join("code")).collect())
        .unwrap_or_default();
    let app = "Visual Studio Code.app/Contents/Resources/app/bin/code";
    candidates.push(Path::new("/Applications").join(app));
    if let Some(h) = crate::hosts::home_dir() {
        candidates.push(h.join("Applications").join(app));
    }
    for p in [
        "/usr/local/bin/code",
        "/opt/homebrew/bin/code",
        "/usr/bin/code",
        "/snap/bin/code",
        "/usr/share/code/bin/code",
    ] {
        candidates.push(PathBuf::from(p));
    }
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|exe| Install { exe, cli_js: None })
}

#[cfg(windows)]
pub fn find_install() -> Option<Install> {
    candidate_dirs().into_iter().find_map(|dir| {
        let exe = dir.join("Code.exe");
        exe.is_file().then(|| Install {
            cli_js: find_cli_js(&dir),
            exe,
        })
    })
}

/// The `--remote` authority for a Ratatosk target. `user@host:port` becomes
/// Remote - SSH's hex-encoded JSON form, since a port can't go in the plain one.
pub fn remote_authority(target: &str) -> String {
    let t = target.trim();
    if let Ok(parsed) = crate::hosts::resolve_target(t, &crate::hosts::alias_names()) {
        if let Some(port) = parsed.port {
            let (user, host) = match parsed.destination.rsplit_once('@') {
                Some((u, h)) => (Some(u.to_string()), h.to_string()),
                None => (None, parsed.destination.clone()),
            };
            let mut obj = serde_json::json!({ "hostName": host, "port": port });
            if let Some(u) = user {
                obj["user"] = serde_json::Value::String(u);
            }
            let hex: String = obj
                .to_string()
                .bytes()
                .map(|b| format!("{b:02x}"))
                .collect();
            return format!("ssh-remote+{hex}");
        }
    }
    format!("ssh-remote+{t}")
}

pub fn open(target: &str, path: &str) -> Result<(), String> {
    let target = target.trim();
    let path = path.trim();
    if target.is_empty() || target.starts_with('-') || path.is_empty() || path.starts_with('-') {
        return Err(tr!("열 위치가 올바르지 않습니다.", "That location isn't valid.").into());
    }
    let install = find_install().ok_or_else(msg_not_installed)?;
    let mut cmd = Command::new(&install.exe);
    if let Some(cli) = &install.cli_js {
        cmd.env("ELECTRON_RUN_AS_NODE", "1").arg(cli);
    }
    if crate::local::is_local_target(target) {
        // This computer: the folder opens as it would from `code <path>`, no Remote - SSH.
        cmd.arg(path);
    } else {
        cmd.arg("--remote").arg(remote_authority(target)).arg(path);
    }
    cmd.env_remove("VSCODE_DEV");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    log::info!("opening a folder on {target} in VS Code");
    cmd.spawn().map(|_| ()).map_err(|e| {
        crate::session::with_details(
            tr!("VS Code를 실행하지 못했습니다.", "Couldn't start VS Code."),
            &e.to_string(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_js_path_from_code_cmd() {
        let cmd = "@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n\"%~dp0..\\Code.exe\" \"%~dp0..\\e646868227\\resources\\app\\out\\cli.js\" %*\r\n";
        assert_eq!(
            cli_js_from_code_cmd(cmd).as_deref(),
            Some("e646868227\\resources\\app\\out\\cli.js")
        );
        let old = "\"%~dp0..\\Code.exe\" \"%~dp0..\\resources\\app\\out\\cli.js\" %*";
        assert_eq!(
            cli_js_from_code_cmd(old).as_deref(),
            Some("resources\\app\\out\\cli.js")
        );
        assert_eq!(cli_js_from_code_cmd("nothing here"), None);
    }

    #[test]
    fn authority_forms() {
        assert_eq!(remote_authority("dev@box"), "ssh-remote+dev@box");
        let a = remote_authority("dev@localhost:2222");
        let hex = a.strip_prefix("ssh-remote+").unwrap();
        let bytes: Vec<u8> = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"hostName": "localhost", "port": 2222, "user": "dev"})
        );
    }

    #[test]
    fn rejects_option_like_input() {
        assert!(open("-oProxyCommand=x", "/tmp").is_err());
        assert!(open("dev@box", "--help").is_err());
        assert!(open("", "/tmp").is_err());
        assert!(open(crate::local::LOCAL_TARGET, "--help").is_err());
    }
}
