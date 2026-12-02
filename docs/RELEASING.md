# Releasing Ratatosk

Releases are built on a Windows PC and uploaded with the GitHub CLI. The release workflow in GitHub Actions runs only when started by hand.

1. `node scripts/bump-version.mjs <version>` sets the version in every package file, `Cargo.lock` and the README badges, and creates `docs/releases/v<version>.md`. Fill in the notes (English only), commit, then tag and push the tag yourself: `git tag v<version>` and `git push origin v<version>`. The release script never creates or pushes tags.
2. Provide the signing secrets in the environment or in an env file outside the repository (default `C:\Workspace\.ratatosk-release\release.env`, or the path in `RATATOSK_RELEASE_ENV`), one `KEY=VALUE` per line: `TAURI_SIGNING_PRIVATE_KEY` (or `TAURI_SIGNING_PRIVATE_KEY_PATH`), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (may be empty) and `RATATOSK_UPDATER_PUBLIC_KEY`. Values already in the environment win. Secrets are never printed. The GitHub Actions workflow takes the public key from the repository secret `STRATA_UPDATER_PUBLIC_KEY` (named before the rename).
3. `node scripts/release-local.mjs` (a dry run) prints the plan and what is missing.
4. `node scripts/release-local.mjs --build` runs the tests, lints and release scan, builds both server binaries (`scripts/build-server.sh`, or `--server-bin <arch>=<file>`), checks the release configuration, builds the installers with the updater configuration and collects everything into `dist-release/v<version>/` with `latest.json`.
5. `node scripts/release-local.mjs --build --publish` also creates the GitHub release with `gh release create --verify-tag`, using `docs/releases/v<version>.md` as the notes. Add `--draft` to review it first, or `--clobber` to replace the files of an existing release.
