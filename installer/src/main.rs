//! Ratatosk setup: a small Tauri window around Tauri's NSIS installer, which it runs silently.
//!
//! The release script appends the NSIS setup and a file list to this exe (see `payload`). Without
//! that payload the same exe is `uninstall-ui.exe`, the window "Installed apps" opens.
#![cfg_attr(not(test), windows_subsystem = "windows")]
#![cfg_attr(not(windows), allow(dead_code))]

mod args;
mod payload;
mod progress;

#[cfg(windows)]
mod flow;
#[cfg(windows)]
mod legacy;
#[cfg(windows)]
mod ui;
#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() {
    let args = args::parse(std::env::args().skip(1));
    std::process::exit(ui::run(args));
}

#[cfg(not(windows))]
fn main() {
    let _ = args::parse(std::env::args().skip(1));
    eprintln!("Ratatosk setup only runs on Windows.");
    std::process::exit(1);
}
