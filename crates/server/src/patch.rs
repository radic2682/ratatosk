//! Patches: `git format-patch --stdout` out, `git am` / `git apply` in.

use std::path::Path;

use ratatosk_protocol::{ErrorCode, PatchMode, RpcError, MAX_PATCH};

use crate::diff::check_rev;
use crate::git::{self, Output};
use crate::inspect::base64;
use crate::status;
use crate::write_file::decode_base64;

/// Commits one export takes at most.
const MAX_COMMITS: usize = 500;

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

fn too_big() -> RpcError {
    bad(format!(
        "the patch is larger than {} MB",
        MAX_PATCH / (1024 * 1024)
    ))
}

/// What both modes pin: config such as `diff.noprefix` or `format.coverLetter` must not make a
/// patch `git am` cannot read.
const FORMAT_ARGS: [&str; 8] = [
    "format-patch",
    "--stdout",
    "--binary",
    "--no-ext-diff",
    "--no-textconv",
    "--no-cover-letter",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];

pub struct Export {
    pub name: String,
    pub data: String,
    pub commits: u32,
}

/// `0001-<subject>.patch` for one commit, else `<n>-patches-<tip>.patch`.
/// A format-patch mail that changes something (an empty commit's mail has no `diff --git`).
fn has_diff(mail: &[u8]) -> bool {
    mail.windows(12).any(|w| w == b"\ndiff --git ")
}

fn file_name(root: &Path, tip: &str, commits: u32) -> Result<String, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root).args(["log", "-1", "--format=%h%x00%f", tip, "--"]),
        "log",
    )?;
    let text = String::from_utf8_lossy(&out.stdout);
    let (short, subject) = text.trim().split_once('\0').unwrap_or((text.trim(), ""));
    Ok(if commits == 1 {
        let subject: String = subject.chars().take(52).collect();
        let subject = if subject.is_empty() { short } else { &subject };
        format!("0001-{subject}.patch")
    } else {
        format!("{commits}-patches-{short}.patch")
    })
}

pub fn format_patch(root: &Path, shas: &[String], base: Option<&str>) -> Result<Export, RpcError> {
    let tip = shas.first().ok_or_else(|| bad("no commits given"))?;
    for s in shas {
        check_rev("commit", s)?;
    }
    if shas.len() > MAX_COMMITS {
        return Err(bad(format!("more than {MAX_COMMITS} commits")));
    }
    let mut data = Vec::new();
    let commits = match base {
        Some(base) => {
            check_rev("base", base)?;
            if shas.len() != 1 {
                return Err(bad("a range has one tip"));
            }
            let range = format!("{base}..{tip}");
            let out = git::run_ok(
                git::read_cmd(root).args(["rev-list", "--count", "--no-merges", &range, "--"]),
                "rev-list",
            )?;
            let n: usize = String::from_utf8_lossy(&out.stdout)
                .trim()
                .parse()
                .unwrap_or(0);
            if n == 0 {
                return Err(bad("there are no commits to export"));
            }
            if n > MAX_COMMITS {
                return Err(bad(format!("more than {MAX_COMMITS} commits")));
            }
            data = git::run_ok(
                git::read_cmd(root).args(FORMAT_ARGS).arg(&range).arg("--"),
                "format-patch",
            )?
            .stdout;
            n as u32
        }
        None => {
            for s in shas {
                let id = git::run_ok(
                    git::read_cmd(root)
                        .args(["rev-parse", "--verify", "--end-of-options"])
                        .arg(format!("{s}^{{commit}}")),
                    "rev-parse",
                )?;
                let from = format!("From {} ", String::from_utf8_lossy(&id.stdout).trim());
                let out = git::run_ok(
                    git::read_cmd(root)
                        .args(FORMAT_ARGS)
                        .args(["-1", s.as_str(), "--"]),
                    "format-patch",
                )?;
                // For a merge or an empty commit git walks on to an older one, or (newer git)
                // writes a mail with no diff at all.
                if !out.stdout.starts_with(from.as_bytes()) || !has_diff(&out.stdout) {
                    return Err(bad(format!(
                        "{s} is a merge or empty commit: it has no patch"
                    )));
                }
                data.extend_from_slice(&out.stdout);
                if data.len() > MAX_PATCH {
                    return Err(too_big());
                }
            }
            shas.len() as u32
        }
    };
    if data.len() > MAX_PATCH {
        return Err(too_big());
    }
    Ok(Export {
        name: file_name(root, tip, commits)?,
        data: base64(&data),
        commits,
    })
}

fn apply_failed(out: &Output, git_dir: &Path) -> RpcError {
    // `am` that stopped leaves its state behind: the UI offers continue / skip / abort.
    if status::operation(git_dir).as_deref() == Some("am") {
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        return RpcError {
            code: ErrorCode::Conflict,
            message: format!("git am stopped\n{}", text.trim()),
        };
    }
    git::git_failed("apply", out)
}

pub fn apply_patch(
    root: &Path,
    git_dir: &Path,
    data: &str,
    mode: PatchMode,
) -> Result<Option<String>, RpcError> {
    // base64 grows by a third: refuse before decoding something huge
    if data.len() > MAX_PATCH / 3 * 4 + MAX_PATCH / 16 {
        return Err(too_big());
    }
    let patch = decode_base64(data)?;
    if patch.len() > MAX_PATCH {
        return Err(too_big());
    }
    if patch.iter().all(u8::is_ascii_whitespace) {
        return Err(bad("the patch is empty"));
    }
    let mut c = git::cmd(root);
    match mode {
        PatchMode::Am => {
            if let Some(op) = status::operation(git_dir) {
                return Err(bad(format!(
                    "a {op} is in progress; finish or abort it first"
                )));
            }
            // git reads a bare diff from stdin as mail, and leaves half a state behind
            if !ratatosk_protocol::is_mail_patch(&patch) {
                return Err(bad("the patch has no commit information (not mail format)"));
            }
            // so does a dirty index
            let clean = git::run(git::read_cmd(root).args(["diff", "--cached", "--quiet"]))?;
            if !clean.ok() {
                return Err(bad("there are staged changes; commit or stash them first"));
            }
            c.args(["am", "--3way"]);
        }
        PatchMode::Apply => {
            c.args(["apply", "--whitespace=nowarn", "-"]);
        }
    }
    let out = git::run_with_input(&mut c, Some(&patch))?;
    if !out.ok() {
        return Err(match mode {
            PatchMode::Am => apply_failed(&out, git_dir),
            PatchMode::Apply => git::git_failed("apply", &out),
        });
    }
    Ok(None)
}
