//! The install, update and uninstall steps around the inner NSIS setup (Windows only).

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use std::os::windows::process::CommandExt;

use crate::args::nsis_args;
use crate::legacy;
use crate::payload::{copy_range, Payload};
use crate::progress;
use crate::win;

pub const PRODUCT: &str = "Ratatosk";
pub const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Ratatosk";
/// Tauri's NSIS script keeps the install folder here (default value).
pub const PRODUCT_KEY: &str = r"Software\Ratatosk\Ratatosk";
pub const UNINSTALL_UI: &str = "uninstall-ui.exe";
pub const LANG_FILE: &str = "installer-language";
pub const DEFAULT_MAIN_BINARY: &str = "ratatosk-app.exe";

const INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Ko,
    En,
}

impl Lang {
    pub fn lcid(self) -> u32 {
        match self {
            Lang::Ko => 1042,
            Lang::En => 1033,
        }
    }
    pub fn code(self) -> &'static str {
        match self {
            Lang::Ko => "ko",
            Lang::En => "en",
        }
    }
    pub fn from_code(s: &str) -> Option<Lang> {
        match s {
            "ko" => Some(Lang::Ko),
            "en" => Some(Lang::En),
            _ => None,
        }
    }
    /// `installer-language` content: an LCID. 1042 is Korean, anything else English.
    pub fn from_lcid_text(text: &str) -> Option<Lang> {
        let lcid: u32 = text.trim().parse().ok()?;
        Some(if lcid == 1042 { Lang::Ko } else { Lang::En })
    }
    pub fn windows() -> Lang {
        if win::windows_is_korean() {
            Lang::Ko
        } else {
            Lang::En
        }
    }
}

/// `%TEMP%\Ratatosk-setup-<time>.log`
pub struct Log {
    pub path: PathBuf,
    file: Mutex<Option<File>>,
}

