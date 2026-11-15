## Summary

- What changed?
- Why?
- Related issue (for example `Fixes #123`):

## Screenshots

For interface changes, show the changed screens in both themes. Remove real host names, paths and repository content first.

- [ ] Light theme screenshot attached
- [ ] Dark theme screenshot attached
- [ ] Not an interface change

## Validation

- [ ] `cargo fmt --check`
- [ ] `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace`
- [ ] `cd app && npm test && npm run build`
- [ ] `node --test scripts/` (when scripts change)
- [ ] Tried against a real SSH server (when the server, connection or bootstrap changes)

## Risk review

- [ ] Protocol changes are made in `crates/protocol` and mirrored in `app/src/protocol.ts`.
- [ ] Server content (commit messages, file names, diffs, git output) is rendered as text, never as HTML.
- [ ] No weaker CSP and no wider Tauri capabilities, or the reason is written above.
- [ ] The server binary still opens no ports and makes no network connections of its own.
- [ ] No passwords, keys, signing material, personal paths, host names, private emails or employer names (`node scripts/release-scan.mjs` is clean).
- [ ] New interface text follows `docs/copy-guide.md` and has an English entry.
- [ ] README, FAQ or release notes are updated when behavior or commands change.
- [ ] New dependencies are reflected in `THIRD_PARTY_NOTICES.md` (`node scripts/notices.mjs`).
