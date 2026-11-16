//! One-time carry-over from the app's former name, Strata (identifier `dev.strata.app`).
//!
//! On the first start of Ratatosk, when its own folders hold no settings yet and the Strata
//! folders exist next to them, the settings are copied over: the config folder (AI settings,
//! forge accounts, window size and position) and the webview's local storage (preferences,
//! workspaces, recent hosts, open tabs). Nothing is moved or deleted: the old folders stay as they
//! were. A marker file makes this run once, so settings the user clears later do not come back.
//!
//! Secrets are not files: forge tokens and AI keys move from the old credential store service
//! names on first use (see `forge::store::LegacyFallback`).

use std::io;
use std::path::{Path, PathBuf};

/// Identifier of the app before the rename.
pub const LEGACY_IDENTIFIER: &str = "dev.strata.app";
/// Written into the new config folder once the carry-over was decided (done or not needed).
pub const MARKER: &str = ".migrated-from-strata";
/// The webview's local storage inside the local data folder (WebView2 on Windows).
const WEBVIEW_STORAGE: &[&str] = &["EBWebView", "Default", "Local Storage"];
/// Never copied: logs and the webview's caches belong to the old install.
const SKIP: &[&str] = &["logs", "EBWebView"];

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Ran before (the marker is there).
    AlreadyDone,
    /// No Strata folders next to ours.
    NoLegacy,
    /// Ratatosk already has settings of its own; nothing copied.
    HasSettings,
    /// Copied this many files.
    Copied(usize),
}

/// The Strata folder that sits next to `dir` (`…\dev.ratatosk.app` → `…\dev.strata.app`).
/// `None` when `dir` is not named after `identifier` (a custom data folder).
pub fn legacy_sibling(dir: &Path, identifier: &str) -> Option<PathBuf> {
    if dir.file_name()? != identifier {
        return None;
    }
    Some(dir.with_file_name(LEGACY_IDENTIFIER))
}

fn webview_storage(base: &Path) -> PathBuf {
    WEBVIEW_STORAGE
        .iter()
        .fold(base.to_path_buf(), |p, c| p.join(c))
}

/// True when the new folders already hold settings: any file in the config folder other than
/// the marker, or webview data in the local folder.
pub fn has_settings(config: &Path, local: &Path) -> bool {
    let config_used = std::fs::read_dir(config)
        .map(|it| it.flatten().any(|e| e.file_name() != MARKER))
        .unwrap_or(false);
    config_used || local.join(WEBVIEW_STORAGE[0]).exists()
}

/// Copies `from` into `to` recursively. Existing files in `to` are kept, symlinks are skipped,
/// and top-level names in `skip` are left out. Returns the number of files copied.
pub fn copy_tree(from: &Path, to: &Path, skip: &[&str]) -> io::Result<usize> {
    let mut copied = 0;
    if !from.is_dir() {
        return Ok(0);
    }
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        if skip.iter().any(|s| name == *s) {
            continue;
        }
        let kind = entry.file_type()?;
        let dest = to.join(&name);
        if kind.is_dir() {
            copied += copy_tree(&entry.path(), &dest, &[])?;
        } else if kind.is_file() && !dest.exists() {
            std::fs::copy(entry.path(), &dest)?;
            copied += 1;
        }
    }
    Ok(copied)
}

