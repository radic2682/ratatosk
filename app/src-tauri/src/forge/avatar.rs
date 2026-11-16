//! Profile photos from connected forge accounts (설정 → 그래프 → 프로필 사진: 연결한 계정).
//! Off by default; the UI asks only when the user picked this source.
//!
//! Privacy: an author's email (and, for GitHub and Gitea, one commit SHA of that author) goes
//! only to an account whose server serves one of the open repository's remotes
//! ([`remote::find_account`]), never to another host. The photo itself is downloaded only from
//! that server, a subdomain of it, or GitHub's avatar CDN for a github.com account; the token
//! goes along only on the account's own origin. Anything else (a Gravatar link GitLab hands
//! out for unknown addresses, say) counts as no photo.
//!
//! - GitLab: `GET /avatar?email=&size=` (works on gitlab.com and self-hosted instances).
//! - GitHub: no email lookup exists. With a SHA: `GET /repos/{repo}/commits?sha=<sha>&per_page=1`
//!   (the commit's author email must match); else or on a miss
//!   `GET /repos/{repo}/commits?author=<email>&per_page=1`.
//! - Gitea/Forgejo: with a SHA `GET /repos/{repo}/git/commits/<sha>` (email must match), then
//!   `GET /users/search?q=<email>`, kept only when the server shows that exact (public) email. (release-scan-allow: API path)
//!
//! Results are cached per account, email and size: in memory and as small files in the app data
//! folder (hits 7 days, misses 1 day; network errors and rate limits only in memory, for 10
//! minutes). File names are hashes, so no address appears on disk. At most 4 lookups run at a
//! time; a rate-limited account is left alone until its limit resets. Images must be PNG, JPEG,
//! GIF or WebP, at most 1 MB and 2048 px a side, and reach the UI as `data:` URLs (the CSP
//! already allows `data:` images, so it is unchanged).

use super::http::{same_origin, Api};
use super::{lock, plain_http_allowed, remote, valid_sha, Account, ErrCode, ForgeError, ForgeKind};
use base64::Engine;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Semaphore;

/// Largest image accepted, in bytes.
pub const MAX_IMAGE: usize = 1024 * 1024;
/// Largest width or height accepted, in pixels.
pub const MAX_SIDE: u32 = 2048;
const HIT_TTL: u64 = 7 * 24 * 3600;
const MISS_TTL: u64 = 24 * 3600;
/// Transient failures (network, timeout, rate limit, bad token): memory only.
const SKIP_TTL: u64 = 10 * 60;
const MAX_MEM: usize = 4000;
const MAX_DISK: usize = 2000;
const CONCURRENT: usize = 4;
const MAX_REMOTES: usize = 8;
/// The folder in the app data dir.
pub const CACHE_DIR: &str = "avatar-cache";

/// Input from the UI.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarReq {
    pub email: String,
    /// A commit by this author in the open repository (GitHub and Gitea look it up).
    #[serde(default)]
    pub sha: Option<String>,
    /// The open repository's remotes; only those on a connected account's server are used.
    pub remote_urls: Vec<String>,
    pub size: u32,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// What a lookup on one account came to.
#[derive(Debug, PartialEq)]
enum Outcome {
    /// `data:` URL.
    Hit(String),
    /// The server has no photo for this address.
    Miss,
    /// Couldn't tell (network, rate limit, token): try again later.
    Skip,
}

#[derive(Serialize, Deserialize)]
struct DiskEntry {
    v: u8,
    /// Lets disconnecting an account delete its photos.
    account: String,
    exp: u64,
    #[serde(default)]
    mime: Option<String>,
    #[serde(default)]
    b64: Option<String>,
}

pub struct AvatarCache {
    dir: Option<PathBuf>,
    mem: Mutex<HashMap<String, (u64, Option<String>)>>,
    blocked: Mutex<HashMap<String, Instant>>,
    gate: Semaphore,
    pruned: AtomicBool,
}

impl AvatarCache {
    pub fn new(dir: Option<PathBuf>) -> AvatarCache {
        AvatarCache {
            dir,
            mem: Mutex::new(HashMap::new()),
            blocked: Mutex::new(HashMap::new()),
            gate: Semaphore::new(CONCURRENT),
            pruned: AtomicBool::new(false),
        }
    }

    fn path(&self, key: &str) -> Option<PathBuf> {
        self.dir.as_ref().map(|d| d.join(format!("{key}.json")))
    }

    /// `Some(Some(url))` a photo, `Some(None)` a remembered miss, `None` unknown.
    fn get(&self, key: &str) -> Option<Option<String>> {
        let t = now();
        if let Some((exp, v)) = lock(&self.mem).get(key) {
            if *exp > t {
                return Some(v.clone());
            }
        }
        let path = self.path(key)?;
        let raw = std::fs::read(&path).ok()?;
        let entry: DiskEntry = serde_json::from_slice(&raw).ok()?;
        if entry.v != 1 || entry.exp <= t {
            let _ = std::fs::remove_file(&path);
            return None;
        }
        let value = match (entry.mime, entry.b64) {
            (Some(_), Some(b64)) => {
                // Checked again: the file could have been changed on disk.
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(b64.as_bytes())
                    .ok()?;
                Some(data_url(&bytes)?)
            }
            _ => None,
        };
        self.remember(key, entry.exp, value.clone());
        Some(value)
    }

