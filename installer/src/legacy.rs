//! The app's former name, Strata: after Ratatosk is installed, the old install is removed with its
//! own quiet uninstaller. Settings in %APPDATA% / %LOCALAPPDATA%\dev.strata.app stay: the app
//! copies them on its first start (app/src-tauri/src/legacy.rs).

use std::path::{Path, PathBuf};

pub const LEGACY_UNINSTALL_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Strata";
/// Tauri's NSIS script keeps the install folder in `Software\Strata\Strata`; the whole vendor key
/// goes once the old install is gone.
pub const LEGACY_VENDOR_KEY: &str = r"Software\Strata";
pub const LEGACY_PRODUCT_KEY: &str = r"Software\Strata\Strata";
pub const LEGACY_MAIN_BINARY: &str = "strata-app.exe";
pub const LEGACY_DESKTOP_LINK: &str = "Strata.lnk";

/// How to run the old uninstaller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyUninstall {
    pub program: PathBuf,
    /// Raw arguments (`_?=` must stay last and unquoted).
    pub args: Vec<String>,
    /// The old install folder (the uninstaller's folder).
    pub dir: PathBuf,
    /// An NSIS uninstaller run in place with `_?=`: it cannot delete itself, so we do afterwards.
    pub in_place: bool,
}

/// Splits a stored command line: a quoted or bare program, then the rest (trimmed).
pub fn split_command(line: &str) -> Option<(PathBuf, String)> {
    let line = line.trim();
    let (program, rest) = if let Some(quoted) = line.strip_prefix('"') {
        let end = quoted.find('"')?;
        (&quoted[..end], &quoted[end + 1..])
    } else {
        match line.find(char::is_whitespace) {
            Some(at) => (&line[..at], &line[at..]),
            None => (line, ""),
        }
    };
    let program = program.trim();
    (!program.is_empty()).then(|| (PathBuf::from(program), rest.trim().to_string()))
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        p.to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    norm(a) == norm(b)
}

/// The command to run quietly: QuietUninstallString, or else an UninstallString that is an NSIS
/// `uninstall.exe` (which [`plan`] runs with `/S`). Any other UninstallString would show a window.
pub fn quiet_command(quiet: Option<String>, uninstall: Option<String>) -> Option<String> {
    quiet.filter(|q| !q.trim().is_empty()).or_else(|| {
        uninstall.filter(|u| {
            split_command(u).is_some_and(|(p, _)| {
                p.file_name()
                    .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("uninstall.exe"))
            })
        })
    })
}

/// The old uninstaller from its QuietUninstallString. `None` when there is none, or when it
/// lives in `new_dir` (Ratatosk installed over the old folder: running it would remove Ratatosk).
pub fn plan(quiet: Option<&str>, new_dir: &Path) -> Option<LegacyUninstall> {
    let (program, rest) = split_command(quiet?)?;
    let dir = program.parent()?.to_path_buf();
    if dir.as_os_str().is_empty() || same_dir(&dir, new_dir) {
        return None;
    }
    let in_place = program
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("uninstall.exe"));
    let mut args: Vec<String> = rest.split_whitespace().map(str::to_string).collect();
    if in_place {
        if !args.iter().any(|a| a.eq_ignore_ascii_case("/S")) {
            args.insert(0, "/S".into());
        }
        args.retain(|a| !a.starts_with("_?="));
        args.push(format!("_?={}", dir.display()));
    }
    Some(LegacyUninstall {
        program,
        args,
        dir,
        in_place,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_quoted_and_bare_commands() {
        assert_eq!(
            split_command(r#""C:\Users\u\AppData\Local\Strata\uninstall.exe" /S"#),
            Some((
                PathBuf::from(r"C:\Users\u\AppData\Local\Strata\uninstall.exe"),
                "/S".into()
            ))
        );
        assert_eq!(
            split_command(r"D:\Strata\uninstall.exe   /S "),
            Some((PathBuf::from(r"D:\Strata\uninstall.exe"), "/S".into()))
        );
        assert_eq!(
            split_command(r"D:\x.exe"),
            Some((PathBuf::from(r"D:\x.exe"), String::new()))
        );
        assert_eq!(split_command(r#""unterminated"#), None);
        assert_eq!(split_command("   "), None);
    }

    #[test]
    fn nsis_uninstaller_runs_in_place_so_setup_can_wait() {
        let new_dir = Path::new(r"C:\Users\u\AppData\Local\Ratatosk");
        let p = plan(
            Some(r#""C:\Users\u\AppData\Local\Strata\uninstall.exe" /S"#),
            new_dir,
        )
        .unwrap();
        assert!(p.in_place);
        assert_eq!(p.dir, PathBuf::from(r"C:\Users\u\AppData\Local\Strata"));
        assert_eq!(p.args, vec!["/S", r"_?=C:\Users\u\AppData\Local\Strata"]);
        // Quiet even when the stored line forgot /S.
        let p = plan(Some(r"E:\Apps\Strata\Uninstall.exe"), new_dir).unwrap();
        assert_eq!(p.args, vec!["/S", r"_?=E:\Apps\Strata"]);
    }

    #[test]
    fn other_uninstallers_run_as_stored() {
        let p = plan(
            Some(r#""E:\Tools\Strata\remove.exe" --quiet"#),
            Path::new(r"C:\R"),
        )
        .unwrap();
        assert!(!p.in_place);
        assert_eq!(p.args, vec!["--quiet"]);
    }

    #[test]
    fn falls_back_to_an_nsis_uninstall_string() {
        let s = |v: &str| Some(v.to_string());
        // What Strata 0.2.0 actually registered: no QuietUninstallString.
        let old = s(r#""C:\Apps\Strata\uninstall.exe""#);
        assert_eq!(quiet_command(None, old.clone()), old);
        assert_eq!(quiet_command(s("  "), old.clone()), old);
        assert_eq!(
            quiet_command(s(r#""C:\x\u.exe" /S"#), old),
            s(r#""C:\x\u.exe" /S"#)
        );
        // Not an NSIS uninstaller: it would open a window, so nothing runs.
        assert_eq!(
            quiet_command(None, s(r#""C:\x\uninstall-ui.exe" --uninstall"#)),
            None
        );
        assert_eq!(quiet_command(None, None), None);
        let p = plan(
            quiet_command(None, s(r#""C:\Apps\Strata\uninstall.exe""#)).as_deref(),
            Path::new(r"C:\Apps\Ratatosk"),
        )
        .unwrap();
        assert_eq!(
            p.args,
            vec!["/S".to_string(), r"_?=C:\Apps\Strata".to_string()]
        );
    }

    #[test]
    fn never_runs_an_uninstaller_in_the_new_folder() {
        assert_eq!(
            plan(
                Some(r#""D:\Apps\Shared\uninstall.exe" /S"#),
                Path::new(r"d:\apps\shared\")
            ),
            None
        );
        assert_eq!(plan(None, Path::new(r"C:\R")), None);
        assert_eq!(plan(Some("uninstall.exe /S"), Path::new(r"C:\R")), None);
    }
}
