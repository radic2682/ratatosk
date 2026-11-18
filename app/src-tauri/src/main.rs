// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // ssh runs this same exe as SSH_ASKPASS: answer the prompt and exit before
    // anything else (no window, no Tauri).
    ratatosk_app_lib::askpass::run_client_if_requested();
    // The same exe is the server for repositories on this computer (`serve`, and the
    // rebase editors git calls back): answer and exit before any window or plugin.
    ratatosk_app_lib::local::run_server_if_requested();
    ratatosk_app_lib::run()
}
