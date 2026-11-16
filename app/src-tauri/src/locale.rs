//! Language picked in the Ratatosk setup window. Setup writes `installer-language` (an LCID: 1042
//! Korean, 1033 English) next to the app exe. The UI and backend messages follow it when no
//! language was saved: saved choice, then installer language, then the OS language.

/// LCID text to a language code. 1042 is Korean, every other LCID English.
pub fn code_from_lcid(text: &str) -> Option<&'static str> {
    match text.trim().parse::<u32>().ok()? {
        1042 => Some("ko"),
        _ => Some("en"),
    }
}

/// "ko" | "en" from the install folder, or None (dev build, portable copy, no file).
pub fn installer_language_code() -> Option<&'static str> {
    let exe = std::env::current_exe().ok()?;
    code_from_lcid(&std::fs::read_to_string(exe.parent()?.join("installer-language")).ok()?)
}

#[tauri::command]
pub fn installer_language() -> Option<String> {
    installer_language_code().map(str::to_owned)
}

/// Script run before the page: hands the installer language to the UI's language detection
/// synchronously (app/src/i18n `systemLang`), so the first frame is already in that language.
pub fn init_script() -> String {
    match installer_language_code() {
        Some(code) => format!("window.__RATATOSK_INSTALLER_LANG__ = \"{code}\";"),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::code_from_lcid;

    #[test]
    fn maps_installer_lcid_to_language() {
        assert_eq!(code_from_lcid("1042"), Some("ko"));
        assert_eq!(code_from_lcid("1033\r\n"), Some("en"));
        assert_eq!(code_from_lcid("1031"), Some("en"));
        assert_eq!(code_from_lcid("ko"), None);
    }
}