impl Log {
    pub fn create() -> Log {
        let (stamp, _) = win::local_time();
        let path = std::env::temp_dir().join(format!("Ratatosk-setup-{stamp}.log"));
        let file = File::create(&path).ok();
        Log {
            path,
            file: Mutex::new(file),
        }
    }
    pub fn line(&self, text: impl AsRef<str>) {
        let (_, now) = win::local_time();
        if let Ok(mut guard) = self.file.lock() {
            if let Some(f) = guard.as_mut() {
                let _ = writeln!(f, "{now} {}", text.as_ref());
                let _ = f.flush();
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    Extract(String),
    Spawn(String),
    Exit(i32),
    Timeout,
    MissingUninstaller,
}

impl Failure {
    /// Short code the page turns into a sentence.
    pub fn code(&self) -> &'static str {
        match self {
            Failure::Extract(_) => "extract",
            Failure::Spawn(_) => "spawn",
            Failure::Exit(_) => "exit",
            Failure::Timeout => "timeout",
            Failure::MissingUninstaller => "uninstaller",
        }
    }
    /// What went wrong, for the log.
    pub fn detail(&self) -> String {
        match self {
            Failure::Extract(e) => format!("could not unpack the NSIS setup: {e}"),
            Failure::Spawn(e) => format!("could not start or watch the child process: {e}"),
            Failure::Exit(c) => format!("child process exited with {c}"),
            Failure::Timeout => "timed out".into(),
            Failure::MissingUninstaller => "uninstall.exe not found".into(),
        }
    }
    pub fn exit_code(&self) -> i32 {
        match self {
            Failure::Exit(c) => *c,
            _ => 1,
        }
    }
}

// ---------- where things are ----------

/// A folder from the registry: trimmed, outer quotes removed (InstallLocation is quoted).
fn registry_dir(value: Option<String>) -> Option<PathBuf> {
    let value = value?;
    let dir = value.trim().trim_matches('"').trim();
    (!dir.is_empty()).then(|| PathBuf::from(dir))
}

/// Install target. Order: the location the user chose, else the existing install (the Uninstall
/// key's InstallLocation, else the default value of HKCU\Software\Ratatosk\Ratatosk that Tauri's NSIS
/// keeps), else `<LOCALAPPDATA>\Ratatosk`. It is always passed to NSIS as `/D=`: an interrupted
/// upgrade can delete the Uninstall key while the HKCU key stays, and without `/D=` NSIS would
/// pick a location on its own.
pub fn resolve_target(
    chosen: Option<&Path>,
    install_location: Option<String>,
    product_key: Option<String>,
    local_appdata: Option<PathBuf>,
) -> PathBuf {
    if let Some(dir) = chosen {
        return dir.to_path_buf();
    }
    registry_dir(install_location)
        .or_else(|| registry_dir(product_key))
        .unwrap_or_else(|| {
            local_appdata
                .unwrap_or_else(std::env::temp_dir)
                .join(PRODUCT)
        })
}

/// Where Ratatosk is installed now, from the registry (None when it is not installed).
pub fn existing_install_dir() -> Option<PathBuf> {
    registry_dir(win::hkcu_string(UNINSTALL_KEY, "InstallLocation"))
        .or_else(|| registry_dir(win::hkcu_string(PRODUCT_KEY, "")))
}

/// `resolve_target` with this machine's registry and LOCALAPPDATA.
pub fn target_dir(chosen: Option<&Path>) -> PathBuf {
    resolve_target(
        chosen,
        win::hkcu_string(UNINSTALL_KEY, "InstallLocation"),
        win::hkcu_string(PRODUCT_KEY, ""),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
    )
}

pub fn installed_version() -> Option<String> {
    win::hkcu_string(UNINSTALL_KEY, "DisplayVersion")
}

pub fn main_binary_name() -> String {
    win::hkcu_string(UNINSTALL_KEY, "MainBinaryName").unwrap_or_else(|| DEFAULT_MAIN_BINARY.into())
}

pub fn read_lang_file(dir: &Path) -> Option<Lang> {
    Lang::from_lcid_text(&std::fs::read_to_string(dir.join(LANG_FILE)).ok()?)
}

/// A folder picked for "change location": keep it if it is already a Ratatosk folder, otherwise
/// install into `<picked>\Ratatosk` like the NSIS directory page does.
pub fn install_dir_for_pick(picked: &Path) -> PathBuf {
    let is_ratatosk = picked
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(PRODUCT));
    if is_ratatosk {
        picked.to_path_buf()
    } else {
        picked.join(PRODUCT)
    }
}

/// Unique scratch folder for this run (inner setup, WebView2 data).
pub fn make_temp_dir() -> std::io::Result<PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("ratatosk-setup-{}-{nanos:x}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

// ---------- install ----------

/// PID of the inner NSIS setup that is running, so a later run can wait for it when an earlier
/// setup was killed (NSIS is left to finish on purpose).
fn nsis_pid_file() -> PathBuf {
    std::env::temp_dir().join("Ratatosk-inner-setup.pid")
}

pub fn parse_pid(text: &str) -> Option<u32> {
    text.trim().parse().ok().filter(|&p| p != 0)
}

const INNER_SETUP: &str = "Ratatosk-inner-setup.exe";

/// Waits (up to the install timeout) for an inner setup an earlier, killed run left running.
fn wait_for_earlier_setup(log: &Log) -> Result<(), Failure> {
    let Some(pid) = std::fs::read_to_string(nsis_pid_file())
        .ok()
        .as_deref()
        .and_then(parse_pid)
    else {
        return Ok(());
    };
    let is_ours = |pid| {
        win::running_process_image(pid).is_some_and(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(INNER_SETUP))
        })
    };
    if !is_ours(pid) {
        let _ = std::fs::remove_file(nsis_pid_file());
        return Ok(());
    }
    log.line(format!(
        "an earlier inner setup (pid {pid}) is still running; waiting for it"
    ));
    let started = Instant::now();
    while is_ours(pid) {
        if started.elapsed() > INSTALL_TIMEOUT {
            return Err(fail(log, Failure::Timeout));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    log.line("the earlier inner setup finished; installing again to redo the steps after it");
    let _ = std::fs::remove_file(nsis_pid_file());
    Ok(())
}

pub struct InstallRequest {
    pub update: bool,
    /// Location the user chose (`/D=` or "change location"); see `resolve_target` for the rest.
    pub dir: Option<PathBuf>,
    pub lang: Lang,
    /// Let NSIS show its own small progress window (no WebView2 yet).
    pub passive_window: bool,
    pub no_shortcuts: bool,
}

/// Runs the inner NSIS setup and the steps after it. Returns the install folder.
pub fn install(
    exe: &Path,
    payload: &Payload,
    temp: &Path,
    log: &Log,
    req: &InstallRequest,
    mut on_progress: impl FnMut(u8),
) -> Result<PathBuf, Failure> {
    log.line(format!(
        "install: version {} update={} dir={:?} lang={} passive_window={}",
        payload.manifest.version,
        req.update,
        req.dir,
        req.lang.code(),
        req.passive_window
    ));
    let target = target_dir(req.dir.as_deref());
    let main_exe = target.join(&payload.manifest.main_binary);
    wait_for_earlier_setup(log)?;
    // The updater of an install under the old name (Strata) starts this setup with /UPDATE. NSIS's
    // update mode only refreshes shortcuts that exist, so a first Ratatosk install runs as a
    // normal one (the window and the restart stay those of an update).
    let nsis_update = req.update && existing_install_dir().is_some();
    if req.update && !nsis_update {
        log.line("update without a Ratatosk install (updating from Strata): installing fresh");
    }

    if req.update {
        // The updater starts us and then exits the app; give it time to let go of its files.
        let until = Instant::now() + Duration::from_secs(10);
        while win::exe_in_use(&main_exe) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(200));
        }
        if win::exe_in_use(&main_exe) {
            log.line("Ratatosk is still running after 10 s; NSIS will close it");
        }
    }