/// Runs the carry-over for the app folders `config` (roaming on Windows) and `local`, both named
/// after `identifier`. On macOS and Linux the two may be the same folder.
pub fn migrate(config: &Path, local: &Path, identifier: &str) -> io::Result<Outcome> {
    if config.join(MARKER).exists() {
        return Ok(Outcome::AlreadyDone);
    }
    let old_config = legacy_sibling(config, identifier).filter(|p| p.is_dir());
    let old_local = legacy_sibling(local, identifier).filter(|p| p.is_dir());
    if old_config.is_none() && old_local.is_none() {
        return Ok(Outcome::NoLegacy);
    }
    let mark = || {
        std::fs::create_dir_all(config)?;
        std::fs::write(config.join(MARKER), b"")
    };
    if has_settings(config, local) {
        mark()?;
        return Ok(Outcome::HasSettings);
    }
    let mut copied = 0;
    if let Some(old) = &old_config {
        copied += copy_tree(old, config, SKIP)?;
    }
    if let Some(old) = &old_local {
        if Some(old) != old_config.as_ref() {
            copied += copy_tree(old, local, SKIP)?;
        }
        copied += copy_tree(&webview_storage(old), &webview_storage(local), &[])?;
    }
    mark()?;
    Ok(Outcome::Copied(copied))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "dev.ratatosk.app";

    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn scratch() -> Scratch {
        let p = std::env::temp_dir().join(format!("ratatosk-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        Scratch(p)
    }
    fn write(p: &Path, body: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }
    fn read(p: &Path) -> String {
        std::fs::read_to_string(p).unwrap()
    }

    #[test]
    fn legacy_folder_is_the_sibling_named_after_the_old_identifier() {
        let roaming = Path::new("C:/Users/u/AppData/Roaming/dev.ratatosk.app");
        assert_eq!(
            legacy_sibling(roaming, ID),
            Some(PathBuf::from("C:/Users/u/AppData/Roaming/dev.strata.app"))
        );
        assert_eq!(legacy_sibling(Path::new("/tmp/elsewhere"), ID), None);
        assert_eq!(legacy_sibling(Path::new("/"), ID), None);
    }

    /// Windows layout: roaming config + local data with WebView2 storage.
    fn windows_layout(s: &Scratch) -> (PathBuf, PathBuf) {
        let roaming = s.0.join("Roaming");
        let local = s.0.join("Local");
        let old_r = roaming.join(LEGACY_IDENTIFIER);
        let old_l = local.join(LEGACY_IDENTIFIER);
        write(&old_r.join(".window-state.json"), "{\"main\":1}");
        write(&old_r.join("ai.json"), "{\"provider\":\"x\"}");
        write(&old_r.join("forge-accounts.json"), "{\"accounts\":[]}");
        write(&old_l.join("logs/ratatosk.log"), "old log");
        write(
            &old_l.join("EBWebView/Default/Local Storage/leveldb/000003.log"),
            "prefs",
        );
        write(&old_l.join("EBWebView/Default/Cache/data_0"), "cache");
        (roaming.join(ID), local.join(ID))
    }

    #[test]
    fn copies_settings_and_local_storage_once_and_keeps_the_old_folders() {
        let s = scratch();
        let (config, local) = windows_layout(&s);
        assert_eq!(migrate(&config, &local, ID).unwrap(), Outcome::Copied(4));
        assert_eq!(read(&config.join(".window-state.json")), "{\"main\":1}");
        assert_eq!(read(&config.join("ai.json")), "{\"provider\":\"x\"}");
        assert!(config.join("forge-accounts.json").is_file());
        assert_eq!(
            read(&local.join("EBWebView/Default/Local Storage/leveldb/000003.log")),
            "prefs"
        );
        // Caches and logs stay behind; the old folders are untouched.
        assert!(!local.join("EBWebView/Default/Cache").exists());
        assert!(!local.join("logs").exists());
        let old = s.0.join("Roaming").join(LEGACY_IDENTIFIER);
        assert!(old.join("ai.json").is_file());
        assert!(config.join(MARKER).is_file());
        // Second start: the marker stops it, even after the user cleared a setting.
        std::fs::remove_file(config.join("ai.json")).unwrap();
        assert_eq!(migrate(&config, &local, ID).unwrap(), Outcome::AlreadyDone);
        assert!(!config.join("ai.json").exists());
    }

    #[test]
    fn existing_settings_win() {
        let s = scratch();
        let (config, local) = windows_layout(&s);
        write(&config.join("ai.json"), "new");
        assert_eq!(migrate(&config, &local, ID).unwrap(), Outcome::HasSettings);
        assert_eq!(read(&config.join("ai.json")), "new");
        assert!(!config.join(".window-state.json").exists());
        assert!(config.join(MARKER).is_file());

        // Webview data of its own counts too.
        let s = scratch();
        let (config, local) = windows_layout(&s);
        std::fs::create_dir_all(local.join("EBWebView")).unwrap();
        assert_eq!(migrate(&config, &local, ID).unwrap(), Outcome::HasSettings);
    }

    #[test]
    fn nothing_to_do_without_the_old_folders() {
        let s = scratch();
        let config = s.0.join("Roaming").join(ID);
        let local = s.0.join("Local").join(ID);
        assert_eq!(migrate(&config, &local, ID).unwrap(), Outcome::NoLegacy);
        assert!(!config.exists());
    }

    #[test]
    fn one_folder_for_config_and_data() {
        // macOS: both are ~/Library/Application Support/<identifier>.
        let s = scratch();
        let dir = s.0.join(ID);
        let old = s.0.join(LEGACY_IDENTIFIER);
        write(&old.join(".window-state.json"), "w");
        write(&old.join("forge-accounts.json"), "f");
        write(&old.join("logs/x.log"), "l");
        assert_eq!(migrate(&dir, &dir, ID).unwrap(), Outcome::Copied(2));
        assert_eq!(read(&dir.join(".window-state.json")), "w");
        assert!(!dir.join("logs").exists());
    }
}
