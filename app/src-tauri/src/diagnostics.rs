//! Plain-text report behind "copy diagnostics".

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::Command;

/// Lines of the log included in the report.
const LOG_LINES: usize = 200;
/// Bytes read from the end of the log to find those lines.
const LOG_TAIL_BYTES: u64 = 64 * 1024;

/// `sessions`: one summary line per connected session.
/// `local_only`: every session is on this computer, so ssh is not part of the picture.
pub fn report(log_path: Option<&Path>, sessions: &[String], local_only: bool) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "Ratatosk {} (protocol {})\n",
        env!("CARGO_PKG_VERSION"),
        ratatosk_protocol::PROTOCOL_VERSION
    ));
    out.push_str(&format!(
        "OS: {} ({})\n",
        os_version(),
        std::env::consts::ARCH
    ));
    match crate::local::git_version() {
        Some(v) => out.push_str(&format!("git: {v}\n")),
        None => out.push_str("git: not found\n"),
    }
    if !local_only {
        match crate::session::find_ssh() {
            Some(ssh) => out.push_str(&format!(
                "ssh: {} ({})\n",
                command_output(&ssh, &["-V"]).unwrap_or_else(|| "?".into()),
                ssh.display()
            )),
            None => out.push_str("ssh: not found\n"),
        }
    }
    out.push_str(&format!("Language: {:?}\n", crate::i18n::current()));
    if sessions.is_empty() {
        out.push_str("Sessions: none\n");
    } else {
        out.push_str("Sessions:\n");
        for s in sessions {
            out.push_str(&format!("  {s}\n"));
        }
    }
    out.push('\n');
    match log_path {
        Some(p) => match log_tail(p) {
            Some(tail) => {
                out.push_str(&format!("Log (last {LOG_LINES} lines):\n"));
                out.push_str(&scrub(&tail));
            }
            None => out.push_str("Log: empty\n"),
        },
        None => out.push_str("Log: unavailable\n"),
    }
    out
}

/// Masks things that look like secrets: `user:pass@` in URLs and
/// `password=…`-style values. (Askpass answers are never logged at all.)
pub fn scrub(text: &str) -> String {
    text.lines().map(scrub_line).collect::<Vec<_>>().join("\n")
        + if text.ends_with('\n') { "\n" } else { "" }
}

/// Secret-ish keys whose `=`/`:` values get masked (ASCII, matched case-insensitively).
const SECRET_KEYS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "token",
    "secret",
    "apikey",
    "api_key",
];

/// Byte offset of the next ASCII-case-insensitive `key` at or after `from`.
/// Works on bytes but only matches at char boundaries (keys are ASCII, so a
/// match can never start inside a multibyte character).
fn find_ascii_ci(s: &str, key: &str, from: usize) -> Option<usize> {
    let hay = s.as_bytes();
    let k = key.as_bytes();
    (from..=hay.len().checked_sub(k.len())?)
        .find(|&i| s.is_char_boundary(i) && hay[i..i + k.len()].eq_ignore_ascii_case(k))
}

fn scrub_line(line: &str) -> String {
    let mut s = line.to_string();

    // scheme://user:secret@host → scheme://user:***@host, and a bare token on
    // http(s) (https://token@host, how forges hand out clone URLs) → https://***@host
    let mut from = 0;
    while let Some(i) = s.get(from..).and_then(|t| t.find("://")) {
        let start = from + i + 3;
        let rest = &s[start..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '/')
            .unwrap_or(rest.len());
        let mut next = start;
        if let Some(at) = rest[..end].rfind('@') {
            if let Some(colon) = rest[..at].find(':') {
                if &rest[colon + 1..at] != "***" {
                    s.replace_range(start + colon + 1..start + at, "***");
                }
                next = start + colon + 1 + 3;
            } else {
                let scheme_start = s[..start - 3]
                    .rfind(|c: char| !(c.is_ascii_alphanumeric() || "+.-".contains(c)))
                    .map_or(0, |p| p + 1);
                let scheme = s[scheme_start..start - 3].to_ascii_lowercase();
                if (scheme == "http" || scheme == "https") && at > 0 && &rest[..at] != "***" {
                    s.replace_range(start..start + at, "***");
                    next = start + 3;
                }
            }
        }
        from = next.max(start);
    }

    // key=value / key: value for secret-ish keys. All offsets come from `s`
    // itself (never from a lowercased copy, whose byte lengths can differ).
    for key in SECRET_KEYS {
        let mut search = 0;
        while let Some(i) = find_ascii_ci(&s, key, search) {
            let k_end = i + key.len();
            search = k_end;
            let after = &s[k_end..];
            let trimmed = after.trim_start_matches([' ', '"', '\'']);
            let Some(v) = trimmed.strip_prefix(['=', ':']) else {
                continue;
            };
            let v_body = v.trim_start_matches([' ', '"', '\'']);
            let body_start = s.len() - v_body.len();
            let body_len = v_body
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '&' | ';'))
                .unwrap_or(v_body.len());
            if body_len > 0 && &v_body[..body_len] != "***" {
                s.replace_range(body_start..body_start + body_len, "***");
            }
            search = body_start + 3.min(s.len() - body_start);
        }
    }
    s
}