    let inner = temp.join(INNER_SETUP);
    copy_range(
        exe,
        payload.layout.nsis_offset,
        payload.layout.nsis_len,
        &inner,
    )
    .map_err(|e| fail(log, Failure::Extract(e.to_string())))?;

    let desktop_link = win::desktop_dir().map(|d| d.join(format!("{PRODUCT}.lnk")));
    // A Desktop shortcut the user had for Strata carries over to Ratatosk.
    let had_desktop_link = desktop_link.as_ref().is_some_and(|p| p.exists())
        || win::desktop_dir().is_some_and(|d| d.join(legacy::LEGACY_DESKTOP_LINK).exists());

    let args = nsis_args(
        req.passive_window,
        nsis_update,
        req.no_shortcuts,
        &target.display().to_string(),
    );
    log.line(format!("running inner setup {}", args.join(" ")));
    let mut cmd = Command::new(&inner);
    for arg in &args {
        // NSIS wants /D= last and unquoted even with spaces; the others never contain spaces.
        cmd.raw_arg(arg);
    }
    // 1 s slack for the change-time comparison.
    let since = win::now_filetime().saturating_sub(10_000_000);
    // Not tied to this process: if setup is killed, NSIS finishes (see win::spawn_free).
    let mut child =
        win::spawn_free(&mut cmd, false).map_err(|e| fail(log, Failure::Spawn(e.to_string())))?;
    let _ = std::fs::write(nsis_pid_file(), child.id().to_string());

    let started = Instant::now();
    let mut last = 0u8;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(e) => return Err(fail(log, Failure::Spawn(e.to_string()))),
        }
        if started.elapsed() > INSTALL_TIMEOUT {
            // Leave NSIS running (the pid file stays): the next run waits for it.
            return Err(fail(log, Failure::Timeout));
        }
        let fraction = progress::written_fraction(&payload.manifest.files, since, |rel| {
            win::probe_file(&target.join(rel))
        });
        let p = progress::percent(fraction, false).max(last);
        if p != last {
            last = p;
            on_progress(p);
        }
        std::thread::sleep(Duration::from_millis(120));
    };
    let code = status.code().unwrap_or(-1);
    log.line(format!(
        "inner setup exited with {code} after {:.1} s",
        started.elapsed().as_secs_f32()
    ));
    let _ = std::fs::remove_file(&inner);
    let _ = std::fs::remove_file(nsis_pid_file());
    if code != 0 {
        return Err(fail(log, Failure::Exit(code)));
    }

    // The steps after NSIS only overwrite, so a run that redoes them after a killed one ends in
    // the same state. The NSIS hook already removed a Desktop shortcut it created (that part runs
    // inside NSIS, so it survives a killed setup); this check is the fallback.
    let dir = target;
    log.line(format!("installed in {}", dir.display()));

    if !had_desktop_link {
        if let Some(link) = desktop_link.filter(|p| p.exists()) {
            match std::fs::remove_file(&link) {
                Ok(()) => log.line("removed the desktop shortcut the silent install created"),
                Err(e) => log.line(format!("could not remove the desktop shortcut: {e}")),
            }
        }
    }

    if let Err(e) = std::fs::write(dir.join(LANG_FILE), req.lang.lcid().to_string()) {
        log.line(format!("could not write {LANG_FILE}: {e}"));
    }
    register_uninstall_window(exe, payload.layout.stub_len, &dir, log);
    remove_legacy_install(&dir, log);
    on_progress(100);
    Ok(dir)
}

