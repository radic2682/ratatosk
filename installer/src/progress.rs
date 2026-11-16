//! Install progress. NSIS in `/S` mode reports nothing, so progress is the share of the expected
//! bytes (file list made at build time) that have been written into the install folder since NSIS
//! started. "Since" matters for updates: the old files are already there with similar sizes. NSIS
//! resets a file's write time to the source's, so the probe uses the NTFS change time instead.
//! The bar stops at 95% until NSIS exits with 0.

use crate::payload::FileSpec;

/// What the probe found for one file: its current size and change time (FILETIME ticks).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Probe {
    pub size: u64,
    pub changed: u64,
}

pub const CAP: u8 = 95;

/// Bytes written so far, as a share of the expected total (0.0 to 1.0).
pub fn written_fraction(
    files: &[FileSpec],
    since: u64,
    mut probe: impl FnMut(&str) -> Option<Probe>,
) -> f64 {
    let total: u64 = files.iter().map(|f| f.size).sum();
    if total == 0 {
        return 0.0;
    }
    let done: u64 = files
        .iter()
        .map(|f| match probe(&f.path) {
            Some(p) if p.changed >= since => p.size.min(f.size),
            _ => 0,
        })
        .sum();
    done as f64 / total as f64
}

/// Percent to show: never above CAP before NSIS finished, 100 after.
pub fn percent(fraction: f64, finished: bool) -> u8 {
    if finished {
        return 100;
    }
    let p = (fraction.clamp(0.0, 1.0) * 100.0).floor() as u8;
    p.min(CAP)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files() -> Vec<FileSpec> {
        vec![
            FileSpec {
                path: "ratatosk-app.exe".into(),
                size: 800,
            },
            FileSpec {
                path: "server\\x86_64\\ratatosk".into(),
                size: 200,
            },
        ]
    }

    #[test]
    fn counts_only_files_changed_since_start() {
        let f = written_fraction(&files(), 100, |p| match p {
            "ratatosk-app.exe" => Some(Probe {
                size: 400,
                changed: 150,
            }),
            _ => Some(Probe {
                size: 200,
                changed: 50,
            }), // old file from the previous version
        });
        assert!((f - 0.4).abs() < 1e-9);
    }

    #[test]
    fn missing_files_count_zero_and_sizes_are_capped() {
        let f = written_fraction(&files(), 0, |p| match p {
            "ratatosk-app.exe" => Some(Probe {
                size: 5000,
                changed: 1,
            }),
            _ => None,
        });
        assert!((f - 0.8).abs() < 1e-9);
        assert_eq!(written_fraction(&[], 0, |_| None), 0.0);
    }

    #[test]
    fn percent_waits_at_95_until_exit() {
        assert_eq!(percent(0.5, false), 50);
        assert_eq!(percent(1.0, false), 95);
        assert_eq!(percent(-1.0, false), 0);
        assert_eq!(percent(0.2, true), 100);
    }
}
