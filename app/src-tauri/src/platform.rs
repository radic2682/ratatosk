//! What the UI needs to know about the desktop it runs on.
//!
//! Window chrome per platform (see `tauri.conf.json` and the
//! `tauri.<platform>.conf.json` overlays):
//! - Windows, Linux: no OS decorations; the UI draws its own title bar with
//!   minimize/maximize/close (`window_control`) and a drag region.
//! - macOS: `titleBarStyle: Overlay` with a hidden title. The OS draws the
//!   traffic lights over the top-left corner of the page; the UI leaves room
//!   for them (`trafficLights` inset), draws no window buttons of its own and
//!   keeps a drag region in its top bar.
//!
//! Browser shortcuts: WebView2 (Windows) acts on Ctrl+P, F5, Ctrl+F and the
//! like, so release builds turn them off (`disable_browser_accelerators` in
//! lib.rs). WebKitGTK (Linux) and WKWebView (macOS) bind none of these
//! without an app menu; the UI's own keydown handling covers the rest.

use serde::Serialize;

/// Payload of the `platform` command.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    /// "windows" | "macos" | "linux" (Rust's `std::env::consts::OS`).
    pub os: &'static str,
    /// "x86_64" | "aarch64" | …
    pub arch: &'static str,
    /// "custom": draw the title bar and window buttons;
    /// "overlay": native traffic lights over the page (macOS).
    pub title_bar: &'static str,
    /// Room to leave at the top-left for the traffic lights, in CSS px
    /// (0 when the UI draws its own buttons).
    pub traffic_light_inset: u32,
}

pub fn info() -> PlatformInfo {
    let mac = cfg!(target_os = "macos");
    PlatformInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        title_bar: if mac { "overlay" } else { "custom" },
        traffic_light_inset: if mac { 78 } else { 0 },
    }
}

#[tauri::command]
pub fn platform() -> PlatformInfo {
    info()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_shape() {
        let v = serde_json::to_value(info()).unwrap();
        let os = v["os"].as_str().unwrap();
        assert!(["windows", "macos", "linux"].contains(&os), "{os}");
        let bar = v["titleBar"].as_str().unwrap();
        assert_eq!(bar == "overlay", os == "macos");
        assert!(v["trafficLightInset"].is_u64());
        assert!(v["arch"].is_string());
    }
}
