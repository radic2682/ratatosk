//! Home directory and single-level directory listing for the repo picker.

use std::path::{Path, PathBuf};

use ratatosk_protocol::{DirEntry, ErrorCode, RpcError};

/// Entries listed per directory at most.
const MAX_ENTRIES: usize = 100_000;

pub fn home_dir() -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// `~` and `~/x` expand to the home directory.
pub fn expand(path: &str) -> Result<PathBuf, RpcError> {
    let path = path.trim();
    let rest = if path == "~" {
        Some("")
    } else {
        path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"))
    };
    match rest {
        Some(rest) => {
            let home = home_dir().ok_or_else(|| RpcError {
                code: ErrorCode::NotFound,
                message: "HOME is not set".into(),
            })?;
            Ok(if rest.is_empty() {
                home
            } else {
                home.join(rest)
            })
        }
        None if path.is_empty() => Err(RpcError {
            code: ErrorCode::BadRequest,
            message: "empty path".into(),
        }),
        // "C:" alone means "the current directory of drive C"; the picker means its root
        None if cfg!(windows) && is_bare_drive(path) => Ok(PathBuf::from(format!("{path}\\"))),
        None => Ok(PathBuf::from(path)),
    }
}

/// `C:` (a drive letter and a colon, nothing after).
fn is_bare_drive(path: &str) -> bool {
    let b = path.as_bytes();
    b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// The path that lists the drives on Windows (the level above every drive root).
pub const DRIVES: &str = "\\";

/// Letters of the drives that exist, as `C:`, `D:`.
#[cfg(windows)]
fn drive_names() -> Vec<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLogicalDrives() -> u32;
    }
    // SAFETY: a plain Win32 call without arguments.
    let mask = unsafe { GetLogicalDrives() };
    (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| format!("{}:", (b'A' + i) as char))
        .collect()
}

#[cfg(not(windows))]
fn drive_names() -> Vec<String> {
    Vec::new()
}

