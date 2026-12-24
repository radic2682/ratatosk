//! `git status --porcelain=v2 -z` and `git diff --numstat -z` parsing.

use std::collections::HashMap;
use std::path::Path;

use ratatosk_protocol::{ChangeKind, FileChange, RpcError, Status};

use crate::{git, submodule};

/// Parsed `--porcelain=v2 --branch -z` output, before line counts are added.
#[derive(Debug, Default, PartialEq)]
pub struct Porcelain {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<FileChange>,
    pub unstaged: Vec<FileChange>,
}

fn kind_of(c: u8) -> Option<ChangeKind> {
    Some(match c {
        b'M' => ChangeKind::Modified,
        b'T' => ChangeKind::TypeChanged,
        b'A' => ChangeKind::Added,
        b'D' => ChangeKind::Deleted,
        b'R' => ChangeKind::Renamed,
        b'C' => ChangeKind::Copied,
        b'U' => ChangeKind::Conflicted,
        _ => return None,
    })
}

fn lossy(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

fn change(path: &[u8], old: Option<&[u8]>, kind: ChangeKind) -> FileChange {
    FileChange {
        path: lossy(path),
        old_path: old.map(lossy),
        kind,
        added: None,
        removed: None,
        lfs: false,
        submodule: None,
    }
}

/// Marks a submodule path with the state of its `sub` field.
fn with_sub(mut f: FileChange, sub: &[u8]) -> FileChange {
    f.submodule = submodule::porcelain_state(sub);
    f
}

/// Splits off the first `n` space-separated fields; the rest (a path, which may
/// itself contain spaces) is returned whole.
fn fields(rec: &[u8], n: usize) -> Option<(Vec<&[u8]>, &[u8])> {
    let mut out = Vec::with_capacity(n);
    let mut rest = rec;
    for _ in 0..n {
        let sp = rest.iter().position(|&b| b == b' ')?;
        out.push(&rest[..sp]);
        rest = &rest[sp + 1..];
    }
    Some((out, rest))
}

pub fn parse_porcelain(data: &[u8]) -> Porcelain {
    let mut st = Porcelain::default();
    let mut recs = data.split(|&b| b == 0);
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        match rec[0] {
            b'#' => {
                let line = String::from_utf8_lossy(rec);
                if let Some(v) = line.strip_prefix("# branch.head ") {
                    st.branch = (v != "(detached)").then(|| v.to_string());
                } else if let Some(v) = line.strip_prefix("# branch.upstream ") {
                    st.upstream = Some(v.to_string());
                } else if let Some(v) = line.strip_prefix("# branch.ab ") {
                    for part in v.split(' ') {
                        if let Some(a) = part.strip_prefix('+') {
                            st.ahead = a.parse().unwrap_or(0);
                        } else if let Some(b) = part.strip_prefix('-') {
                            st.behind = b.parse().unwrap_or(0);
                        }
                    }
                }
            }
            b'1' => {
                // 1 XY sub mH mI mW hH hI path
                let Some((f, path)) = fields(rec, 8) else {
                    continue;
                };
                let xy = f[1];
                if xy.len() != 2 {
                    continue;
                }
                if let Some(k) = kind_of(xy[0]) {
                    st.staged.push(with_sub(change(path, None, k), f[2]));
                }
                if let Some(k) = kind_of(xy[1]) {
                    st.unstaged.push(with_sub(change(path, None, k), f[2]));
                }
            }
            b'2' => {
                // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
                let Some((f, path)) = fields(rec, 9) else {
                    continue;
                };
                let orig = recs.next().unwrap_or_default();
                let xy = f[1];
                if xy.len() != 2 {
                    continue;
                }
                let moved = |c: u8| matches!(c, b'R' | b'C');
                if let Some(k) = kind_of(xy[0]) {
                    st.staged.push(with_sub(
                        change(path, moved(xy[0]).then_some(orig), k),
                        f[2],
                    ));
                }
                if let Some(k) = kind_of(xy[1]) {
                    st.unstaged.push(with_sub(
                        change(path, moved(xy[1]).then_some(orig), k),
                        f[2],
                    ));
                }
            }
            b'u' => {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path
                let Some((f, path)) = fields(rec, 10) else {
                    continue;
                };
                st.unstaged
                    .push(with_sub(change(path, None, ChangeKind::Conflicted), f[2]));
            }
            b'?' if rec.len() > 2 => {
                st.unstaged
                    .push(change(&rec[2..], None, ChangeKind::Untracked));
            }
            _ => {} // '!' ignored entries are not requested
        }
    }
    st
}

