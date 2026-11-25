// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The same exe is the server for repositories on this computer (`serve`, and the
    // rebase editors git calls back): answer and exit before any window or plugin.
    // Checked first: that server carries the askpass environment for the ssh git runs,
    // so it must not mistake itself for the askpass client. ssh calls askpass with one
    // prompt sentence, never `serve` or a three-argument rebase editor command.
    ratatosk_app_lib::local::run_server_if_requested();
    // ssh runs this same exe as SSH_ASKPASS: answer the prompt and exit before
    // anything else (no window, no Tauri).
    ratatosk_app_lib::askpass::run_client_if_requested();
    ratatosk_app_lib::run()
}
