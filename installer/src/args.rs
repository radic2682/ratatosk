//! Command line: the NSIS flags the updater and admins pass, plus our own uninstall flags.
//!
//! The Tauri updater (installMode "passive") runs the downloaded setup as
//! `/P /UPDATE /R /ARGS <app args…>`; `/ARGS` swallows everything after it. NSIS wants `/D=` last
//! and unquoted, so a path with spaces arrives split over several arguments: they are joined back.

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Args {
    /// `/S`: no window at all.
    pub silent: bool,
    /// `/UPDATE`: update an existing install.
    pub update: bool,
    /// `/R`: start Ratatosk when done.
    pub restart: bool,
    /// `/NS`: no shortcuts (passed through to NSIS).
    pub no_shortcuts: bool,
    /// `/D=<dir>`
    pub install_dir: Option<String>,
    /// Everything after `/ARGS`, for the restarted app.
    pub app_args: Vec<String>,
    /// `--uninstall`: the window registered as UninstallString.
    pub uninstall: bool,
    /// `--temp-copy`: this process is the copy in %TEMP% that does the uninstall.
    pub temp_copy: bool,
    /// `--instdir <dir>`: the install folder, given to the temp copy.
    pub instdir: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Window from the first screen.
    Install,
    /// Window starts at "installing", restarts Ratatosk when done.
    Update,
    /// No window: run NSIS, exit with its code.
    Silent,
    /// Uninstall window.
    Uninstall,
}

pub fn parse<I: IntoIterator<Item = String>>(argv: I) -> Args {
    let mut out = Args::default();
    let mut it = argv.into_iter().peekable();
    while let Some(arg) = it.next() {
        let upper = arg.to_ascii_uppercase();
        match upper.as_str() {
            "/S" => out.silent = true,
            // /P (passive, the updater's mode): the window shows progress either way.
            "/P" => {}
            "/UPDATE" => out.update = true,
            "/R" => out.restart = true,
            "/NS" => out.no_shortcuts = true,
            "/ARGS" => {
                out.app_args = it.by_ref().collect();
                break;
            }
            "--UNINSTALL" => out.uninstall = true,
            "--TEMP-COPY" => out.temp_copy = true,
            "--INSTDIR" => out.instdir = it.next(),
            _ if upper.starts_with("/D=") => {
                // Last by NSIS rules; join the pieces of an unquoted path with spaces, stop at /ARGS.
                let mut dir = arg[3..].to_string();
                while let Some(next) = it.peek() {
                    if next.eq_ignore_ascii_case("/ARGS") {
                        break;
                    }
                    dir.push(' ');
                    dir.push_str(&it.next().unwrap_or_default());
                }
                let dir = dir.trim().trim_matches('"').to_string();
                if !dir.is_empty() {
                    out.install_dir = Some(dir);
                }
            }
            _ => {}
        }
    }
    out
}

impl Args {
    pub fn mode(&self) -> Mode {
        if self.uninstall {
            Mode::Uninstall
        } else if self.update {
            Mode::Update
        } else if self.silent {
            Mode::Silent
        } else {
            Mode::Install
        }
    }
}

/// Our own flag for the inner NSIS setup (installer-hooks.nsh). It must not start with a flag
/// Tauri's script reads (/P, /S, /R, /NS, /UPDATE, /ARGS): NSIS matches options by prefix.
pub const OUTER_SETUP: &str = "/OUTERSETUP";

/// Arguments for the inner NSIS setup. `/R` is never passed (we start the app ourselves).
/// `/D=<dir>` is always there, last and unquoted (see flow::resolve_target).
/// [`OUTER_SETUP`] tells the NSIS hooks that this window removes an old Strata install itself.
pub fn nsis_args(passive_window: bool, update: bool, no_shortcuts: bool, dir: &str) -> Vec<String> {
    let mut out = vec![if passive_window { "/P" } else { "/S" }.to_string()];
    if update {
        out.push("/UPDATE".into());
    }
    if no_shortcuts {
        out.push("/NS".into());
    }
    out.push(OUTER_SETUP.into());
    out.push(format!("/D={dir}"));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &[&str]) -> Args {
        parse(s.iter().map(|s| s.to_string()))
    }

    #[test]
    fn no_arguments_is_the_install_window() {
        assert_eq!(p(&[]).mode(), Mode::Install);
    }

    #[test]
    fn updater_arguments_in_any_order() {
        let a = p(&["/P", "/UPDATE", "/R", "/ARGS", "--flag", "C:\\a b\\c"]);
        assert_eq!(a.mode(), Mode::Update);
        assert!(a.restart);
        assert_eq!(a.app_args, vec!["--flag", "C:\\a b\\c"]);
        let b = p(&["/P", "/R", "/UPDATE"]);
        assert_eq!(b.mode(), Mode::Update);
        assert!(b.app_args.is_empty());
    }

    #[test]
    fn args_swallows_our_own_flags_after_it() {
        let a = p(&["/UPDATE", "/ARGS", "/S", "--uninstall"]);
        assert!(!a.silent && !a.uninstall);
        assert_eq!(a.app_args, vec!["/S", "--uninstall"]);
    }

    #[test]
    fn silent_with_a_split_install_dir() {
        let a = p(&["/S", "/D=C:\\Program", "Files\\My", "Apps\\Ratatosk"]);
        assert_eq!(a.mode(), Mode::Silent);
        assert_eq!(
            a.install_dir.as_deref(),
            Some("C:\\Program Files\\My Apps\\Ratatosk")
        );
        let b = p(&["/s", "/d=C:\\x"]);
        assert!(b.silent);
        assert_eq!(b.install_dir.as_deref(), Some("C:\\x"));
    }

    #[test]
    fn uninstall_flags() {
        let a = p(&[
            "--uninstall",
            "--temp-copy",
            "--instdir",
            "C:\\Users\\u\\Ratatosk",
        ]);
        assert_eq!(a.mode(), Mode::Uninstall);
        assert!(a.temp_copy);
        assert_eq!(a.instdir.as_deref(), Some("C:\\Users\\u\\Ratatosk"));
    }

    #[test]
    fn nsis_arguments_put_dir_last_and_never_r() {
        assert_eq!(
            nsis_args(false, false, false, r"C:\x"),
            vec!["/S", OUTER_SETUP, r"/D=C:\x"]
        );
        assert_eq!(
            nsis_args(false, true, true, r"C:\a b"),
            vec!["/S", "/UPDATE", "/NS", OUTER_SETUP, r"/D=C:\a b"]
        );
        let passive = nsis_args(true, true, false, r"D:\S");
        assert_eq!(passive, vec!["/P", "/UPDATE", OUTER_SETUP, r"/D=D:\S"]);
        for flag in ["/P", "/S", "/R", "/NS", "/UPDATE", "/ARGS", "/D"] {
            assert!(!OUTER_SETUP.starts_with(flag), "{flag}");
        }
        assert!(passive.last().is_some_and(|a| a.starts_with("/D=")));
    }
}