    fn remember(&self, key: &str, exp: u64, value: Option<String>) {
        let mut mem = lock(&self.mem);
        if mem.len() >= MAX_MEM {
            let t = now();
            mem.retain(|_, (e, _)| *e > t);
            if mem.len() >= MAX_MEM {
                mem.clear();
            }
        }
        mem.insert(key.to_string(), (exp, value));
    }

    fn put(&self, key: &str, account: &str, outcome: &Outcome, image: Option<&[u8]>) {
        let t = now();
        let (ttl, value) = match outcome {
            Outcome::Hit(u) => (HIT_TTL, Some(u.clone())),
            Outcome::Miss => (MISS_TTL, None),
            Outcome::Skip => {
                self.remember(key, t + SKIP_TTL, None);
                return;
            }
        };
        self.remember(key, t + ttl, value);
        let Some(path) = self.path(key) else { return };
        let entry = DiskEntry {
            v: 1,
            account: account.to_string(),
            exp: t + ttl,
            mime: image.and_then(sniff).map(|(m, _, _)| m.to_string()),
            b64: image.map(|b| base64::engine::general_purpose::STANDARD.encode(b)),
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_vec(&entry) {
            let tmp = path.with_extension("tmp");
            if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        }
        self.prune_once();
    }

    /// Once per run: drop expired files, and the oldest when there are too many.
    fn prune_once(&self) {
        if self.pruned.swap(true, Ordering::Relaxed) {
            return;
        }
        let Some(dir) = &self.dir else { return };
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        let t = now();
        let mut kept = Vec::new();
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") {
                let _ = std::fs::remove_file(&p);
                continue;
            }
            let exp = std::fs::read(&p)
                .ok()
                .and_then(|b| serde_json::from_slice::<DiskEntry>(&b).ok())
                .map(|d| d.exp)
                .unwrap_or(0);
            if exp <= t {
                let _ = std::fs::remove_file(&p);
            } else {
                kept.push((exp, p));
            }
        }
        if kept.len() > MAX_DISK {
            kept.sort();
            for (_, p) in &kept[..kept.len() - MAX_DISK] {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    /// Disconnecting an account forgets its photos, in memory and on disk.
    pub fn forget_account(&self, account: &str) {
        lock(&self.mem).clear();
        lock(&self.blocked).remove(account);
        let Some(dir) = &self.dir else { return };
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for e in rd.flatten() {
            let p = e.path();
            let mine = std::fs::read(&p)
                .ok()
                .and_then(|b| serde_json::from_slice::<DiskEntry>(&b).ok())
                .is_some_and(|d| d.account == account);
            if mine {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    fn is_blocked(&self, account: &str) -> bool {
        let mut b = lock(&self.blocked);
        match b.get(account) {
            Some(until) if *until > Instant::now() => true,
            Some(_) => {
                b.remove(account);
                false
            }
            None => false,
        }
    }

    fn block(&self, account: &str, secs: u64) {
        let until = Instant::now() + Duration::from_secs(secs.clamp(60, 3600));
        lock(&self.blocked).insert(account.to_string(), until);
    }
}

/// Cache file name: a hash, so the address is not readable on disk.
fn cache_key(account: &str, email: &str, size: u32) -> String {
    let mut h = Sha256::new();
    h.update(account.as_bytes());
    h.update([0]);
    h.update(email.as_bytes());
    h.update([0]);
    h.update(size.to_string().as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Lower-cased address, or None when it doesn't look like one.
pub(crate) fn clean_email(s: &str) -> Option<String> {
    let e = s.trim().to_lowercase();
    let at = e.find('@')?;
    (e.len() <= 254
        && at > 0
        && at + 1 < e.len()
        && !e.chars().any(|c| c.is_whitespace() || c.is_control()))
    .then_some(e)
}

// ───────────── images ─────────────

fn be16(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?])))
}
fn le16(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(u16::from_le_bytes([*b.get(i)?, *b.get(i + 1)?])))
}
fn le24(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(*b.get(i)?) | u32::from(*b.get(i + 1)?) << 8 | u32::from(*b.get(i + 2)?) << 16)
}

fn jpeg_size(b: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2;
    loop {
        while *b.get(i)? != 0xFF {
            i += 1;
        }
        while *b.get(i)? == 0xFF {
            i += 1;
        }
        let m = *b.get(i)?;
        i += 1;
        if m == 0xD8 || m == 0x01 || (0xD0..=0xD7).contains(&m) {
            continue;
        }
        if m == 0xD9 || m == 0xDA {
            return None;
        }
        let len = be16(b, i)? as usize;
        if (0xC0..=0xCF).contains(&m) && m != 0xC4 && m != 0xC8 && m != 0xCC {
            return Some((be16(b, i + 5)?, be16(b, i + 3)?));
        }
        if len < 2 {
            return None;
        }
        i += len;
    }
}

/// Format and size from the header: PNG, JPEG, GIF or WebP, nothing else (no SVG, no HTML).
pub fn sniff(b: &[u8]) -> Option<(&'static str, u32, u32)> {
    let (mime, w, h) = if b.starts_with(b"\x89PNG\r\n\x1a\n") && b.get(12..16) == Some(b"IHDR") {
        let w = u32::from_be_bytes(b.get(16..20)?.try_into().ok()?);
        let h = u32::from_be_bytes(b.get(20..24)?.try_into().ok()?);
        ("image/png", w, h)
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        let (w, h) = jpeg_size(b)?;
        ("image/jpeg", w, h)
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        ("image/gif", le16(b, 6)?, le16(b, 8)?)
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        let (w, h) = match b.get(12..16)? {
            b"VP8 " if b.get(23..26) == Some(&[0x9d, 0x01, 0x2a]) => {
                (le16(b, 26)? & 0x3fff, le16(b, 28)? & 0x3fff)
            }
            b"VP8L" if *b.get(20)? == 0x2f => {
                let (b1, b2, b3, b4) = (
                    u32::from(*b.get(21)?),
                    u32::from(*b.get(22)?),
                    u32::from(*b.get(23)?),
                    u32::from(*b.get(24)?),
                );
                (
                    1 + (b1 | (b2 & 0x3f) << 8),
                    1 + ((b2 >> 6) | b3 << 2 | (b4 & 0x0f) << 10),
                )
            }
            b"VP8X" => (le24(b, 24)? + 1, le24(b, 27)? + 1),
            _ => return None,
        };
        ("image/webp", w, h)
    } else {
        return None;
    };
    ((1..=MAX_SIDE).contains(&w) && (1..=MAX_SIDE).contains(&h)).then_some((mime, w, h))
}

/// A checked image as a `data:` URL.
pub fn data_url(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_IMAGE {
        return None;
    }
    let (mime, _, _) = sniff(bytes)?;
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

/// Where a photo URL from the server may be loaded from, and whether the token goes along:
/// the account's own origin (with the token), a subdomain of its host over https, or
/// avatars.githubusercontent.com for github.com (both without). Anything else: not loaded.
fn image_target(account: &Account, raw: &str, size: u32) -> Option<(Url, bool)> {
    let base = Url::parse(account.base_url.trim_end_matches('/')).ok()?;
    let mut url = base.join(raw.trim()).ok()?;
    if !url.username().is_empty() || url.password().is_some() || raw.len() > 2048 {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let own = base.host_str()?.to_ascii_lowercase();
    let scheme_ok =
        url.scheme() == "https" || (url.scheme() == "http" && plain_http_allowed(&host));
    if !scheme_ok {
        return None;
    }
    let with_token = if same_origin(&base, &url) {
        true
    } else if url.scheme() == "https"
        && (host.ends_with(&format!(".{own}"))
            || (own == "github.com" && host == "avatars.githubusercontent.com"))
    {
        false
    } else {
        return None;
    };
    // Ask for a small image where the server understands it.
    let has = |k: &str| url.query_pairs().any(|(n, _)| n == k);
    match account.kind {
        ForgeKind::Github if !has("s") => {
            url.query_pairs_mut().append_pair("s", &size.to_string());
        }
        ForgeKind::Gitlab
            if url.path().contains("/uploads/")
                && !has("width")
                && [16, 20, 24, 26, 32, 34, 40, 48, 60, 64, 96, 120, 160].contains(&size) =>
        {
            url.query_pairs_mut()
                .append_pair("width", &size.to_string());
        }
        _ => {}
    }
    Some((url, with_token))
}

// ───────────── lookups ─────────────

#[derive(Deserialize)]
struct UserRef {
    avatar_url: Option<String>,
    #[serde(default)]
    email: Option<String>,
}
#[derive(Deserialize)]
struct GitPerson {
    email: Option<String>,
}
#[derive(Deserialize)]
struct CommitInner {
    author: Option<GitPerson>,
}
/// A commit on GitHub and Gitea: the git author plus the linked user, if any.
#[derive(Deserialize)]
struct CommitJson {
    #[serde(default)]
    sha: Option<String>,
    commit: Option<CommitInner>,
    author: Option<UserRef>,
}
#[derive(Deserialize)]
struct AvatarJson {
    avatar_url: Option<String>,
}
#[derive(Deserialize)]
struct SearchJson {
    #[serde(default)]
    data: Vec<UserRef>,
}

impl CommitJson {
    /// The user's photo when this commit is really by `email`.
    fn photo_for(self, email: &str) -> Option<String> {
        let by = self.commit?.author?.email?;
        if !by.trim().eq_ignore_ascii_case(email) {
            return None;
        }
        self.author?.avatar_url.filter(|u| !u.is_empty())
    }
}

/// `Ok(None)`: a definite "no such user/photo"; `Err`: a failure (network, rate limit, …).
fn not_found(e: ForgeError) -> Result<Option<String>, ForgeError> {
    match e.code {
        ErrCode::NotFound | ErrCode::Invalid | ErrCode::Conflict => Ok(None),
        _ => Err(e),
    }
}

async fn photo_url(
    api: &Api,
    repo: &str,
    email: &str,
    sha: Option<&str>,
    size: u32,
) -> Result<Option<String>, ForgeError> {
    match api.kind {
        ForgeKind::Gitlab => {
            let r: Result<AvatarJson, _> = api
                .get(
                    "/avatar",
                    &[("email", email.to_string()), ("size", size.to_string())],
                )
                .await;
            r.map(|a| a.avatar_url).or_else(not_found)
        }
        ForgeKind::Github => {
            let path = format!("/repos/{repo}/commits");
            if let Some(sha) = sha {
                let r: Result<Vec<CommitJson>, _> = api
                    .get(&path, &[("sha", sha.to_string()), ("per_page", "1".into())])
                    .await;
                match r {
                    Ok(list) => {
                        let first = list.into_iter().next();
                        let same = first
                            .as_ref()
                            .and_then(|c| c.sha.as_deref())
                            .is_some_and(|s| s.starts_with(sha));
                        if let Some(u) = first.filter(|_| same).and_then(|c| c.photo_for(email)) {
                            return Ok(Some(u));
                        }
                    }
                    Err(e) => {
                        not_found(e)?;
                    }
                }
            }
            let r: Result<Vec<CommitJson>, _> = api
                .get(
                    &path,
                    &[("author", email.to_string()), ("per_page", "1".into())],
                )
                .await;
            // GitHub matches the address to its user, so the commit may carry another of their
            // addresses: the linked user's photo is still the right one.
            r.map(|list| {
                list.into_iter()
                    .next()
                    .and_then(|c| c.author)
                    .and_then(|a| a.avatar_url)
                    .filter(|u| !u.is_empty())
            })
            .or_else(not_found)
        }
        ForgeKind::Gitea => {
            if let Some(sha) = sha {
                let r: Result<CommitJson, _> = api
                    .get(
                        &format!("/repos/{repo}/git/commits/{sha}"),
                        &[
                            ("stat", "false".into()),
                            ("verification", "false".into()),
                            ("files", "false".into()),
                        ],
                    )
                    .await;
                match r {
                    Ok(c) => {
                        if let Some(u) = c.photo_for(email) {
                            return Ok(Some(u));
                        }
                    }
                    Err(e) => {
                        not_found(e)?;
                    }
                }
            }
            // Matches only public addresses, and the server shows the address only then.
            let r: Result<SearchJson, _> = api
                .get(
                    "/users/search", // release-scan-allow
                    &[("q", email.to_string()), ("limit", "10".into())],
                )
                .await;
            r.map(|s| {
                s.data
                    .into_iter()
                    .find(|u| {
                        u.email
                            .as_deref()
                            .is_some_and(|e| e.trim().eq_ignore_ascii_case(email))
                    })
                    .and_then(|u| u.avatar_url)
                    .filter(|u| !u.is_empty())
            })
            .or_else(not_found)
        }
    }
}

/// One account: find the photo URL, then download and check the image.
async fn lookup(
    api: &Api,
    account: &Account,
    repo: &str,
    email: &str,
    sha: Option<&str>,
    size: u32,
) -> Result<Option<Vec<u8>>, ForgeError> {
    let Some(raw) = photo_url(api, repo, email, sha, size).await? else {
        return Ok(None);
    };
    let Some((url, with_token)) = image_target(account, &raw, size) else {
        log::debug!("avatar: photo on another host, not loaded");
        return Ok(None);
    };
    match api.get_image(url, with_token, MAX_IMAGE).await {
        Ok(Some(bytes)) if sniff(&bytes).is_some() => Ok(Some(bytes)),
        Ok(_) => Ok(None),
        Err(e) => not_found(e).map(|_| None),
    }
}

impl super::ForgeCore {
    /// A profile photo as a `data:` URL, or None (no account for these remotes, no photo, or
    /// any failure: the UI shows initials). Never an error.
    pub async fn avatar(&self, req: AvatarReq) -> Option<String> {
        let email = clean_email(&req.email)?;
        let sha = req.sha.filter(|s| valid_sha(s));
        let size = req.size.clamp(16, 256);
        let accounts = self.accounts();
        let mut seen = HashSet::new();
        for url in req.remote_urls.iter().take(MAX_REMOTES) {
            let Some((account, repo)) = remote::find_account(&accounts, url) else {
                continue;
            };
            if !seen.insert(account.id.clone()) {
                continue;
            }
            let key = cache_key(&account.id, &email, size);
            match self.avatars.get(&key) {
                Some(Some(u)) => return Some(u),
                Some(None) => continue,
                None => {}
            }
            if self.avatars.is_blocked(&account.id) {
                continue;
            }
            let Ok(_permit) = self.avatars.gate.acquire().await else {
                return None;
            };
            // Filled while this one waited?
            match self.avatars.get(&key) {
                Some(Some(u)) => return Some(u),
                Some(None) => continue,
                None => {}
            }
            if self.avatars.is_blocked(&account.id) {
                continue;
            }
            let token = match self.secrets.get(&account.id) {
                Ok(Some(t)) => t,
                _ => continue,
            };
            let Ok(api) = Api::new(account.kind, &account.base_url, token) else {
                continue;
            };
            let found = lookup(&api, account, &repo, &email, sha.as_deref(), size).await;
            match found {
                Ok(Some(bytes)) => {
                    if let Some(u) = data_url(&bytes) {
                        self.avatars
                            .put(&key, &account.id, &Outcome::Hit(u.clone()), Some(&bytes));
                        return Some(u);
                    }
                    self.avatars.put(&key, &account.id, &Outcome::Miss, None);
                }
                Ok(None) => self.avatars.put(&key, &account.id, &Outcome::Miss, None),
                Err(e) => {
                    log::debug!("avatar lookup failed: {:?}", e.code);
                    if e.code == ErrCode::RateLimited {
                        self.avatars.block(&account.id, e.retry_after.unwrap_or(60));
                    }
                    self.avatars.put(&key, &account.id, &Outcome::Skip, None);
                }
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::super::store::{MemoryStore, SecretStore};
    use super::super::{ForgeCore, NewAccount};
    use super::*;
    use std::sync::Arc;

    /// A tiny PNG header (the UI decodes; the backend only reads the header).
    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        b
    }

    #[test]
    fn sniffs_only_raster_formats_with_sane_sizes() {
        assert_eq!(sniff(&png(64, 48)), Some(("image/png", 64, 48)));
        assert_eq!(sniff(&png(0, 48)), None);
        assert_eq!(sniff(&png(4096, 64)), None);
        let gif = b"GIF89a\x40\x00\x20\x00\x00\x00";
        assert_eq!(sniff(gif), Some(("image/gif", 64, 32)));
        // JPEG: SOI, an APP0 segment, then SOF0 with 32x16.
        let jpg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00,
            0x10, 0x00, 0x20, 0x03,
        ];
        assert_eq!(sniff(&jpg), Some(("image/jpeg", 32, 16)));
        let mut vp8x = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0".to_vec();
        vp8x.extend_from_slice(&[63, 0, 0, 31, 0, 0]);
        assert_eq!(sniff(&vp8x), Some(("image/webp", 64, 32)));
        let mut vp8l = b"RIFF\0\0\0\0WEBPVP8L\0\0\0\0\x2f".to_vec();
        // width 64, height 32: (w-1) = 63 in 14 bits, (h-1) = 31 in the next 14.
        let bits: u32 = 63 | (31 << 14);
        vp8l.extend_from_slice(&bits.to_le_bytes());
        assert_eq!(sniff(&vp8l), Some(("image/webp", 64, 32)));
        assert_eq!(sniff(b"<svg xmlns='http://www.w3.org/2000/svg'/>"), None);
        assert_eq!(sniff(b"<html>"), None);
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF]), None);
        assert!(data_url(&png(8, 8))
            .unwrap()
            .starts_with("data:image/png;base64,"));
        let mut big = png(8, 8);
        big.resize(MAX_IMAGE + 1, 0);
        assert_eq!(data_url(&big), None);
    }

    fn acct(kind: ForgeKind, base: &str) -> Account {
        Account {
            id: "a1".into(),
            kind,
            base_url: base.into(),
            login: "me".into(),
            hosts: vec![],
        }
    }

    #[test]
    fn photos_load_only_from_the_account_server() {
        let gh = acct(ForgeKind::Github, "https://github.com");
        let (u, tok) =
            image_target(&gh, "https://avatars.githubusercontent.com/u/9?v=4", 64).unwrap();
        assert_eq!(
            u.as_str(),
            "https://avatars.githubusercontent.com/u/9?v=4&s=64"
        );
        assert!(!tok);
        assert!(image_target(&gh, "https://secure.gravatar.com/avatar/abc", 64).is_none());
        assert!(image_target(&gh, "http://avatars.githubusercontent.com/u/9", 64).is_none());

        let gl = acct(ForgeKind::Gitlab, "https://git.example.com/gitlab");
        let (u, tok) = image_target(
            &gl,
            "https://git.example.com/gitlab/uploads/-/system/user/avatar/3/a.png",
            64,
        )
        .unwrap();
        assert!(tok);
        assert!(u.as_str().ends_with("a.png?width=64"));
        // A relative path is resolved against the server.
        assert!(image_target(&gl, "/gitlab/uploads/x.png", 64).unwrap().1);
        // GitLab's Gravatar fallback for unknown addresses is not loaded.
        assert!(image_target(
            &gl,
            "https://www.gravatar.com/avatar/abc?s=64&d=identicon",
            64
        )
        .is_none());
        assert!(image_target(&gl, "https://git.example.com.evil.test/a.png", 64).is_none());
        assert!(image_target(&gl, "https://user:pw@git.example.com/a.png", 64).is_none());
        // A subdomain over https, without the token.
        assert!(
            !image_target(&gl, "https://cdn.git.example.com/a.png", 64)
                .unwrap()
                .1
        );

        let gt = acct(ForgeKind::Gitea, "http://localhost:3000");
        let (u, tok) = image_target(&gt, "http://localhost:3000/avatars/abc", 64).unwrap();
        assert!(tok);
        assert_eq!(u.as_str(), "http://localhost:3000/avatars/abc");
        assert!(image_target(&gt, "http://localhost:3001/avatars/abc", 64).is_none());
    }

    #[test]
    fn emails_are_checked_and_keys_hide_them() {
        assert_eq!(clean_email(" A@B.c ").as_deref(), Some("a@b.c"));
        assert_eq!(clean_email("nobody"), None);
        assert_eq!(clean_email("@x"), None);
        assert_eq!(clean_email("a b@x"), None);
        let k = cache_key("a1", "a@b.c", 64);
        assert_eq!(k.len(), 64);
        assert!(!k.contains('@'));
        assert_ne!(k, cache_key("a2", "a@b.c", 64));
        assert_ne!(k, cache_key("a1", "a@b.c", 96));
    }

    fn tmp_dir(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("ratatosk-avatar-{name}-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn disk_cache_round_trips_expires_and_forgets_accounts() {
        let dir = tmp_dir("disk");
        let c = AvatarCache::new(Some(dir.clone()));
        let img = png(8, 8);
        let url = data_url(&img).unwrap();
        c.put("k1", "a1", &Outcome::Hit(url.clone()), Some(&img));
        c.put("k2", "a2", &Outcome::Miss, None);
        c.put("k3", "a1", &Outcome::Skip, None);
        // A fresh cache (next run) reads hits and misses from disk; skips were memory only.
        let c2 = AvatarCache::new(Some(dir.clone()));
        assert_eq!(c2.get("k1"), Some(Some(url)));
        assert_eq!(c2.get("k2"), Some(None));
        assert_eq!(c2.get("k3"), None);
        // A file changed on disk into something that isn't an image is dropped.
        let bad = DiskEntry {
            v: 1,
            account: "a1".into(),
            exp: now() + 100,
            mime: Some("image/svg+xml".into()),
            b64: Some(base64::engine::general_purpose::STANDARD.encode(b"<svg/>")),
        };
        std::fs::write(dir.join("k4.json"), serde_json::to_vec(&bad).unwrap()).unwrap();
        assert_eq!(AvatarCache::new(Some(dir.clone())).get("k4"), None);
        // Expired entries are deleted when read.
        let old = DiskEntry {
            v: 1,
            account: "a1".into(),
            exp: now() - 1,
            mime: None,
            b64: None,
        };
        std::fs::write(dir.join("k5.json"), serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(c2.get("k5"), None);
        assert!(!dir.join("k5.json").exists());
        c2.forget_account("a1");
        assert!(!dir.join("k1.json").exists());
        assert!(dir.join("k2.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ───── against a local mock server ─────

    struct Hit {
        path: String,
        query: String,
        token: Option<String>,
    }

    type Route = dyn Fn(&str, &str) -> (u16, Vec<u8>, Vec<(String, String)>) + Send + Sync;

    struct Srv {
        base: String,
        log: Arc<Mutex<Vec<Hit>>>,
    }

    impl Srv {
        fn start(route: impl FnOnce(String) -> Box<Route>) -> Srv {
            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            let port = server.server_addr().to_ip().unwrap().port();
            let base = format!("http://127.0.0.1:{port}");
            let route = route(base.clone());
            let log = Arc::new(Mutex::new(Vec::new()));
            let log2 = log.clone();
            std::thread::spawn(move || {
                for rq in server.incoming_requests() {
                    let url = rq.url().to_string();
                    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
                    let token = rq
                        .headers()
                        .iter()
                        .find(|h| h.field.equiv("authorization") || h.field.equiv("private-token"))
                        .map(|h| h.value.as_str().to_string());
                    lock(&log2).push(Hit {
                        path: path.into(),
                        query: query.into(),
                        token,
                    });
                    let (status, body, headers) = route(path, query);
                    let mut resp = tiny_http::Response::from_data(body).with_status_code(status);
                    for (k, v) in headers {
                        resp.add_header(tiny_http::Header::from_bytes(k, v).unwrap());
                    }
                    let _ = rq.respond(resp);
                }
            });
            Srv { base, log }
        }
        fn count(&self, path: &str) -> usize {
            lock(&self.log).iter().filter(|h| h.path == path).count()
        }
        fn total(&self) -> usize {
            lock(&self.log).len()
        }
    }

    fn j(v: serde_json::Value) -> (u16, Vec<u8>, Vec<(String, String)>) {
        (200, v.to_string().into_bytes(), vec![])
    }

    const TOKEN: &str = "tok_secret_123456";

    async fn core_with(kind: ForgeKind, base: &str, dir: Option<PathBuf>) -> ForgeCore {
        let core = ForgeCore::new(None, Arc::new(MemoryStore::default())).with_avatar_dir(dir);
        core.add_account(NewAccount {
            kind,
            base_url: base.into(),
            token: TOKEN.into(),
            hosts: vec![],
        })
        .await
        .unwrap();
        core
    }

    fn req(email: &str, sha: Option<&str>, remote: &str) -> AvatarReq {
        AvatarReq {
            email: email.into(),
            sha: sha.map(Into::into),
            remote_urls: vec![remote.into()],
            size: 64,
        }
    }

    fn user_json() -> serde_json::Value {
        serde_json::json!({"login": "me", "username": "me"})
    }

    #[tokio::test]
    async fn gitlab_looks_up_by_email_and_caches() {
        let dir = tmp_dir("gl");
        let srv = Srv::start(|base| {
            Box::new(move |path, query| match path {
                "/api/v4/user" => j(user_json()),
                "/api/v4/avatar" if query.contains("email=ann%40corp.example") => j(
                    serde_json::json!({"avatar_url": format!("{base}/uploads/-/system/user/avatar/1/ann.png")}),
                ),
                // Unknown address: GitLab answers with a Gravatar link.
                "/api/v4/avatar" => j(
                    serde_json::json!({"avatar_url": "https://www.gravatar.com/avatar/x?s=64&d=identicon"}),
                ),
                "/uploads/-/system/user/avatar/1/ann.png" => (200, png(64, 64), vec![]),
                _ => (404, b"{}".to_vec(), vec![]),
            })
        });
        let core = core_with(ForgeKind::Gitlab, &srv.base, Some(dir.clone())).await;
        let remote = format!("{}/team/app.git", srv.base);
        let photo = core
            .avatar(req("Ann@Corp.Example", None, &remote))
            .await
            .unwrap();
        assert!(photo.starts_with("data:image/png;base64,"));
        assert!(lock(&srv.log).iter().any(|h| h.path.ends_with("ann.png")
            && h.query == "width=64"
            && h.token.as_deref() == Some(TOKEN)));
        assert_eq!(
            core.avatar(req("bob@corp.example", None, &remote)).await,
            None
        );
        // Cached: no second lookup, hit or miss, even after a restart (disk).
        let n = srv.total();
        assert!(core
            .avatar(req("ann@corp.example", None, &remote))
            .await
            .is_some());
        assert_eq!(
            core.avatar(req("bob@corp.example", None, &remote)).await,
            None
        );
        // Next run: same account, fresh memory.
        let secrets = Arc::new(MemoryStore::default());
        let accounts = core.accounts();
        secrets.set(&accounts[0].id, TOKEN).unwrap();
        let core2 = ForgeCore::new(None, secrets).with_avatar_dir(Some(dir.clone()));
        *lock(&core2.accounts) = Some(accounts);
        assert!(core2
            .avatar(req("ann@corp.example", None, &remote))
            .await
            .is_some());
        assert_eq!(srv.total(), n);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn no_request_for_remotes_on_other_hosts() {
        let srv = Srv::start(|_| Box::new(|_, _| j(user_json())));
        let core = core_with(ForgeKind::Gitlab, &srv.base, None).await;
        let n = srv.total();
        // A company address with a remote on another server: never sent to this account.
        let other = "git@git.other.example:team/app.git";
        assert_eq!(
            core.avatar(req("ann@corp.example", None, other)).await,
            None
        );
        assert_eq!(srv.total(), n);
        // Not an address: nothing sent either.
        let remote = format!("{}/team/app.git", srv.base);
        assert_eq!(core.avatar(req("not-an-email", None, &remote)).await, None);
        assert_eq!(srv.total(), n);
    }

    #[tokio::test]
    async fn github_uses_the_commit_then_the_author_filter() {
        let cdn = Srv::start(|_| Box::new(|_, _| (200, png(64, 64), vec![])));
        let cdn_base = cdn.base.clone();
        let sha = "a".repeat(40);
        let sha2 = sha.clone();
        let srv = Srv::start(move |base| {
            Box::new(move |path, query| match path {
                "/api/v3/user" => j(user_json()),
                "/api/v3/repos/octo/app/commits" if query.contains(&format!("sha={sha2}")) => {
                    j(serde_json::json!([{
                        "sha": sha2,
                        "commit": {"author": {"email": "ann@corp.example"}},
                        "author": {"avatar_url": format!("{base}/avatars/u/1?v=4")}
                    }]))
                }
                "/api/v3/repos/octo/app/commits" if query.contains("author=bob%40corp.example") => {
                    j(serde_json::json!([{
                        "sha": "b".repeat(40),
                        "commit": {"author": {"email": "bob@users.noreply.example"}},
                        "author": {"avatar_url": format!("{base}/avatars/u/2?v=4")}
                    }]))
                }
                // A photo on a host that isn't the account's: must not be loaded.
                "/api/v3/repos/octo/app/commits" if query.contains("author=eve%40corp.example") => {
                    j(serde_json::json!([{
                        "sha": "c".repeat(40),
                        "commit": {"author": {"email": "eve@corp.example"}},
                        "author": {"avatar_url": format!("{cdn_base}/u/3")}
                    }]))
                }
                "/api/v3/repos/octo/app/commits" => j(serde_json::json!([])),
                p if p.starts_with("/avatars/u/") => (200, png(64, 64), vec![]),
                _ => (404, b"{}".to_vec(), vec![]),
            })
        });
        let core = core_with(ForgeKind::Github, &srv.base, None).await;
        let remote = format!("{}/octo/app.git", srv.base);
        assert!(core
            .avatar(req("ann@corp.example", Some(&sha), &remote))
            .await
            .is_some());
        assert_eq!(srv.count("/api/v3/repos/octo/app/commits"), 1);
        // The SHA belongs to someone else: that photo is not used, the author filter decides.
        assert_eq!(
            core.avatar(req("zed@corp.example", Some(&sha), &remote))
                .await,
            None
        );
        assert!(core
            .avatar(req("bob@corp.example", None, &remote))
            .await
            .is_some());
        assert_eq!(
            core.avatar(req("eve@corp.example", None, &remote)).await,
            None
        );
        assert_eq!(cdn.total(), 0);
        assert!(lock(&srv.log)
            .iter()
            .any(|h| h.path == "/avatars/u/2" && h.query == "v=4&s=64"));
    }

    #[tokio::test]
    async fn rate_limits_back_off_and_are_not_cached_as_misses() {
        let srv = Srv::start(|_| {
            Box::new(|path, _| match path {
                "/api/v1/user" => j(user_json()),
                _ => (
                    429,
                    b"{}".to_vec(),
                    vec![("Retry-After".into(), "120".into())],
                ),
            })
        });
        let core = core_with(ForgeKind::Gitea, &srv.base, None).await;
        let remote = format!("{}/team/app.git", srv.base);
        assert_eq!(
            core.avatar(req("a@corp.example", None, &remote)).await,
            None
        );
        let n = srv.total();
        // Blocked: other addresses don't hit the server until the limit resets.
        assert_eq!(
            core.avatar(req("b@corp.example", None, &remote)).await,
            None
        );
        assert_eq!(
            core.avatar(req("c@corp.example", None, &remote)).await,
            None
        );
        assert_eq!(srv.total(), n);
    }

    #[tokio::test]
    async fn gitea_uses_the_commit_then_exact_public_email() {
        let sha = "d".repeat(40);
        let sha2 = sha.clone();
        let srv = Srv::start(move |base| {
            Box::new(move |path, query| {
                if path == format!("/api/v1/repos/team/app/git/commits/{sha2}") {
                    return j(serde_json::json!({
                        "sha": sha2,
                        "commit": {"author": {"email": "ann@corp.example"}},
                        "author": {"avatar_url": format!("{base}/avatars/ann")}
                    }));
                }
                match path {
                    "/api/v1/user" => j(user_json()),
                    "/api/v1/users/search" if query.contains("q=bob%40corp.example") => {
                        j(serde_json::json!({"ok": true, "data": [
                            {"login": "bobby", "email": "bobby@corp.example", "avatar_url": format!("{base}/avatars/bobby")},
                            {"login": "bob", "email": "bob@corp.example", "avatar_url": format!("{base}/avatars/bob")}
                        ]}))
                    }
                    "/api/v1/users/search" => j(serde_json::json!({"ok": true, "data": [
                        {"login": "x", "email": "", "avatar_url": format!("{base}/avatars/x")}
                    ]})),
                    // An avatar that isn't an image.
                    "/avatars/bob" => (200, b"<svg/>".to_vec(), vec![]),
                    p if p.starts_with("/avatars/") => (200, png(32, 32), vec![]),
                    _ => (404, b"{}".to_vec(), vec![]),
                }
            })
        });
        let core = core_with(ForgeKind::Gitea, &srv.base, None).await;
        let remote = format!("{}/team/app.git", srv.base);
        assert!(core
            .avatar(req("ann@corp.example", Some(&sha), &remote))
            .await
            .is_some());
        assert_eq!(srv.count("/api/v1/users/search"), 0);
        // Search hit with the exact address, but the "image" is SVG: no photo.
        assert_eq!(
            core.avatar(req("bob@corp.example", None, &remote)).await,
            None
        );
        assert_eq!(srv.count("/avatars/bobby"), 0);
        // Hidden address in the result: not a match.
        assert_eq!(
            core.avatar(req("carl@corp.example", None, &remote)).await,
            None
        );
        assert_eq!(srv.count("/avatars/x"), 0);
    }
}
