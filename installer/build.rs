fn main() {
    let manifest_dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    // Our own manifest: Common Controls v6, per-monitor DPI and, above all, `asInvoker`. Without
    // requestedExecutionLevel Windows' installer detection would ask for admin rights for any exe
    // whose name contains "setup" or "uninstall", and Ratatosk installs per user.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let mut attrs = tauri_build::Attributes::new();
    if target_os == "windows" && target_env == "msvc" {
        let manifest = manifest_dir.join("setup.manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        attrs =
            attrs.windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    }
    tauri_build::try_build(attrs).expect("tauri build step failed");
}
