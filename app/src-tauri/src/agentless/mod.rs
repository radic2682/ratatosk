//! Agentless mode: Ratatosk on servers where uploading a program is not
//! allowed (or not possible: noexec home, exec policy, an unsupported OS or
//! CPU). The server only needs `sh` and `git`.
//!
//! One ssh session runs a small POSIX `sh` request loop ([`script`]) that
//! maps opcodes to fixed git command lines. On the app side an engine
//! ([`engine`]) speaks the ordinary Ratatosk protocol to the session, so the
//! rest of the app and the UI see the same `Request` → `Response`/`Event`
//! flow as with `ratatosk serve`, only slower: the graph is laid out on the
//! client (`ratatosk-graph-core`), and live updates come from polling.
//!
//! Requests the loop cannot serve (interactive rebase, undo, worktrees,
//! submodule and LFS commands, gitflow, file writes) answer BadRequest
//! "not available in agentless mode".

mod conn;
pub mod engine;
mod parse;
mod pipe;
mod repo;
pub mod script;
mod wire;

use std::io::{BufRead, Read, Write};

pub use engine::LoopInfo;
pub use script::{auto_bootstrap_command, loop_command, loop_payload};

/// How a host is connected (per-host setting in the UI).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectMode {
    /// Upload `ratatosk serve`; failures are errors.
    Agent,
    /// Never upload; run the sh loop.
    Agentless,
    /// Try the agent; fall back to the loop in the same session when the
    /// upload or the binary cannot work there.
    #[default]
    Auto,
}

impl ConnectMode {
    /// `"agent"`, `"agentless"`, `"auto"` (case-insensitive); anything else is None.
    pub fn parse(s: &str) -> Option<ConnectMode> {
        match s.trim().to_ascii_lowercase().as_str() {
            "agent" => Some(ConnectMode::Agent),
            "agentless" => Some(ConnectMode::Agentless),
            "auto" => Some(ConnectMode::Auto),
            _ => None,
        }
    }
}

/// What the client writes instead of an upload size in auto mode when it has
/// no program for the server: the bootstrap then falls back to the loop.
pub const NO_UPLOAD: &str = "agentless\n";

/// Bootstrap lines that belong to agentless mode.
#[derive(Debug, PartialEq, Eq)]
pub enum BootLine {
    /// `RATATOSK_AGENTLESS <reason>`: auto mode fell back (or agentless mode
    /// was chosen); the client answers with [`loop_payload`].
    FellBack { reason: String },
    /// `RATATOSK_SH 1 <os> <arch> <git --version>`: the loop is ready.
    Ready(LoopInfo),
    /// `RATATOSK_SH_FAIL <what>`: the loop cannot run (no git, no temp dir).
    Failed { what: String },
}

pub fn parse_boot_line(line: &str) -> Option<BootLine> {
    let line = line.trim_end_matches(['\r', '\n']).trim();
    if let Some(r) = line.strip_prefix("RATATOSK_AGENTLESS") {
        return Some(BootLine::FellBack {
            reason: r.trim().to_string(),
        });
    }
    if let Some(r) = line.strip_prefix("RATATOSK_SH_FAIL") {
        return Some(BootLine::Failed {
            what: r.trim().to_string(),
        });
    }
    let rest = line.strip_prefix("RATATOSK_SH ")?;
    let mut f = rest.split_whitespace();
    if f.next() != Some("1") {
        return None;
    }
    let os = f.next().unwrap_or("").to_string();
    let arch = f.next().unwrap_or("").to_string();
    let git: Vec<&str> = f.collect();
    Some(BootLine::Ready(LoopInfo {
        os,
        arch,
        git_version: engine::parse_git_version(&git.join(" ")),
    }))
}

/// Starts the engine on a ready loop (`loop_in`/`loop_out` are ssh's stdin
/// and stdout, right after the `RATATOSK_SH` line). Returns the session's ends:
/// write `ClientMsg` frames into the first, read `ServerMsg` frames (Hello
/// first) from the second. The engine stops when the writer is dropped (the
/// loop then gets EOF and exits) or when the loop goes away (the reader then
/// sees EOF).
pub fn start(
    loop_in: Box<dyn Write + Send>,
    loop_out: Box<dyn BufRead + Send>,
    info: LoopInfo,
    session_id: &str,
) -> (Box<dyn Write + Send>, Box<dyn Read + Send>) {
    let (w, r) = engine::spawn(loop_in, loop_out, info, session_id);
    (Box::new(w), Box::new(r))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_parse() {
        assert_eq!(
            ConnectMode::parse("Agentless"),
            Some(ConnectMode::Agentless)
        );
        assert_eq!(ConnectMode::parse(" auto "), Some(ConnectMode::Auto));
        assert_eq!(ConnectMode::parse("agent"), Some(ConnectMode::Agent));
        assert_eq!(ConnectMode::parse("x"), None);
        assert_eq!(ConnectMode::default(), ConnectMode::Auto);
        assert_eq!(
            serde_json::to_value(ConnectMode::Agentless).unwrap(),
            "agentless"
        );
    }

    #[test]
    fn boot_lines() {
        assert_eq!(
            parse_boot_line("RATATOSK_SH 1 Linux x86_64 git version 2.43.0\n"),
            Some(BootLine::Ready(LoopInfo {
                os: "Linux".into(),
                arch: "x86_64".into(),
                git_version: (2, 43),
            }))
        );
        assert_eq!(
            parse_boot_line("RATATOSK_AGENTLESS noexec"),
            Some(BootLine::FellBack {
                reason: "noexec".into()
            })
        );
        assert_eq!(
            parse_boot_line("RATATOSK_SH_FAIL git"),
            Some(BootLine::Failed { what: "git".into() })
        );
        assert_eq!(parse_boot_line("RATATOSK_SH 2 Linux x86_64"), None);
        assert_eq!(parse_boot_line("RATATOSK_READY"), None);
        assert_eq!(parse_boot_line("welcome to the server"), None);
    }
}