pub fn display(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// A directory with `.git` (file or directory), or a bare repository.
pub fn is_repo(dir: &Path) -> bool {
    if dir.join(".git").exists() {
        return true;
    }
    dir.extension().is_some_and(|e| e == "git")
        && dir.join("HEAD").is_file()
        && dir.join("objects").is_dir()
        && dir.join("refs").is_dir()
}

fn io_error(path: &Path, e: std::io::Error) -> RpcError {
    let code = match e.kind() {
        std::io::ErrorKind::NotFound => ErrorCode::NotFound,
        _ => ErrorCode::BadRequest,
    };
    RpcError {
        code,
        message: format!("cannot open directory\n{}: {e}", display(path)),
    }
}

pub fn list_dir(path: &str) -> Result<(String, Vec<DirEntry>), RpcError> {
    if cfg!(windows) && path.trim() == DRIVES {
        let entries = drive_names()
            .into_iter()
            .map(|name| DirEntry {
                name,
                is_dir: true,
                is_repo: false,
            })
            .collect();
        return Ok((DRIVES.to_string(), entries));
    }
    let p = expand(path)?;
    let p = std::fs::canonicalize(&p).map_err(|e| io_error(&p, e))?;
    let rd = std::fs::read_dir(&p).map_err(|e| io_error(&p, e))?;
    let mut entries: Vec<DirEntry> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let full = e.path();
        // follows symlinks: a link to a directory is browsable
        let is_dir = std::fs::metadata(&full)
            .map(|m| m.is_dir())
            .unwrap_or(false);
        let is_repo = is_dir && is_repo(&full);
        entries.push(DirEntry {
            name,
            is_dir,
            is_repo,
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    // Keeps a directory with millions of entries inside one frame.
    entries.truncate(MAX_ENTRIES);
    Ok((display(strip_verbatim(&p)), entries))
}

/// `canonicalize` without the Windows verbatim prefix.
pub fn canonical(p: &Path) -> std::io::Result<std::path::PathBuf> {
    std::fs::canonicalize(p).map(|c| strip_verbatim(&c).to_path_buf())
}

/// `canonicalize` on Windows yields `\\?\C:\...`; show the familiar form.
fn strip_verbatim(p: &Path) -> &Path {
    #[cfg(windows)]
    {
        if let Some(s) = p.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if rest.as_bytes().get(1) == Some(&b':') {
                    return Path::new(rest);
                }
            }
        }
    }
    p
}

/// Home plus repositories one level below it and a few conventional source
/// directories that exist.
pub fn home() -> Result<(String, Vec<String>), RpcError> {
    let home = home_dir().ok_or_else(|| RpcError {
        code: ErrorCode::NotFound,
        message: "HOME is not set".into(),
    })?;
    let mut suggestions: Vec<String> = Vec::new();
    let mut names: Vec<PathBuf> = [
        "src",
        "code",
        "projects",
        "work",
        "repos",
        "git",
        "dev",
        "workspace",
    ]
    .iter()
    .map(PathBuf::from)
    .collect();
    if cfg!(windows) {
        // Visual Studio's and GitHub Desktop's default clone folders
        names.push(Path::new("source").join("repos"));
        names.push(Path::new("Documents").join("GitHub"));
    }
    for name in names {
        let d = home.join(name);
        if d.is_dir() {
            suggestions.push(display(&d));
        }
    }
    if let Ok(rd) = std::fs::read_dir(&home) {
        let mut repos: Vec<String> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir() && is_repo(p))
            .map(|p| display(&p))
            .collect();
        repos.sort();
        repos.truncate(30);
        suggestions.extend(repos);
    }
    Ok((display(&home), suggestions))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_dirs_first_and_marks_repos() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("b-repo/.git")).unwrap();
        std::fs::create_dir_all(root.join("A-plain")).unwrap();
        std::fs::create_dir_all(root.join("bare.git/objects")).unwrap();
        std::fs::create_dir_all(root.join("bare.git/refs")).unwrap();
        std::fs::write(root.join("bare.git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(root.join("a-file.txt"), "x").unwrap();
        std::fs::write(root.join(".hidden"), "x").unwrap();
        let (path, entries) = list_dir(&display(root)).unwrap();
        assert!(!path.is_empty());
        let got: Vec<(&str, bool, bool)> = entries
            .iter()
            .map(|e| (e.name.as_str(), e.is_dir, e.is_repo))
            .collect();
        assert_eq!(
            got,
            vec![
                ("A-plain", true, false),
                ("b-repo", true, true),
                ("bare.git", true, true),
                (".hidden", false, false),
                ("a-file.txt", false, false),
            ]
        );
    }

    #[test]
    fn missing_dir_is_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let err = list_dir(&display(&dir.path().join("nope"))).unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    #[test]
    fn bare_drive_is_recognized() {
        assert!(is_bare_drive("C:"));
        assert!(is_bare_drive("d:"));
        assert!(!is_bare_drive("C:\\"));
        assert!(!is_bare_drive("CC:"));
        assert!(!is_bare_drive("1:"));
    }

    #[cfg(windows)]
    #[test]
    fn drives_are_listed_above_the_roots() {
        let (path, entries) = list_dir(DRIVES).unwrap();
        assert_eq!(path, DRIVES);
        assert!(!entries.is_empty());
        assert!(entries.iter().all(|e| e.is_dir && e.name.ends_with(':')));
        // a bare drive letter lists the drive's root, not a per-drive working directory
        let c = entries[0].name.clone();
        let (root, _) = list_dir(&c).unwrap();
        assert_eq!(root, format!("{c}\\"));
    }

    #[test]
    fn tilde_expands() {
        if let Some(h) = home_dir() {
            assert_eq!(expand("~").unwrap(), h);
            assert_eq!(expand("~/x").unwrap(), h.join("x"));
        }
        assert_eq!(expand("/abs").unwrap(), PathBuf::from("/abs"));
        assert!(expand("  ").is_err());
    }
}
