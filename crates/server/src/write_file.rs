//! `WriteFile`: saves a work-tree file (the merge editor's result) without
//! ever leaving the work tree.
//!
//! Every directory on the way is checked with `symlink_metadata`, so a
//! symlinked directory (or the file itself being a symlink) is refused rather
//! than followed; `.git` is off limits. The new content goes to a temporary
//! file next to the target, gets the old file's permissions, and replaces
//! the target by rename, so a reader never sees half a file.

use std::path::Path;

use ratatosk_protocol::{ErrorCode, RpcError};

use crate::diff::check_rel_path;
use crate::{fsops, git};

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// Standard base64; whitespace is skipped and padding is optional.
pub fn decode_base64(s: &str) -> Result<Vec<u8>, RpcError> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0;
    let mut ended = false;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                ended = true;
                continue;
            }
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return Err(bad("content is not valid base64")),
        };
        if ended {
            return Err(bad("content is not valid base64 (data after padding)"));
        }
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    if bits >= 6 {
        return Err(bad("content is not valid base64 (cut short)"));
    }
    Ok(out)
}

fn io(path: &str, e: std::io::Error) -> RpcError {
    git::internal(format!("cannot write {path}\n{e}"))
}

pub fn write_file(
    root: &Path,
    path: &str,
    content_base64: &str,
    stage: bool,
) -> Result<Option<String>, RpcError> {
    check_rel_path(path)?;
    let parts: Vec<&str> = path
        .split(['/', '\\'])
        .filter(|c| !c.is_empty() && *c != ".")
        .collect();
    if parts.iter().any(|c| c.eq_ignore_ascii_case(".git")) {
        return Err(bad(format!("{path} is inside .git")));
    }
    let Some((name, dirs)) = parts.split_last() else {
        return Err(bad("no file name"));
    };
    let data = decode_base64(content_base64)?;
    let real_root = fsops::canonical(root)
        .map_err(|e| git::internal(format!("cannot resolve the work tree\n{e}")))?;

    let mut dir = real_root.clone();
    for d in dirs {
        dir.push(d);
        match std::fs::symlink_metadata(&dir) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(bad(format!("{path}: {d} is a symbolic link")));
            }
            Ok(m) if !m.is_dir() => return Err(bad(format!("{path}: {d} is not a directory"))),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&dir).map_err(|e| io(path, e))?;
            }
            Err(e) => return Err(io(path, e)),
        }
    }
    // belt and braces against a directory swapped in meanwhile
    let real_dir = fsops::canonical(&dir).map_err(|e| io(path, e))?;
    if !real_dir.starts_with(&real_root) {
        return Err(bad(format!("{path} points outside the repository")));
    }
    let target = real_dir.join(name);
    let perms = match std::fs::symlink_metadata(&target) {
        Ok(m) if m.file_type().is_symlink() => {
            return Err(bad(format!("{path} is a symbolic link")));
        }
        Ok(m) if !m.is_file() => return Err(bad(format!("{path} is not a file"))),
        Ok(m) => Some(m.permissions()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(io(path, e)),
    };
    let tmp = real_dir.join(format!(".{name}.ratatosk-{}.tmp", std::process::id()));
    let written = (|| {
        std::fs::write(&tmp, &data)?;
        if let Some(p) = perms {
            std::fs::set_permissions(&tmp, p)?;
        }
        std::fs::rename(&tmp, &target)
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(io(path, e));
    }
    if stage {
        git::run_ok(
            git::cmd(root).args(["add", "--"]).arg(git::lit(path)),
            "add",
        )?;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decodes() {
        for (o, i) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foobar", "Zm9vYmFy"),
            ("foobar", "Zm9v\nYmFy"),
            ("fo", "Zm8"),
        ] {
            assert_eq!(decode_base64(i).unwrap(), o.as_bytes(), "{i}");
        }
        assert_eq!(decode_base64("//4A").unwrap(), [0xff, 0xfe, 0x00]);
        assert!(decode_base64("Zm9v!").is_err());
        assert!(decode_base64("Zg==Zg").is_err());
        assert!(decode_base64("Z").is_err());
        // round trip with the encoder used for blobs
        let data: Vec<u8> = (0..=255).collect();
        assert_eq!(decode_base64(&crate::inspect::base64(&data)).unwrap(), data);
    }

    #[test]
    fn writes_inside_and_refuses_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let enc = crate::inspect::base64;
        write_file(root, "a/b/new.txt", &enc(b"hi\n"), false).unwrap();
        assert_eq!(std::fs::read(root.join("a/b/new.txt")).unwrap(), b"hi\n");
        write_file(root, "a/b/new.txt", &enc(b"again"), false).unwrap();
        assert_eq!(std::fs::read(root.join("a/b/new.txt")).unwrap(), b"again");
        for p in ["../x", ".git/config", "a/.GIT/x", "/abs"] {
            assert!(write_file(root, p, &enc(b"x"), false).is_err(), "{p}");
        }
        assert!(write_file(root, "a/b", &enc(b"x"), false).is_err(), "dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
            assert!(write_file(root, "link/x", &enc(b"x"), false).is_err());
            std::os::unix::fs::symlink("a/b/new.txt", root.join("ln")).unwrap();
            assert!(write_file(root, "ln", &enc(b"x"), false).is_err());
            assert!(std::fs::read_dir(outside.path()).unwrap().next().is_none());
            let script = root.join("run.sh");
            std::fs::write(&script, "old").unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o751)).unwrap();
            write_file(root, "run.sh", &enc(b"new"), false).unwrap();
            let mode = std::fs::metadata(&script).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o751);
        }
    }
}
