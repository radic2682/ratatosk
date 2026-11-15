// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // ssh runs this same exe as SSH_ASKPASS: answer the prompt and exit before
    // anything else (no window, no Tauri).
    strata_app_lib::askpass::run_client_if_requested();
    strata_app_lib::run()
}