/// `git diff --numstat -z` → path → (added, removed); `None` counts for binary.
pub fn parse_numstat(data: &[u8]) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let mut map = HashMap::new();
    let mut recs = data.split(|&b| b == 0);
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        let mut parts = rec.splitn(3, |&b| b == b'\t');
        let (Some(a), Some(r), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let num = |b: &[u8]| {
            std::str::from_utf8(b)
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
        };
        let path = if path.is_empty() {
            // rename/copy: the old and new paths follow as separate records
            let _old = recs.next();
            recs.next().unwrap_or_default()
        } else {
            path
        };
        map.insert(lossy(path), (num(a), num(r)));
    }
    map
}

/// Lines in an untracked file, or `None` when it looks binary or is too big to
/// be worth reading for a counter.
fn count_lines(path: &Path) -> Option<u32> {
    const MAX: u64 = 4 * 1024 * 1024;
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX {
        return None;
    }
    let data = std::fs::read(path).ok()?;
    if data[..data.len().min(8000)].contains(&0) {
        return None;
    }
    let n = data.iter().filter(|&&b| b == b'\n').count();
    let partial = !data.is_empty() && *data.last().unwrap() != b'\n';
    Some((n + partial as usize) as u32)
}

/// In-progress operation, judged by the marker files git leaves in the git dir.
pub fn operation(git_dir: &Path) -> Option<String> {
    let has = |p: &str| git_dir.join(p).exists();
    let op = if has("rebase-merge") || has("rebase-apply/rebasing") {
        "rebase"
    } else if has("rebase-apply/applying") {
        "am"
    } else if has("rebase-apply") {
        "rebase"
    } else if has("MERGE_HEAD") {
        "merge"
    } else if has("CHERRY_PICK_HEAD") {
        "cherry-pick"
    } else if has("REVERT_HEAD") {
        "revert"
    } else if has("BISECT_LOG") {
        "bisect"
    } else {
        return None;
    };
    Some(op.to_string())
}

/// A `merge --squash` not committed yet: git keeps its message until the commit (or a reset).
pub fn squash_pending(git_dir: &Path) -> bool {
    operation(git_dir).is_none() && git_dir.join("SQUASH_MSG").exists()
}

/// Entries per status list sent at most.
pub const MAX_ENTRIES: usize = 100_000;

/// How many untracked files get their lines counted; beyond this the UI just
/// shows them without numbers.
const MAX_COUNTED_UNTRACKED: usize = 500;

