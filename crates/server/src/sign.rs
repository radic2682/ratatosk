//! Commit signing: the `sign` switch of `Commit`, a clear error when the key
//! cannot be used unattended, and signature checks for `CommitDetail`.

use std::path::Path;
use std::process::Command;

use ratatosk_protocol::{ErrorCode, RpcError, SignatureInfo, SignatureStatus};

use crate::git;

/// Adds the signing flag for `Commit.sign`.
pub fn commit_flag(c: &mut Command, sign: Option<bool>) {
    match sign {
        Some(true) => {
            c.arg("-S");
        }
        Some(false) => {
            c.arg("--no-gpg-sign");
        }
        None => {}
    }
}

/// Whether a commit with `sign` signs (the request or `commit.gpgSign`).
fn signs(root: &Path, sign: Option<bool>) -> bool {
    sign.unwrap_or_else(|| {
        git::run(git::read_cmd(root).args(["config", "--bool", "--get", "commit.gpgsign"]))
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "true")
    })
}

/// git's output when signing itself went wrong (not a hook or the commit).
pub fn looks_like_signing_failure(text: &str) -> bool {
    let t = text.to_lowercase();
    [
        "failed to sign",
        "gpg failed",
        "signing failed",
        "no secret key",
        "passphrase",
        "pinentry",
        "inappropriate ioctl",
        "couldn't load",
        "load key",
        "no private key",
        "signing key",
        "agent refused",
    ]
    .iter()
    .any(|s| t.contains(s))
}

/// Rewrites a failed commit's error when signing was the cause.
pub fn explain(root: &Path, sign: Option<bool>, e: RpcError) -> RpcError {
    if e.code != ErrorCode::GitFailed
        || !looks_like_signing_failure(&e.message)
        || !signs(root, sign)
    {
        return e;
    }
    let detail = e.message.split_once('\n').map(|x| x.1).unwrap_or("");
    RpcError {
        code: ErrorCode::GitFailed,
        message: format!(
            "signing failed: the signing key could not be used without a prompt (nothing can \
             be typed on the server). Unlock it in gpg-agent or ssh-agent on the server, or \
             commit without signing.\n{detail}"
        ),
    }
}

/// `%G?` → status.
pub fn status_of(code: &str) -> SignatureStatus {
    match code {
        "G" => SignatureStatus::Good,
        "U" => SignatureStatus::Untrusted,
        "B" => SignatureStatus::Bad,
        "X" | "Y" => SignatureStatus::Expired,
        "R" => SignatureStatus::Revoked,
        "E" => SignatureStatus::UnknownKey,
        _ => SignatureStatus::None,
    }
}

/// The signature of commit `sha`. `signed` says whether the commit object
/// carries a signature at all (no git run when it does not); None when the
/// check could not run.
pub fn signature(root: &Path, sha: &str, signed: bool) -> Option<SignatureInfo> {
    if !signed {
        return Some(SignatureInfo {
            status: SignatureStatus::None,
            signer: None,
            key: None,
        });
    }
    let out = git::run(git::read_cmd(root).args([
        "log",
        "-1",
        "--no-walk",
        "--format=%G?%x00%GS%x00%GK",
        sha,
        "--",
    ]))
    .ok()?;
    if !out.ok() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut f = text.trim_end_matches('\n').splitn(3, '\0');
    let code = f.next().unwrap_or("").trim();
    let opt = |s: Option<&str>| {
        s.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let signer = opt(f.next());
    let key = opt(f.next());
    let status = match status_of(code) {
        // a signature git cannot even read (ssh without allowed signers…)
        SignatureStatus::None => SignatureStatus::UnknownKey,
        s => s,
    };
    Some(SignatureInfo {
        status,
        signer,
        key,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_and_failures() {
        assert_eq!(status_of("G"), SignatureStatus::Good);
        assert_eq!(status_of("Y"), SignatureStatus::Expired);
        assert_eq!(status_of("E"), SignatureStatus::UnknownKey);
        assert_eq!(status_of("N"), SignatureStatus::None);
        assert!(looks_like_signing_failure(
            "git commit failed\nerror: gpg failed to sign the data\nfatal: failed to write commit object"
        ));
        assert!(looks_like_signing_failure(
            "Load key \"/k\": incorrect passphrase supplied to decrypt private key"
        ));
        assert!(!looks_like_signing_failure("pre-commit hook said no"));
    }
}
