//! Korean/English choice for messages the backend produces itself.
//!
//! Follows the OS display language unless the UI sets one (`set_language`)
//! or `RATATOSK_LANG=ko|en` is set. Use `tr!("한국어", "English")`; both arms
//! may be any expression of the same type (e.g. two `format!` calls).

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Ko,
    En,
}

const AUTO: u8 = 0;
const KO: u8 = 1;
const EN: u8 = 2;

static CHOSEN: AtomicU8 = AtomicU8::new(AUTO);

/// `None` goes back to following the OS.
pub fn set_language(lang: Option<Lang>) {
    let v = match lang {
        None => AUTO,
        Some(Lang::Ko) => KO,
        Some(Lang::En) => EN,
    };
    CHOSEN.store(v, Ordering::Relaxed);
}

pub fn parse_lang(s: &str) -> Option<Lang> {
    let s = s.trim().to_ascii_lowercase();
    if s.starts_with("ko") {
        Some(Lang::Ko)
    } else if s.starts_with("en") {
        Some(Lang::En)
    } else {
        None
    }
}

pub fn current() -> Lang {
    match CHOSEN.load(Ordering::Relaxed) {
        KO => Lang::Ko,
        EN => Lang::En,
        _ => *DETECTED.get_or_init(detect),
    }
}

pub fn is_korean() -> bool {
    current() == Lang::Ko
}

static DETECTED: OnceLock<Lang> = OnceLock::new();

fn detect() -> Lang {
    if let Some(l) = std::env::var("RATATOSK_LANG")
        .ok()
        .as_deref()
        .and_then(parse_lang)
    {
        return l;
    }
    if cfg!(test) {
        return Lang::Ko;
    }
    // The language picked in the setup window, like the UI (see locale.rs).
    if let Some(l) = crate::locale::installer_language_code().and_then(parse_lang) {
        return l;
    }
    os_lang()
}

#[cfg(windows)]
fn os_lang() -> Lang {
    use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
    // SAFETY: no arguments, no side effects.
    let langid = unsafe { GetUserDefaultUILanguage() };
    const LANG_KOREAN: u16 = 0x12;
    if langid & 0x3ff == LANG_KOREAN {
        Lang::Ko
    } else {
        Lang::En
    }
}

#[cfg(not(windows))]
fn os_lang() -> Lang {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(v) = std::env::var(var) {
            if !v.is_empty() {
                return if v.starts_with("ko") {
                    Lang::Ko
                } else {
                    Lang::En
                };
            }
        }
    }
    Lang::En
}

/// `tr!("한국어", "English")`
#[macro_export]
macro_rules! tr {
    ($ko:expr, $en:expr $(,)?) => {
        if $crate::i18n::is_korean() {
            $ko
        } else {
            $en
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_language_tags() {
        assert_eq!(parse_lang("ko"), Some(Lang::Ko));
        assert_eq!(parse_lang("ko-KR"), Some(Lang::Ko));
        assert_eq!(parse_lang("EN-us"), Some(Lang::En));
        assert_eq!(parse_lang("de"), None);
    }
}