pub fn status(root: &Path, git_dir: &Path) -> Result<Status, RpcError> {
    // The three commands are independent: run them side by side. On big
    // trees the line counts take as long as the status itself.
    let count = |cached: bool| {
        let root = root.to_path_buf();
        std::thread::spawn(move || {
            let mut c = git::read_cmd(&root);
            if cached {
                c.args(["diff", "--cached", "--numstat", "-z", "--no-ext-diff", "-M"]);
            } else {
                c.args(["diff", "--numstat", "-z", "--no-ext-diff", "--no-renames"]);
            }
            git::run(&mut c)
        })
    };
    let (staged_counts, unstaged_counts) = (count(true), count(false));
    let out = git::run_ok(
        git::read_cmd(root).args([
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=all",
        ]),
        "status",
    );
    let staged = staged_counts
        .join()
        .map_err(|_| git::internal("numstat thread panicked"))??;
    let unstaged = unstaged_counts
        .join()
        .map_err(|_| git::internal("numstat thread panicked"))??;
    let mut p = parse_porcelain(&out?.stdout);

    // Counts are decoration; a failure here (e.g. no HEAD yet) must not hide the status.
    let staged = if staged.ok() {
        parse_numstat(&staged.stdout)
    } else {
        HashMap::new()
    };
    let unstaged = if unstaged.ok() {
        parse_numstat(&unstaged.stdout)
    } else {
        HashMap::new()
    };

    for f in &mut p.staged {
        if let Some(&(a, r)) = staged.get(&f.path) {
            (f.added, f.removed) = (a, r);
        }
    }
    let mut counted = 0;
    for f in &mut p.unstaged {
        if f.kind == ChangeKind::Untracked {
            if counted < MAX_COUNTED_UNTRACKED {
                counted += 1;
                if let Some(n) = count_lines(&root.join(&f.path)) {
                    (f.added, f.removed) = (Some(n), Some(0));
                }
            }
        } else if let Some(&(a, r)) = unstaged.get(&f.path) {
            (f.added, f.removed) = (a, r);
        }
    }

    // No protocol flag for a cut list; this only keeps a pathological tree
    // (a million untracked files) from producing an unsendable frame.
    for list in [&mut p.staged, &mut p.unstaged] {
        if list.len() > MAX_ENTRIES {
            crate::log!(
                "status list cut from {} to {MAX_ENTRIES} entries",
                list.len()
            );
            list.truncate(MAX_ENTRIES);
        }
    }
    Ok(Status {
        branch: p.branch,
        upstream: p.upstream,
        ahead: p.ahead,
        behind: p.behind,
        staged: p.staged,
        unstaged: p.unstaged,
        operation: operation(git_dir),
        squash: squash_pending(git_dir),
        bisect: crate::bisect::state(root, git_dir).map(Box::new),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatosk_protocol::SubmoduleStatus;

    #[test]
    fn porcelain_v2_all_record_kinds() {
        let mut data = Vec::new();
        for rec in [
            &b"# branch.oid 1234567890abcdef1234567890abcdef12345678"[..],
            b"# branch.head main",
            b"# branch.upstream origin/main",
            b"# branch.ab +2 -5",
            b"1 M. N... 100644 100644 100644 aaaa bbbb staged only.txt",
            b"1 .M N... 100644 100644 100644 aaaa aaaa src/\xed\x95\x9c\xea\xb8\x80 file.rs",
            b"1 MM N... 100644 100644 100644 aaaa bbbb both.txt",
            b"1 A. N... 000000 100644 100644 0000 bbbb new.txt",
            b"1 .D N... 100644 100644 000000 aaaa aaaa gone.txt",
            b"2 R. N... 100644 100644 100644 aaaa aaaa R100 new name.txt",
            b"old name.txt",
            b"u UU N... 100644 100644 100644 100644 a b c conflict here.txt",
            b"? untracked dir/with space.txt",
        ] {
            data.extend_from_slice(rec);
            data.push(0);
        }
        let p = parse_porcelain(&data);
        assert_eq!(p.branch.as_deref(), Some("main"));
        assert_eq!(p.upstream.as_deref(), Some("origin/main"));
        assert_eq!((p.ahead, p.behind), (2, 5));
        let s: Vec<(&str, Option<&str>, ChangeKind)> = p
            .staged
            .iter()
            .map(|f| (f.path.as_str(), f.old_path.as_deref(), f.kind))
            .collect();
        assert_eq!(
            s,
            vec![
                ("staged only.txt", None, ChangeKind::Modified),
                ("both.txt", None, ChangeKind::Modified),
                ("new.txt", None, ChangeKind::Added),
                ("new name.txt", Some("old name.txt"), ChangeKind::Renamed),
            ]
        );
        let u: Vec<(&str, ChangeKind)> = p
            .unstaged
            .iter()
            .map(|f| (f.path.as_str(), f.kind))
            .collect();
        assert_eq!(
            u,
            vec![
                ("src/한글 file.rs", ChangeKind::Modified),
                ("both.txt", ChangeKind::Modified),
                ("gone.txt", ChangeKind::Deleted),
                ("conflict here.txt", ChangeKind::Conflicted),
                ("untracked dir/with space.txt", ChangeKind::Untracked),
            ]
        );
    }

    #[test]
    fn porcelain_marks_submodules() {
        let data = b"1 .M S.M. 160000 160000 160000 aaaa aaaa lib/dirty\x001 M. SC.. 160000 160000 160000 aaaa bbbb lib/moved\x001 .M N... 100644 100644 100644 aaaa aaaa plain.txt\0";
        let p = parse_porcelain(data);
        let u: Vec<(&str, Option<SubmoduleStatus>)> = p
            .unstaged
            .iter()
            .map(|f| (f.path.as_str(), f.submodule))
            .collect();
        assert_eq!(
            u,
            vec![
                ("lib/dirty", Some(SubmoduleStatus::Modified)),
                ("plain.txt", None)
            ]
        );
        assert_eq!(p.staged[0].submodule, Some(SubmoduleStatus::OutOfDate));
    }

    #[test]
    fn porcelain_detached_and_no_upstream() {
        let p = parse_porcelain(b"# branch.oid abc\0# branch.head (detached)\0");
        assert_eq!(p.branch, None);
        assert_eq!(p.upstream, None);
        assert_eq!((p.ahead, p.behind), (0, 0));
    }

    #[test]
    fn numstat_plain_binary_and_rename() {
        let data = b"3\t1\tsrc/a b.rs\0-\t-\timg.png\x000\t0\t\0old \xed\x95\x9c.txt\0new \xed\x95\x9c.txt\0";
        let m = parse_numstat(data);
        assert_eq!(m["src/a b.rs"], (Some(3), Some(1)));
        assert_eq!(m["img.png"], (None, None));
        assert_eq!(m["new 한.txt"], (Some(0), Some(0)));
        assert!(!m.contains_key("old 한.txt"));
    }

    #[test]
    fn count_lines_handles_partial_last_line_and_binary() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        std::fs::write(&a, "x\ny\nz").unwrap();
        assert_eq!(count_lines(&a), Some(3));
        std::fs::write(&a, "x\n").unwrap();
        assert_eq!(count_lines(&a), Some(1));
        std::fs::write(&a, "").unwrap();
        assert_eq!(count_lines(&a), Some(0));
        std::fs::write(&a, b"\x00\x01").unwrap();
        assert_eq!(count_lines(&a), None);
    }
}