fn log_tail(path: &Path) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let start = len.saturating_sub(LOG_TAIL_BYTES);
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.lines().collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0); // probably cut in the middle
    }
    if lines.is_empty() {
        return None;
    }
    let from = lines.len().saturating_sub(LOG_LINES);
    Some(lines[from..].join("\n") + "\n")
}

/// Runs a short command without a console window; stdout and stderr joined.
fn command_output(exe: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(exe);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    let mut s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !err.is_empty() {
        if !s.is_empty() {
            s.push(' ');
        }
        s.push_str(&err);
    }
    Some(s)
}

#[cfg(windows)]
fn os_version() -> String {
    // `ver` prints e.g. "Microsoft Windows [Version 10.0.26200.1234]".
    let cmd = std::env::var_os("ComSpec")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "cmd.exe".into());
    command_output(&cmd, &["/d", "/c", "ver"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Windows".into())
}

#[cfg(target_os = "macos")]
fn os_version() -> String {
    command_output(Path::new("/usr/bin/sw_vers"), &["-productVersion"])
        .filter(|s| !s.is_empty())
        .map(|v| format!("macOS {v}"))
        .unwrap_or_else(|| "macOS".into())
}

#[cfg(target_os = "linux")]
fn os_version() -> String {
    // e.g. PRETTY_NAME="Ubuntu 24.04.1 LTS"
    std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|l| l.strip_prefix("PRETTY_NAME="))
                .map(|v| v.trim_matches('"').to_string())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Linux".into())
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn os_version() -> String {
    std::env::consts::OS.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_has_versions_and_log_tail() {
        let dir = std::env::temp_dir().join(format!("ratatosk-diag-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("ratatosk.log");
        let body: String = (0..500).map(|i| format!("line {i}\n")).collect();
        std::fs::write(&log, body).unwrap();
        let r = report(Some(&log), &["dev@h: server 0.1.0".into()], false);
        assert!(r.starts_with(&format!("Ratatosk {}", env!("CARGO_PKG_VERSION"))));
        assert!(r.contains("OS: "));
        assert!(r.contains("ssh: "));
        assert!(r.contains("line 499\n"));
        assert!(r.contains("line 300\n"));
        assert!(!r.contains("line 299\n"));
        assert!(report(Some(&dir.join("missing.log")), &[], false).contains("Log: empty"));
        assert!(r.contains("Sessions:\n  dev@h: server 0.1.0\n"));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn scrubs_secret_looking_values() {
        assert_eq!(
            scrub_line("push https://bob:hunter2@git.example.com/x.git"),
            "push https://bob:***@git.example.com/x.git"
        );
        assert_eq!(
            scrub_line("url ssh://git@host/repo"),
            "url ssh://git@host/repo"
        );
        // A bare token as the user of an http(s) URL is a secret too.
        assert_eq!(
            scrub_line("fatal: unable to access 'https://ghp_abc@github.com/x.git/'"), // release-scan-allow
            "fatal: unable to access 'https://***@github.com/x.git/'"
        );
        assert_eq!(
            scrub_line("To http://tok@localhost:3000/a.git and http://***@h/b"),
            "To http://***@localhost:3000/a.git and http://***@h/b"
        );
        assert_eq!(
            scrub_line("password=abc token: xyz"),
            "password=*** token: ***"
        );
        assert_eq!(
            scrub_line("PASSWORD = \"s3cr3t\" next"),
            "PASSWORD = \"***\" next"
        );
        assert_eq!(
            scrub_line("askpass: Password prompt for dev@h"),
            "askpass: Password prompt for dev@h"
        );
        assert_eq!(scrub_line("password=***"), "password=***");
        assert_eq!(scrub("a\npassword=x\n"), "a\npassword=***\n");
        // Offsets never mix with a lowercased copy: no panic, still scrubbed.
        assert_eq!(scrub_line("İpassword한=비밀 x"), "İpassword한=비밀 x");
        assert_eq!(scrub_line("İpassword=비밀 x"), "İpassword=*** x");
        assert_eq!(scrub_line("KPASSWORD: 秘密"), "KPASSWORD: ***");
        assert_eq!(scrub_line("\u{212a}token=abc"), "\u{212a}token=***");
        assert_eq!(
            scrub_line("https://u:p@h https://v:q@g"),
            "https://u:***@h https://v:***@g"
        );
    }
}
