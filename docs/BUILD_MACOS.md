# Building Ratatosk on macOS

macOS builds can't be made on the Windows release PC; build on a Mac (or let the `Release`
workflow's `macos` job do it). The result is one universal app (Apple silicon + Intel).

## Requirements

- macOS 11 or later with the Xcode command line tools: `xcode-select --install`
- Rust (rustup) with both Mac targets:
  `rustup target add aarch64-apple-darwin x86_64-apple-darwin`
- Node.js 22
- The Linux server binaries the app uploads to SSH hosts, at
  `app/src-tauri/resources/server/x86_64/ratatosk` and `app/src-tauri/resources/server/aarch64/ratatosk`.
  Build them on Linux (`scripts/build-server.sh`) or download them from the release
  (`ratatosk-<version>-<arch>-unknown-linux-musl`), then `chmod 755` them.

## Build

```sh
cd app
npm ci
npx tauri build --target universal-apple-darwin --bundles app,dmg
```

Output: `target/universal-apple-darwin/release/bundle/dmg/Ratatosk_<version>_universal.dmg`
and `.../bundle/macos/Ratatosk.app`.

For a release with auto-update, sign the updater archive the same way as on Windows: set
`RATATOSK_REQUIRE_UPDATER=1`, `RATATOSK_UPDATER_PUBLIC_KEY` and `TAURI_SIGNING_PRIVATE_KEY`
(+ `_PASSWORD`), run `node scripts/write-updater-config.mjs`, and add
`--config src-tauri/tauri.updater.conf.json` to the build. That also produces
`bundle/macos/Ratatosk.app.tar.gz` and its `.sig`. Copy the `.dmg`, the `.app.tar.gz` and the
`.sig` into one folder and attach them to the Windows release with
`node scripts/release-local.mjs --build --mac-dir <folder>`; `latest.json` then gets
`darwin-x86_64` and `darwin-aarch64` entries pointing at `Ratatosk_<version>_universal.app.tar.gz`.

## What is different on macOS

- Window: native traffic lights over the page (`titleBarStyle: Overlay`, see
  `app/src-tauri/tauri.macos.conf.json`); the UI asks `platform` and leaves room for them.
- ssh: `/usr/bin/ssh` (it knows the Keychain via `UseKeychain`), then PATH, Homebrew.
- Prompts: the app binary itself is the `SSH_ASKPASS` program, as on Windows and Linux.
- Child processes: ssh runs in its own process group, killed when the session closes and on
  quit. macOS has no "die with the parent" signal, so after a crash ssh ends on stdin EOF.

## Code signing and notarization

Not set up yet: the app is unsigned (ad-hoc), so Gatekeeper blocks the first launch.
Right-click the app → Open, or `xattr -dr com.apple.quarantine /Applications/Ratatosk.app`.
Signing needs an Apple Developer ID certificate (`APPLE_CERTIFICATE`,
`APPLE_SIGNING_IDENTITY`) and notarization credentials (`APPLE_ID`, `APPLE_PASSWORD`,
`APPLE_TEAM_ID`), which Tauri picks up from the environment during `tauri build`.
