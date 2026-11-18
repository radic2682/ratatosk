//! `ratatosk`: the server binary uploaded to SSH hosts. All of it lives in the
//! library (`ratatosk_server::run_cli`) so the desktop app can serve the same protocol.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match ratatosk_server::run_cli(&args) {
        Some(0) => {}
        Some(code) => std::process::exit(code),
        None => {
            eprintln!("{}", ratatosk_server::usage());
            std::process::exit(2);
        }
    }
}
