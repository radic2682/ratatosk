# Working on Ratatosk

Ratatosk is a desktop Git GUI for repositories on SSH servers: a Tauri 2 app (React + TypeScript UI,
Rust backend that drives the system `ssh.exe`) and `ratatosk serve`, a static Rust binary the app
uploads to the server and talks to over SSH stdio. Read `docs/spec.md` first; the wire contract is
`crates/protocol/src/lib.rs`, mirrored in `app/src/protocol.ts`.

## Rules

- This repo will be open source. Never commit personal names, emails, machine paths, hostnames,
  employer information, private notes, keys or signing material. Samples and tests use made-up data.
- Commits: plain English, imperative subject. Never mention Claude; no `Co-Authored-By` or
  "Generated with" trailers. Author is `radic2682 <radic2682@users.noreply.github.com>` (repo-local
  git config). Commit freely; pushing to the private GitHub repo is fine; force-push, tags, renames
  and releases need the owner's explicit OK each time.
- UI text follows `docs/copy-guide.md` (Korean first, fixed git glossary). Review every new string.
- Never weaken the CSP or widen Tauri capabilities without a written reason. No runtime `<style>`
  injection: today's CSP allows inline styles, but Tauri adds a nonce to `style-src` when the CSP
  lists hashes or nonces, and then inline styles stop working — keep styles in CSS files so a CSP
  change can't break the UI. No native `<select>`.
- Remote content (commit messages, file names, diffs) is untrusted text: render as text, never HTML.

## Checks before calling something done

- `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`
- `cd app && npm run build && npm test`
- Server on Linux: `scripts/build-server.sh` (WSL musl build), then the end-to-end smoke test
  against the local SSH test server (see docs/spec.md, Test environment).
- UI changes: look at every changed screen at 2x in light and dark before reporting.
  An agent's "verified" is not enough.