/// After a successful install: runs the old Strata install's quiet uninstaller and removes
/// `HKCU\Software\Strata`. Settings in %APPDATA% and %LOCALAPPDATA% are not touched (the
/// uninstaller keeps them when quiet, and the app copies them on its first start). A failure is
/// logged and leaves the old install registered, so it can still be removed from "Installed apps".
pub fn remove_legacy_install(new_dir: &Path, log: &Log) {
    // Strata 0.1/0.2 registered only UninstallString (its NSIS uninstall.exe); plan() adds /S.
    let quiet = legacy::quiet_command(
        win::hkcu_string(legacy::LEGACY_UNINSTALL_KEY, "QuietUninstallString"),
        win::hkcu_string(legacy::LEGACY_UNINSTALL_KEY, "UninstallString"),
    );
    let product_key = win::hkcu_string(legacy::LEGACY_PRODUCT_KEY, "");
    let Some(plan) = legacy::plan(quiet.as_deref(), new_dir) else {
        if quiet.is_some() {
            log.line("Strata is registered in the new install folder; not running its uninstaller");
        } else if product_key.is_some() {
            win::delete_hkcu_tree(legacy::LEGACY_VENDOR_KEY);
            log.line(r"removed the leftover HKCU\Software\Strata key");
        }
        return;
    };
    log.line(format!(
        "found Strata in {}; removing it",
        plan.dir.display()
    ));
    if !plan.program.exists() {
        log.line("Strata's uninstaller is missing; leaving its entry in Installed apps");
        return;
    }
    // Updating from Strata: its updater started us and is closing the old app.
    let main = win::hkcu_string(legacy::LEGACY_UNINSTALL_KEY, "MainBinaryName")
        .unwrap_or_else(|| legacy::LEGACY_MAIN_BINARY.into());
    let old_exe = plan.dir.join(main);
    let until = Instant::now() + Duration::from_secs(10);
    while win::exe_in_use(&old_exe) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(200));
    }
    let mut cmd = Command::new(&plan.program);
    for arg in &plan.args {
        cmd.raw_arg(arg);
    }
    let mut child = match win::spawn_free(&mut cmd, true) {
        Ok(c) => c,
        Err(e) => {
            log.line(format!("could not start Strata's uninstaller: {e}"));
            return;
        }
    };
    let started = Instant::now();
    let code = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.code().unwrap_or(-1),
            Ok(None) if started.elapsed() > UNINSTALL_TIMEOUT => {
                log.line("Strata's uninstaller timed out");
                return;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(150)),
            Err(e) => {
                log.line(format!("could not watch Strata's uninstaller: {e}"));
                return;
            }
        }
    };
    log.line(format!("Strata's uninstaller exited with {code}"));
    if code != 0 {
        return;
    }
    if plan.in_place {
        let _ = std::fs::remove_file(&plan.program);
        let _ = std::fs::remove_dir(&plan.dir);
    }
    win::delete_hkcu_tree(legacy::LEGACY_VENDOR_KEY);
    log.line("removed Strata");
}

/// Puts `uninstall-ui.exe` (this exe without the payload) into the install folder and points
/// "Installed apps" at it. If the copy fails, NSIS's own `uninstall.exe` stays registered.
pub fn register_uninstall_window(exe: &Path, stub_len: u64, dir: &Path, log: &Log) {
    let dest = dir.join(UNINSTALL_UI);
    let tmp = dir.join(format!("{UNINSTALL_UI}.new"));
    let copied = copy_range(exe, 0, stub_len, &tmp).and_then(|()| std::fs::rename(&tmp, &dest));
    let _ = std::fs::remove_file(&tmp);
    let ok = copied.is_ok() && std::fs::metadata(&dest).is_ok_and(|m| m.len() == stub_len);
    if !ok {
        log.line(format!(
            "could not place {UNINSTALL_UI} ({copied:?}); keeping uninstall.exe as UninstallString"
        ));
        return;
    }
    let ui = format!("\"{}\" --uninstall", dest.display());
    let quiet = format!("\"{}\" /S", dir.join("uninstall.exe").display());
    match win::set_hkcu_string(UNINSTALL_KEY, "UninstallString", &ui)
        .and_then(|()| win::set_hkcu_string(UNINSTALL_KEY, "QuietUninstallString", &quiet))
    {
        Ok(()) => log.line(format!(
            "UninstallString = {ui}; QuietUninstallString = {quiet}"
        )),
        Err(e) => log.line(format!("could not update UninstallString: {e}")),
    }
}

pub fn launch_app(dir: &Path, main_binary: &str, args: &[String], log: &Log) {
    let exe = dir.join(main_binary);
    let mut cmd = Command::new(&exe);
    cmd.args(args).current_dir(dir);
    match win::spawn_free(&mut cmd, false) {
        Ok(_) => log.line(format!("started {} {:?}", exe.display(), args)),
        Err(e) => log.line(format!("could not start {}: {e}", exe.display())),
    }
}

// ---------- uninstall ----------

