fn main() {
    let manifest_dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());

    // Bundled server binaries are build outputs (gitignored). The resource
    // mapping in tauri.conf.json needs the folder to exist on a fresh clone.
    let _ = std::fs::create_dir_all(manifest_dir.join("resources").join("server"));

    // Tauri only embeds its Windows manifest (Common Controls v6) into the app
    // binary; test and example binaries then fail to start with
    // STATUS_ENTRYPOINT_NOT_FOUND. Embed the same manifest into every linked
    // target instead.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let mut attrs = tauri_build::Attributes::new();
    if target_os == "windows" && target_env == "msvc" {
        let manifest = manifest_dir.join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        attrs =
            attrs.windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    }
    tauri_build::try_build(attrs).expect("tauri build step failed");
}