/// Runs `uninstall.exe /S` in place and waits, then removes what it cannot remove itself.
/// Settings and history (%APPDATA%, %LOCALAPPDATA%\dev.ratatosk.app) are left alone.
pub fn uninstall(dir: &Path, log: &Log) -> Result<(), Failure> {
    log.line(format!("uninstall from {}", dir.display()));
    let uninstaller = dir.join("uninstall.exe");
    if !uninstaller.exists() {
        return Err(fail(log, Failure::MissingUninstaller));
    }
    let mut cmd = Command::new(&uninstaller);
    // `_?=` runs it in place so we can wait for it; it must be last and unquoted.
    cmd.raw_arg("/S").raw_arg(format!("_?={}", dir.display()));
    // Like the installer, the uninstaller is left to finish if this window is killed.
    let mut child =
        win::spawn_free(&mut cmd, false).map_err(|e| fail(log, Failure::Spawn(e.to_string())))?;
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if started.elapsed() > UNINSTALL_TIMEOUT => {
                return Err(fail(log, Failure::Timeout));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(150)),
            Err(e) => return Err(fail(log, Failure::Spawn(e.to_string()))),
        }
    };
    let code = status.code().unwrap_or(-1);
    log.line(format!("uninstall.exe exited with {code}"));
    if code != 0 {
        return Err(fail(log, Failure::Exit(code)));
    }
    for name in ["uninstall.exe", UNINSTALL_UI, LANG_FILE] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    match std::fs::remove_dir(dir) {
        Ok(()) => log.line("removed the install folder"),
        Err(e) => log.line(format!("install folder kept: {e}")),
    }
    // The NSIS hook removes these too; repeat in case an older uninstaller ran.
    win::delete_hkcu_tree(PRODUCT_KEY);
    Ok(())
}

fn fail(log: &Log, f: Failure) -> Failure {
    log.line(format!("failed: {}", f.detail()));
    f
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_file_is_an_lcid() {
        assert_eq!(Lang::from_lcid_text("1042"), Some(Lang::Ko));
        assert_eq!(Lang::from_lcid_text("1033\r\n"), Some(Lang::En));
        assert_eq!(Lang::from_lcid_text("1031"), Some(Lang::En));
        assert_eq!(Lang::from_lcid_text("ko"), None);
        assert_eq!(Lang::Ko.lcid(), 1042);
    }

    #[test]
    fn picked_folder_gets_a_ratatosk_folder() {
        assert_eq!(
            install_dir_for_pick(Path::new(r"D:\Apps")),
            PathBuf::from(r"D:\Apps\Ratatosk")
        );
        assert_eq!(
            install_dir_for_pick(Path::new(r"D:\Apps\ratatosk")),
            PathBuf::from(r"D:\Apps\ratatosk")
        );
    }

    #[test]
    fn target_order_is_choice_then_install_location_then_hkcu_key_then_default() {
        let local = Some(PathBuf::from(r"C:\Users\u\AppData\Local"));
        let loc = || Some(r#""D:\Apps\Ratatosk""#.to_string()); // InstallLocation is quoted
        let key = || Some(r"E:\Old\Ratatosk".to_string());
        let chosen = PathBuf::from(r"F:\Picked\Ratatosk");
        assert_eq!(
            resolve_target(Some(&chosen), loc(), key(), local.clone()),
            chosen
        );
        assert_eq!(
            resolve_target(None, loc(), key(), local.clone()),
            PathBuf::from(r"D:\Apps\Ratatosk")
        );
        // An interrupted upgrade removed the Uninstall key but HKCU\Software\Ratatosk\Ratatosk stayed.
        assert_eq!(
            resolve_target(None, None, key(), local.clone()),
            PathBuf::from(r"E:\Old\Ratatosk")
        );
        assert_eq!(
            resolve_target(
                None,
                Some("  \"\"  ".into()),
                Some(String::new()),
                local.clone()
            ),
            PathBuf::from(r"C:\Users\u\AppData\Local\Ratatosk")
        );
        assert_eq!(
            resolve_target(None, None, None, local),
            PathBuf::from(r"C:\Users\u\AppData\Local\Ratatosk")
        );
    }

    #[test]
    fn pid_file_contents() {
        assert_eq!(parse_pid("1234\r\n"), Some(1234));
        assert_eq!(parse_pid("0"), None);
        assert_eq!(parse_pid(""), None);
        assert_eq!(parse_pid("abc"), None);
    }

    #[test]
    fn failure_codes() {
        assert_eq!(Failure::Exit(2).code(), "exit");
        assert_eq!(Failure::Exit(2).exit_code(), 2);
        assert_eq!(Failure::Timeout.exit_code(), 1);
    }
}
