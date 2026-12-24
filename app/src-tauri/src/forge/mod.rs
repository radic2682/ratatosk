//! Pull requests, merge requests and issues on GitHub (and Enterprise), GitLab (and self-hosted)
//! and Gitea/Forgejo. Opt-in: nothing here touches the network until the user connects an
//! account, and then only for the forge that serves the open repository's remote.
//!
//! Tokens go to the OS credential store (`store::KeyringStore`) and stay in Rust; the UI only
//! ever sees account ids, kinds, server URLs and logins. Requests run here, not in the webview,
//! so the CSP is unchanged.
//!
//! Bridge commands: `forge_accounts`, `forge_add_account`, `forge_remove_account`,
//! `forge_set_account_hosts`, `forge_detect`, `forge_list_prs`, `forge_pr_detail`,
//! `forge_create_pr`, `forge_list_issues`, `forge_checkout_pr`, `forge_avatar`, `forge_list_repos`,
//! `forge_open_view`, `forge_cancel_view`, and the review commands in [`review`] (see docs/spec.md).

pub mod avatar;
mod gitea;
mod github;
mod gitlab;
pub mod http;
pub mod launchpad;
pub mod remote;
pub mod repos;
pub mod review;
pub mod store;
pub mod view;

use http::Api;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use store::{KeyringStore, SecretStore};
use tauri::{AppHandle, Manager, Runtime, State};

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ───────────── types ─────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForgeKind {
    Github,
    Gitlab,
    /// Gitea and Forgejo (same API).
    Gitea,
}

/// A connected account. Saved to a file; holds no secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub kind: ForgeKind,
    /// Web address of the server (`https://github.com`, `https://git.example.com/gitlab`).
    pub base_url: String,
    pub login: String,
    /// Extra host names that mean this server in remotes (ssh aliases, other names).
    #[serde(default)]
    pub hosts: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrState {
    Open,
    Closed,
    Merged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckState {
    Success,
    Failure,
    Pending,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewState {
    Approved,
    ChangesRequested,
    None,
}

/// Which items a list asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ListState {
    #[default]
    Open,
    Closed,
    All,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrSummary {
    pub number: u64,
    pub title: String,
    pub author: String,
    pub state: PrState,
    pub draft: bool,
    /// Source branch name (in `head_repo` when that is a fork).
    pub head: String,
    pub base: String,
    pub head_sha: Option<String>,
    pub updated_at: String,
    pub web_url: Option<String>,
    /// CI state; lists fill it for the first few open items only.
    pub checks: Option<CheckState>,
    pub comments: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrList {
    pub items: Vec<PrSummary>,
    /// More items exist than were read.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    pub state: CheckState,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDetail {
    #[serde(flatten)]
    pub summary: PrSummary,
    /// Markdown source as written; the UI renders it as text with basic formatting.
    pub body: String,
    pub created_at: String,
    pub review: ReviewState,
    pub check_list: Vec<Check>,
    pub comment_count: u64,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub changed_files: Option<u64>,
    pub mergeable: Option<bool>,
    /// `owner/repo` of the source when it is a fork.
    pub head_repo: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub number: u64,
    pub title: String,
    pub author: String,
    /// "open" or "closed".
    pub state: String,
    pub labels: Vec<String>,
    pub comments: u64,
    pub updated_at: String,
    pub web_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueList {
    pub items: Vec<Issue>,
    pub truncated: bool,
}

/// A remote of the open repository, as the UI knows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteIn {
    pub name: String,
    pub url: Option<String>,
}

/// What a remote points at (no network involved).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteForge {
    pub name: String,
    pub url: String,
    pub host: String,
    /// Known from a connected account, or from a public host (github.com, gitlab.com, codeberg.org).
    pub kind: Option<ForgeKind>,
    pub account_id: Option<String>,
    pub repo: Option<String>,
    pub web_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRemote {
    pub name: String,
    pub url: String,
}

/// How the UI checks out a PR with the server's requests: `AddRemote` (only when `add_remote`
/// is set), `Fetch { remote, refspecs: fetch_refspecs }`, then
/// `CreateBranch { name: branch, start: remote_branch, checkout: true }`.
///
/// The preferred plan fetches the forge's PR head ref from the base remote
/// (`+refs/pull/7/head:refs/remotes/origin/pr/7`), so it works when the fork was deleted and
/// needs no new remote. If that fetch fails (a server that hides the PR refs), the UI runs
/// `fallback`, the same three steps against the source repository's branch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutPlan {
    pub number: u64,
    /// The forge's own ref for the PR head (`pull/7/head`, GitLab `merge-requests/7/head`).
    pub refspec: String,
    /// Remote to fetch (an existing one, or `add_remote.name`).
    pub remote: String,
    pub add_remote: Option<NewRemote>,
    /// Explicit refspecs for `Fetch`; empty means the remote's configured ones.
    pub fetch_refspecs: Vec<String>,
    /// `remote/...` to start the local branch from (`origin/pr/7`, or `fork/topic` in a fallback).
    pub remote_branch: String,
    /// Suggested local branch name (the source branch); the UI picks another if it is taken.
    pub branch: String,
    /// The source-repository route, when there is one (absent when the fork was deleted).
    pub fallback: Option<CheckoutFallback>,
}

/// Fetching the PR's source branch itself: `AddRemote` when set, `Fetch { remote }`, then
/// `CreateBranch { start: remote_branch }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutFallback {
    pub remote: String,
    pub add_remote: Option<NewRemote>,
    pub remote_branch: String,
}

// ───────────── errors ─────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrCode {
    NoAccount,
    Auth,
    Forbidden,
    NotFound,
    RateLimited,
    Network,
    Timeout,
    Invalid,
    Conflict,
    Server,
    Storage,
    Cancelled,
}

/// What a forge command rejects with: a short sentence for the UI, plus the server's own text
/// (untrusted, shown under 자세히) and, when rate limited, seconds to wait.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeError {
    pub code: ErrCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<u64>,
}

impl std::fmt::Display for ForgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl ForgeError {
    pub fn new(code: ErrCode, detail: impl Into<String>) -> ForgeError {
        let detail = detail.into();
        let message = match code {
            ErrCode::NoAccount => tr!(
                "이 저장소의 서버에 연결된 계정이 없습니다. 설정의 계정에서 연결하세요.",
                "No account is connected for this repository's server. Connect one in Settings, Accounts."
            ),
            ErrCode::Auth => tr!(
                "토큰이 맞지 않거나 만료되었습니다. 새 토큰으로 계정을 다시 연결하세요.",
                "The token is wrong or expired. Connect the account again with a new token."
            ),
            ErrCode::Forbidden => tr!(
                "권한이 없습니다. 토큰의 권한 범위를 확인하세요.",
                "Not allowed. Check the token's scopes."
            ),
            ErrCode::NotFound => tr!(
                "찾지 못했습니다. 저장소 주소와 토큰의 권한을 확인하세요.",
                "Not found. Check the repository address and the token's access."
            ),
            ErrCode::RateLimited => tr!(
                "요청이 너무 많아 서버가 잠시 막았습니다. 잠시 뒤에 다시 시도하세요.",
                "The server is limiting requests. Try again in a moment."
            ),
            ErrCode::Network => tr!(
                "서버에 연결하지 못했습니다. 주소와 네트워크를 확인하세요.",
                "Couldn't reach the server. Check the address and the network."
            ),
            ErrCode::Timeout => tr!(
                "서버가 제때 답하지 않았습니다. 다시 시도하세요.",
                "The server didn't answer in time. Try again."
            ),
            ErrCode::Invalid => tr!(
                "서버가 요청을 거절했습니다. 자세히를 열어 이유를 확인하세요.",
                "The server refused the request. Open Details to see why."
            ),
            ErrCode::Conflict => tr!(
                "이미 있거나 지금 상태와 맞지 않습니다. 자세히를 확인하세요.",
                "It already exists or doesn't fit the current state. See Details."
            ),
            ErrCode::Server => tr!(
                "서버에서 오류가 났습니다. 잠시 뒤에 다시 시도하세요.",
                "The server had an error. Try again later."
            ),
            ErrCode::Storage => tr!(
                "운영체제의 자격 증명 저장소를 쓰지 못했습니다. 토큰은 파일에 저장하지 않습니다.",
                "Couldn't use the system credential store. Tokens are never saved to a file."
            ),
            ErrCode::Cancelled => tr!("취소했습니다.", "Cancelled."),
        };
        ForgeError {
            code,
            message: message.into(),
            detail: (!detail.is_empty()).then_some(detail),
            retry_after: None,
        }
    }
    pub fn with_message(mut self, m: &str) -> ForgeError {
        self.message = m.into();
        self
    }
    pub fn from_status(status: u16, detail: Option<String>) -> ForgeError {
        let code = match status {
            401 => ErrCode::Auth,
            403 => ErrCode::Forbidden,
            404 => ErrCode::NotFound,
            409 => ErrCode::Conflict,
            400 | 405 | 410 | 413 | 422 => ErrCode::Invalid,
            300..=399 => ErrCode::Invalid,
            _ => ErrCode::Server,
        };
        let detail = match detail {
            Some(d) => format!("HTTP {status}: {d}"),
            None => format!("HTTP {status}"),
        };
        ForgeError::new(code, detail)
    }
    pub fn rate_limited(secs: u64) -> ForgeError {
        let mut e = ForgeError::new(ErrCode::RateLimited, "");
        e.retry_after = Some(secs);
        e
    }
    pub fn network(detail: String) -> ForgeError {
        ForgeError::new(ErrCode::Network, detail)
    }
    pub fn timeout() -> ForgeError {
        ForgeError::new(ErrCode::Timeout, "")
    }
    pub fn storage(detail: String) -> ForgeError {
        ForgeError::new(ErrCode::Storage, detail)
    }
    pub fn no_account() -> ForgeError {
        ForgeError::new(ErrCode::NoAccount, "")
    }
    pub fn invalid_url() -> ForgeError {
        ForgeError::new(ErrCode::Invalid, "").with_message(tr!(
            "서버 주소가 올바르지 않습니다. https://로 시작하는 주소를 넣으세요.",
            "The server address isn't valid. Enter an address that starts with https://."
        ))
    }
    pub fn bad_input(m: &str) -> ForgeError {
        ForgeError::new(ErrCode::Invalid, "").with_message(m)
    }
}

// ───────────── shared helpers for the forge modules ─────────────

/// A web link from a server is shown only when it is plain http(s).
pub(crate) fn web_link(s: Option<String>) -> Option<String> {
    s.filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .filter(|u| u.len() < 2048 && !u.contains(char::is_whitespace))
}

pub(crate) fn valid_sha(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// Branch names accepted from a forge before they go into a git request.
pub(crate) fn valid_branch(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 250
        && !s.starts_with('-')
        && !s.contains("..")
        && !s.ends_with('/')
        && !s.ends_with(".lock")
        && s.chars()
            .all(|c| !c.is_control() && !" ~^:?*[\\".contains(c))
}

/// Combines several check states: any failure, then any pending, then any success.
pub(crate) fn combine_checks(states: impl IntoIterator<Item = CheckState>) -> CheckState {
    let mut out = CheckState::None;
    for s in states {
        out = match (out, s) {
            (CheckState::Failure, _) | (_, CheckState::Failure) => CheckState::Failure,
            (CheckState::Pending, _) | (_, CheckState::Pending) => CheckState::Pending,
            (CheckState::Success, _) | (_, CheckState::Success) => CheckState::Success,
            _ => CheckState::None,
        };
    }
    out
}

/// Latest decisive review per reviewer: any "changes requested" wins over approvals.
/// `reviews` are (login, state) oldest first; states are upper case API names.
pub(crate) fn reduce_reviews(reviews: &[(String, String)]) -> ReviewState {
    let mut last: Vec<(String, ReviewState)> = Vec::new();
    for (login, state) in reviews {
        let s = match state.to_ascii_uppercase().as_str() {
            "APPROVED" => ReviewState::Approved,
            "CHANGES_REQUESTED" | "REQUEST_CHANGES" => ReviewState::ChangesRequested,
            "DISMISSED" => ReviewState::None,
            _ => continue,
        };
        match last.iter_mut().find(|(l, _)| l == login) {
            Some(e) => e.1 = s,
            None => last.push((login.clone(), s)),
        }
    }
    if last
        .iter()
        .any(|(_, s)| *s == ReviewState::ChangesRequested)
    {
        ReviewState::ChangesRequested
    } else if last.iter().any(|(_, s)| *s == ReviewState::Approved) {
        ReviewState::Approved
    } else {
        ReviewState::None
    }
}

/// How many open items in a list get their CI state looked up (one or two requests each).
pub(crate) const LIST_CHECKS: usize = 10;

/// A name for a remote added for a fork: the fork owner, made safe and unique.
fn fork_remote_name(owner: &str, taken: &[RemoteIn]) -> String {
    let base: String = owner
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let base = base.trim_matches('-');
    let base = if base.is_empty() { "fork" } else { base };
    let mut name = base.to_string();
    let mut n = 2;
    while taken.iter().any(|r| r.name == name) {
        name = format!("{base}-{n}");
        n += 1;
    }
    name
}

/// Where a PR's source lives, as the forge modules report it.
pub(crate) struct PrSource {
    pub number: u64,
    pub refspec: String,
    pub branch: String,
    /// `owner/repo` of the source.
    pub repo: String,
    /// Clone URLs of the source repository (absent when it was deleted).
    pub ssh_url: Option<String>,
    pub http_url: Option<String>,
}

/// Turns a PR source into fetch steps against the repository's remotes.
fn plan_checkout(
    account: &Account,
    base_remote: &RemoteIn,
    remotes: &[RemoteIn],
    src: PrSource,
) -> Result<CheckoutPlan, ForgeError> {
    if !valid_branch(&src.branch) {
        return Err(ForgeError::bad_input(tr!(
            "이 PR의 브랜치 이름은 쓸 수 없습니다.",
            "This pull request's branch name can't be used."
        )));
    }
    let fallback = source_route(account, base_remote, remotes, &src);
    // The PR head ref lives in the base repository: `pull/7/head` → `refs/pull/7/head`.
    let pr_ref = format!("refs/{}", src.refspec);
    let dst = format!("refs/remotes/{}/pr/{}", base_remote.name, src.number);
    let spec = format!("+{pr_ref}:{dst}");
    let base_ok = !base_remote.name.is_empty()
        && valid_branch(&base_remote.name)
        && !base_remote.name.contains('/')
        && ratatosk_protocol::check_fetch_refspec(&spec).is_ok();
    if base_ok {
        return Ok(CheckoutPlan {
            number: src.number,
            refspec: src.refspec,
            remote: base_remote.name.clone(),
            add_remote: None,
            fetch_refspecs: vec![spec],
            remote_branch: format!("{}/pr/{}", base_remote.name, src.number),
            branch: src.branch,
            fallback: fallback.ok(),
        });
    }
    let f = fallback?;
    Ok(CheckoutPlan {
        number: src.number,
        refspec: src.refspec,
        remote: f.remote,
        add_remote: f.add_remote,
        fetch_refspecs: Vec::new(),
        remote_branch: f.remote_branch,
        branch: src.branch,
        fallback: None,
    })
}

/// The PR's source repository as a remote: an existing one, or a new one to add.
fn source_route(
    account: &Account,
    base_remote: &RemoteIn,
    remotes: &[RemoteIn],
    src: &PrSource,
) -> Result<CheckoutFallback, ForgeError> {
    let existing = remotes.iter().find(|r| {
        !src.repo.is_empty()
            && r.url
                .as_deref()
                .is_some_and(|u| remote::same_repo(account, u, &src.repo))
    });
    let (remote, add_remote) = match existing {
        Some(r) => (r.name.clone(), None),
        None => {
            // Same scheme as the remote the PR was opened on: ssh keys or https credentials
            // the server already uses for it.
            let base_http = base_remote
                .url
                .as_deref()
                .and_then(remote::parse_remote)
                .is_some_and(|r| r.http);
            let url = if base_http {
                src.http_url.clone().or_else(|| src.ssh_url.clone())
            } else {
                src.ssh_url.clone().or_else(|| src.http_url.clone())
            };
            let Some(url) = url.filter(|u| !u.starts_with('-') && !u.contains(char::is_whitespace))
            else {
                return Err(ForgeError::new(ErrCode::NotFound, "").with_message(tr!(
                    "PR의 원본 저장소가 지워져 받을 수 없습니다.",
                    "The pull request's source repository was deleted, so it can't be fetched."
                )));
            };
            let owner = src.repo.split('/').next().unwrap_or("fork");
            let name = fork_remote_name(owner, remotes);
            (name.clone(), Some(NewRemote { name, url }))
        }
    };
    Ok(CheckoutFallback {
        remote_branch: format!("{remote}/{}", src.branch),
        remote,
        add_remote,
    })
}

// ───────────── core (no Tauri; tests drive it directly) ─────────────

pub struct ForgeCore {
    path: Option<PathBuf>,
    accounts: Mutex<Option<Vec<Account>>>,
    secrets: Arc<dyn SecretStore>,
    avatars: avatar::AvatarCache,
    repos: repos::RepoCache,
    /// Where the read-only views keep their bare copies (see [`view`]); `None`: no views.
    view_dir: Option<PathBuf>,
    view_jobs: Arc<view::ViewJobs>,
}

/// Input to `add_account`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAccount {
    pub kind: ForgeKind,
    pub base_url: String,
    pub token: String,
    #[serde(default)]
    pub hosts: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPr {
    pub remote_url: String,
    /// Remote that holds `head` when it differs from `remote_url` (a fork).
    #[serde(default)]
    pub head_remote_url: Option<String>,
    pub head: String,
    pub base: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub draft: bool,
}

/// Hosts where plain http is allowed: loopback and private-LAN servers (10/8, 172.16/12,
/// 192.168/16, `*.local`, localhost). Self-hosted forges there often have no certificate; the
/// account dialog warns that the token then travels unencrypted on the local network.
pub fn plain_http_allowed(host: &str) -> bool {
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
            std::net::IpAddr::V6(v6) => v6.is_loopback(),
        };
    }
    false
}

/// Normalizes the server address the user typed. https only, except plain http for loopback
/// and private-LAN hosts (see [`plain_http_allowed`]), so a token never crosses the internet in
/// clear text.
pub fn normalize_base_url(kind: ForgeKind, input: &str) -> Result<String, ForgeError> {
    let mut s = input.trim().trim_end_matches('/').to_string();
    if s.is_empty() {
        return Ok(match kind {
            ForgeKind::Github => "https://github.com".into(),
            ForgeKind::Gitlab => "https://gitlab.com".into(),
            ForgeKind::Gitea => return Err(ForgeError::invalid_url()),
        });
    }
    if !s.contains("://") {
        s = format!("https://{s}");
    }
    let url = reqwest::Url::parse(&s).map_err(|_| ForgeError::invalid_url())?;
    let host = url
        .host_str()
        .ok_or_else(ForgeError::invalid_url)?
        .to_ascii_lowercase();
    match url.scheme() {
        "https" => {}
        "http" if plain_http_allowed(&host) => {}
        _ => return Err(ForgeError::invalid_url()),
    }
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return Err(ForgeError::invalid_url());
    }
    let mut out = format!("{}://{}", url.scheme(), host);
    if let Some(p) = url.port() {
        out.push_str(&format!(":{p}"));
    }
    let path = url.path().trim_matches('/');
    // People paste the API address; keep the web address.
    let path = path
        .strip_suffix("api/v4")
        .or_else(|| path.strip_suffix("api/v3"))
        .or_else(|| path.strip_suffix("api/v1"))
        .unwrap_or(path)
        .trim_matches('/');
    if kind == ForgeKind::Github && host == "api.github.com" {
        return Ok("https://github.com".into());
    }
    if !path.is_empty() {
        out.push('/');
        out.push_str(path);
    }
    Ok(out)
}

fn clean_hosts(hosts: &[String]) -> Result<Vec<String>, ForgeError> {
    let mut out: Vec<String> = Vec::new();
    for h in hosts {
        let h = h.trim().to_ascii_lowercase();
        if h.is_empty() {
            continue;
        }
        if h.len() > 253
            || !h
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))
        {
            return Err(ForgeError::bad_input(tr!(
                "호스트 이름이 올바르지 않습니다. 영문, 숫자와 - . _ 만 됩니다.",
                "A host name isn't valid. Use letters, digits and - . _ only."
            )));
        }
        if !out.contains(&h) {
            out.push(h);
        }
    }
    if out.len() > 20 {
        return Err(ForgeError::bad_input(tr!(
            "호스트 이름은 20개까지 넣을 수 있습니다.",
            "Up to 20 host names."
        )));
    }
    Ok(out)
}

/// `/user`: GitHub and Gitea say `login` (Gitea also `username`), GitLab `username`.
#[derive(Deserialize)]
struct UserJson {
    login: Option<String>,
    username: Option<String>,
}

impl ForgeCore {
    /// `path`: the accounts file; `None` keeps accounts in memory only.
    pub fn new(path: Option<PathBuf>, secrets: Arc<dyn SecretStore>) -> ForgeCore {
        ForgeCore {
            path,
            accounts: Mutex::new(None),
            secrets,
            avatars: avatar::AvatarCache::new(None),
            repos: repos::RepoCache::default(),
            view_dir: None,
            view_jobs: Arc::new(view::ViewJobs::default()),
        }
    }

    /// Keeps the read-only views' bare copies in this folder.
    pub fn with_view_dir(mut self, dir: Option<PathBuf>) -> ForgeCore {
        self.view_dir = dir;
        self
    }

    /// Keeps profile photos (see [`avatar`]) in this folder too; `None`: memory only.
    pub fn with_avatar_dir(mut self, dir: Option<PathBuf>) -> ForgeCore {
        self.avatars = avatar::AvatarCache::new(dir);
        self
    }

    pub fn accounts(&self) -> Vec<Account> {
        let mut slot = lock(&self.accounts);
        slot.get_or_insert_with(|| {
            self.path
                .as_deref()
                .map(store::load_accounts)
                .unwrap_or_default()
        })
        .clone()
    }

    fn save(&self, accounts: Vec<Account>) -> Result<(), ForgeError> {
        if let Some(p) = &self.path {
            store::save_accounts(p, &accounts)?;
        }
        *lock(&self.accounts) = Some(accounts);
        Ok(())
    }

    /// Checks the token with the forge's `/user`, then stores it. Connecting the same server
    /// again replaces the token and keeps the id, and the extra host names unless new ones are given.
    pub async fn add_account(&self, input: NewAccount) -> Result<Account, ForgeError> {
        let base_url = normalize_base_url(input.kind, &input.base_url)?;
        let token = input.token.trim().to_string();
        if token.is_empty() || token.len() > 4096 || token.chars().any(|c| c.is_control()) {
            return Err(ForgeError::bad_input(tr!(
                "토큰을 넣으세요.",
                "Enter a token."
            )));
        }
        let mut hosts = clean_hosts(&input.hosts)?;
        let api = Api::new(input.kind, &base_url, token.clone())?;
        let user: UserJson = api.get("/user", &[]).await?;
        let mut accounts = self.accounts();
        let old = accounts
            .iter()
            .find(|a| a.kind == input.kind && a.base_url == base_url);
        if let (Some(a), true) = (old, hosts.is_empty()) {
            hosts = a.hosts.clone();
        }
        let id = old
            .map(|a| a.id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        self.secrets.set(&id, &token)?;
        self.repos.forget(&id);
        let account = Account {
            id: id.clone(),
            kind: input.kind,
            base_url,
            login: user.login.or(user.username).unwrap_or_default(),
            hosts,
        };
        match accounts.iter_mut().find(|a| a.id == id) {
            Some(a) => *a = account.clone(),
            None => accounts.push(account.clone()),
        }
        if let Err(e) = self.save(accounts) {
            let _ = self.secrets.delete(&id);
            return Err(e);
        }
        log::info!("forge: connected a {:?} account", account.kind);
        Ok(account)
    }

    pub fn remove_account(&self, id: &str) -> Result<(), ForgeError> {
        let mut accounts = self.accounts();
        accounts.retain(|a| a.id != id);
        self.secrets.delete(id)?;
        self.avatars.forget_account(id);
        self.repos.forget(id);
        self.save(accounts)?;
        if let Some(root) = &self.view_dir {
            self.view_jobs.forget_account(root, id);
        }
        Ok(())
    }

    pub fn set_hosts(&self, id: &str, hosts: &[String]) -> Result<Account, ForgeError> {
        let hosts = clean_hosts(hosts)?;
        let mut accounts = self.accounts();
        let a = accounts
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or_else(ForgeError::no_account)?;
        a.hosts = hosts;
        let out = a.clone();
        self.save(accounts)?;
        Ok(out)
    }

    pub fn detect(&self, remotes: &[RemoteIn]) -> Vec<RemoteForge> {
        let accounts = self.accounts();
        remotes
            .iter()
            .filter_map(|r| {
                let url = r.url.clone()?;
                let parsed = remote::parse_remote(&url)?;
                let found = remote::find_account(&accounts, &url);
                let (kind, account_id, repo, web_url) = match found {
                    Some((a, repo)) => (
                        Some(a.kind),
                        Some(a.id.clone()),
                        Some(repo.clone()),
                        Some(format!("{}/{repo}", a.base_url)),
                    ),
                    None => {
                        let kind = remote::known_host_kind(&parsed.host);
                        let repo = kind
                            .filter(|k| remote::valid_repo_path(*k, &parsed.path))
                            .map(|_| parsed.path.clone());
                        let web = repo.as_ref().map(|p| {
                            let host = match parsed.host.as_str() {
                                "ssh.github.com" | "www.github.com" => "github.com",
                                "altssh.gitlab.com" => "gitlab.com",
                                h => h,
                            };
                            format!("https://{host}/{p}")
                        });
                        (kind, None, repo, web)
                    }
                };
                Some(RemoteForge {
                    name: r.name.clone(),
                    url,
                    host: parsed.host,
                    kind,
                    account_id,
                    repo,
                    web_url,
                })
            })
            .collect()
    }

    /// The account, repository path and an API client for a remote URL. No account, no request.
    fn target(&self, remote_url: &str) -> Result<(Account, String, Api), ForgeError> {
        let accounts = self.accounts();
        let (account, repo) =
            remote::find_account(&accounts, remote_url).ok_or_else(ForgeError::no_account)?;
        let token = self.secrets.get(&account.id)?.ok_or_else(|| {
            ForgeError::new(ErrCode::Auth, "").with_message(tr!(
                "저장된 토큰이 없습니다. 계정을 다시 연결하세요.",
                "No saved token. Connect the account again."
            ))
        })?;
        let api = Api::new(account.kind, &account.base_url, token)?;
        Ok((account.clone(), repo, api))
    }

    pub async fn list_prs(&self, remote_url: &str, state: ListState) -> Result<PrList, ForgeError> {
        let (_, repo, api) = self.target(remote_url)?;
        match api.kind {
            ForgeKind::Github => github::list_prs(&api, &repo, state).await,
            ForgeKind::Gitlab => gitlab::list_prs(&api, &repo, state).await,
            ForgeKind::Gitea => gitea::list_prs(&api, &repo, state).await,
        }
    }

    pub async fn pr_detail(&self, remote_url: &str, number: u64) -> Result<PrDetail, ForgeError> {
        let (_, repo, api) = self.target(remote_url)?;
        match api.kind {
            ForgeKind::Github => github::pr_detail(&api, &repo, number).await,
            ForgeKind::Gitlab => gitlab::pr_detail(&api, &repo, number).await,
            ForgeKind::Gitea => gitea::pr_detail(&api, &repo, number).await,
        }
    }

    pub async fn create_pr(&self, input: NewPr) -> Result<PrSummary, ForgeError> {
        let (account, repo, api) = self.target(&input.remote_url)?;
        let title = input.title.trim();
        if title.is_empty() {
            return Err(ForgeError::bad_input(tr!(
                "제목을 넣으세요.",
                "Enter a title."
            )));
        }
        if !valid_branch(&input.head) || !valid_branch(&input.base) {
            return Err(ForgeError::bad_input(tr!(
                "브랜치 이름이 올바르지 않습니다.",
                "A branch name isn't valid."
            )));
        }
        // A head on another remote of the same forge (a fork) is named `owner:branch`.
        let head_repo = match input.head_remote_url.as_deref() {
            Some(u) => {
                let r = remote::parse_remote(u)
                    .filter(|r| remote::account_covers(&account, &r.host))
                    .and_then(|r| remote::repo_path_for(&account, &r))
                    .ok_or_else(|| {
                        ForgeError::bad_input(tr!(
                            "브랜치를 올린 원격이 같은 서버에 있지 않습니다.",
                            "The branch's remote isn't on the same server."
                        ))
                    })?;
                (!r.eq_ignore_ascii_case(&repo)).then_some(r)
            }
            None => None,
        };
        let req = CreateReq {
            repo: &repo,
            head_repo: head_repo.as_deref(),
            head: &input.head,
            base: &input.base,
            title,
            body: &input.body,
            draft: input.draft,
        };
        match api.kind {
            ForgeKind::Github => github::create_pr(&api, req).await,
            ForgeKind::Gitlab => gitlab::create_pr(&api, req).await,
            ForgeKind::Gitea => gitea::create_pr(&api, req).await,
        }
    }

    pub async fn list_issues(
        &self,
        remote_url: &str,
        state: ListState,
    ) -> Result<IssueList, ForgeError> {
        let (_, repo, api) = self.target(remote_url)?;
        match api.kind {
            ForgeKind::Github => github::list_issues(&api, &repo, state).await,
            ForgeKind::Gitlab => gitlab::list_issues(&api, &repo, state).await,
            ForgeKind::Gitea => gitea::list_issues(&api, &repo, state).await,
        }
    }

    /// The account's repositories, newest first. Kept for a couple of minutes; `refresh` asks
    /// the server again.
    pub async fn list_repos(
        &self,
        account_id: &str,
        refresh: bool,
    ) -> Result<Vec<repos::ForgeRepo>, ForgeError> {
        let account = self
            .accounts()
            .into_iter()
            .find(|a| a.id == account_id)
            .ok_or_else(ForgeError::no_account)?;
        if !refresh {
            if let Some(list) = self.repos.get(&account.id) {
                return Ok(list);
            }
        }
        let token = self.secrets.get(&account.id)?.ok_or_else(|| {
            ForgeError::new(ErrCode::Auth, "").with_message(tr!(
                "저장된 토큰이 없습니다. 계정을 다시 연결하세요.",
                "No saved token. Connect the account again."
            ))
        })?;
        let api = Api::new(account.kind, &account.base_url, token)?;
        let list = repos::list(&api).await?;
        self.repos.put(&account.id, &list);
        Ok(list)
    }

    /// The account and its token for a read-only view; no account or token, no request.
    fn view_account(&self, account_id: &str) -> Result<(Account, String), ForgeError> {
        let account = self
            .accounts()
            .into_iter()
            .find(|a| a.id == account_id)
            .ok_or_else(ForgeError::no_account)?;
        let token = self.secrets.get(&account.id)?.ok_or_else(|| {
            ForgeError::new(ErrCode::Auth, "").with_message(tr!(
                "저장된 토큰이 없습니다. 계정을 다시 연결하세요.",
                "No saved token. Connect the account again."
            ))
        })?;
        Ok((account, token))
    }

    /// The environment that lets git (and the local server reading a view) authenticate to the
    /// account's server. Env only: it never goes into an argument, a file or a log.
    pub fn view_git_env(&self, account_id: &str) -> Result<Vec<(String, String)>, ForgeError> {
        let (account, token) = self.view_account(account_id)?;
        view::auth_env(account.kind, &account.login, &account.base_url, &token)
    }

    /// Clones the repository into the view cache the first time, fetches afterwards, and says
    /// where it is. `full_name` must be one of the account's repositories.
    pub async fn open_view(
        &self,
        account_id: &str,
        full_name: &str,
    ) -> Result<view::ViewOpened, ForgeError> {
        let (account, token) = self.view_account(account_id)?;
        if !remote::valid_repo_path(account.kind, full_name) {
            return Err(ForgeError::bad_input(tr!(
                "저장소 이름이 올바르지 않습니다.",
                "The repository name isn't valid."
            )));
        }
        let root = self.view_dir.clone().ok_or_else(|| {
            ForgeError::storage(String::new()).with_message(tr!(
                "앱의 데이터 폴더를 찾지 못했습니다.",
                "Couldn't find the app's data folder."
            ))
        })?;
        let dest = view::cache_path(&root, &account.id, full_name).ok_or_else(|| {
            ForgeError::bad_input(tr!(
                "계정 정보가 올바르지 않습니다.",
                "The account isn't valid."
            ))
        })?;
        // The address comes from the account's own list, never from the UI.
        let repo = self
            .list_repos(&account.id, false)
            .await?
            .into_iter()
            .find(|r| r.full_name == full_name)
            .ok_or_else(|| ForgeError::new(ErrCode::NotFound, ""))?;
        // The token is sent to the account's server only.
        if !view::same_origin_url(&account.base_url, &repo.https_url) {
            return Err(ForgeError::invalid_url());
        }
        let env = view::auth_env(account.kind, &account.login, &account.base_url, &token)?;
        let job = view::SyncJob {
            url: repo.https_url,
            dest: dest.clone(),
            env,
            token,
        };
        let key = view::job_key(&account.id, full_name);
        let jobs = self.view_jobs.clone();
        let turn = jobs.lock_for(&key);
        let flag = jobs.begin(&key);
        let done = tokio::task::spawn_blocking(move || {
            // Two tabs on the same repository take turns.
            let _turn = lock(&*turn);
            let r = view::sync(&job, &flag);
            jobs.end(&key, &flag);
            r
        })
        .await;
        match done {
            Ok(Ok(())) => Ok(view::ViewOpened {
                path: dest.to_string_lossy().into_owned(),
            }),
            Ok(Err(e)) => Err(e),
            Err(e) => Err(ForgeError::new(ErrCode::Server, e.to_string())),
        }
    }

    /// Stops a running `open_view` of this repository (it then ends with `Cancelled`).
    pub fn cancel_view(&self, account_id: &str, full_name: &str) -> bool {
        self.view_jobs.cancel(&view::job_key(account_id, full_name))
    }

    /// Launchpad lists for every connected account (none connected: no request at all).
    pub async fn launchpad(&self) -> launchpad::Launchpad {
        let mut out = Vec::new();
        for account in self.accounts() {
            let api = match self.secrets.get(&account.id) {
                Ok(Some(token)) => Api::new(account.kind, &account.base_url, token),
                Ok(None) => Err(ForgeError::new(ErrCode::Auth, "").with_message(tr!(
                    "저장된 토큰이 없습니다. 계정을 다시 연결하세요.",
                    "No saved token. Connect the account again."
                ))),
                Err(e) => Err(e),
            };
            out.push(match api {
                Ok(api) => launchpad::for_account(&api, &account).await,
                Err(e) => launchpad::failed(&account, e),
            });
        }
        launchpad::Launchpad { accounts: out }
    }

    pub async fn checkout_pr(
        &self,
        remote_url: &str,
        number: u64,
        remotes: &[RemoteIn],
    ) -> Result<CheckoutPlan, ForgeError> {
        let (account, repo, api) = self.target(remote_url)?;
        let src = match api.kind {
            ForgeKind::Github => github::pr_source(&api, &repo, number).await?,
            ForgeKind::Gitlab => gitlab::pr_source(&api, &repo, number).await?,
            ForgeKind::Gitea => gitea::pr_source(&api, &repo, number).await?,
        };
        let base_remote = remotes
            .iter()
            .find(|r| r.url.as_deref() == Some(remote_url))
            .cloned()
            .unwrap_or(RemoteIn {
                name: "origin".into(),
                url: Some(remote_url.into()),
            });
        plan_checkout(&account, &base_remote, remotes, src)
    }
}

/// A new PR, after validation.
pub(crate) struct CreateReq<'a> {
    pub repo: &'a str,
    /// The fork holding `head`, when not `repo` itself.
    pub head_repo: Option<&'a str>,
    pub head: &'a str,
    pub base: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub draft: bool,
}

// ───────────── Tauri commands ─────────────

/// Managed state: the core is built on first use, once the app config folder is known.
#[derive(Default)]
pub struct ForgeState {
    core: Mutex<Option<Arc<ForgeCore>>>,
}

impl ForgeState {
    fn core<R: Runtime>(&self, app: &AppHandle<R>) -> Arc<ForgeCore> {
        lock(&self.core)
            .get_or_insert_with(|| {
                let path = app
                    .path()
                    .app_config_dir()
                    .ok()
                    .map(|d| d.join(store::ACCOUNTS_FILE));
                let photos = app
                    .path()
                    .app_data_dir()
                    .ok()
                    .map(|d| d.join(avatar::CACHE_DIR));
                let views = app
                    .path()
                    .app_local_data_dir()
                    .ok()
                    .map(|d| d.join(view::CACHE_DIR));
                Arc::new(
                    ForgeCore::new(path, Arc::new(KeyringStore))
                        .with_avatar_dir(photos)
                        .with_view_dir(views),
                )
            })
            .clone()
    }

    /// Environment for the local server that reads a read-only view (see
    /// [`ForgeCore::view_git_env`]).
    pub fn view_env<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        account_id: &str,
    ) -> Result<Vec<(String, String)>, ForgeError> {
        self.core(app).view_git_env(account_id)
    }
}

type Res<T> = Result<T, ForgeError>;

/// Connected accounts (no tokens).
#[tauri::command]
pub async fn forge_accounts<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
) -> Res<Vec<Account>> {
    Ok(state.core(&app).accounts())
}

/// Validates the token with `/user` and stores it in the OS credential store.
#[tauri::command]
pub async fn forge_add_account<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    kind: ForgeKind,
    base_url: String,
    token: String,
    hosts: Option<Vec<String>>,
) -> Res<Account> {
    let core = state.core(&app);
    core.add_account(NewAccount {
        kind,
        base_url,
        token,
        hosts: hosts.unwrap_or_default(),
    })
    .await
}

/// Forgets the account and deletes its token from the credential store.
#[tauri::command]
pub async fn forge_remove_account<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    id: String,
) -> Res<()> {
    let core = state.core(&app);
    tauri::async_runtime::spawn_blocking(move || core.remove_account(&id))
        .await
        .map_err(|e| ForgeError::storage(e.to_string()))?
}

/// Replaces the extra host names (ssh aliases) that mean this account's server.
#[tauri::command]
pub async fn forge_set_account_hosts<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    id: String,
    hosts: Vec<String>,
) -> Res<Account> {
    state.core(&app).set_hosts(&id, &hosts)
}

/// Which forge and account each remote belongs to. No network.
#[tauri::command]
pub async fn forge_detect<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remotes: Vec<RemoteIn>,
) -> Res<Vec<RemoteForge>> {
    Ok(state.core(&app).detect(&remotes))
}

#[tauri::command]
pub async fn forge_list_prs<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    pr_state: Option<ListState>,
) -> Res<PrList> {
    let core = state.core(&app);
    core.list_prs(&remote_url, pr_state.unwrap_or_default())
        .await
}

#[tauri::command]
pub async fn forge_pr_detail<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    number: u64,
) -> Res<PrDetail> {
    let core = state.core(&app);
    core.pr_detail(&remote_url, number).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn forge_create_pr<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    head_remote_url: Option<String>,
    head: String,
    base: String,
    title: String,
    body: String,
    draft: bool,
) -> Res<PrSummary> {
    let core = state.core(&app);
    core.create_pr(NewPr {
        remote_url,
        head_remote_url,
        head,
        base,
        title,
        body,
        draft,
    })
    .await
}

#[tauri::command]
pub async fn forge_list_issues<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    issue_state: Option<ListState>,
) -> Res<IssueList> {
    let core = state.core(&app);
    core.list_issues(&remote_url, issue_state.unwrap_or_default())
        .await
}

/// Launchpad: review requests, own PRs and assigned issues across every connected account.
#[tauri::command]
pub async fn forge_launchpad<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
) -> Res<launchpad::Launchpad> {
    let core = state.core(&app);
    Ok(core.launchpad().await)
}

/// The repositories of one connected account, for the Clone dialog.
#[tauri::command]
pub async fn forge_list_repos<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    account_id: String,
    refresh: Option<bool>,
) -> Res<Vec<repos::ForgeRepo>> {
    let core = state.core(&app);
    core.list_repos(&account_id, refresh.unwrap_or(false)).await
}

/// Clones or fetches the repository into the read-only view cache and returns its folder.
#[tauri::command]
pub async fn forge_open_view<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    account_id: String,
    full_name: String,
) -> Res<view::ViewOpened> {
    let core = state.core(&app);
    core.open_view(&account_id, &full_name).await
}

/// Stops a running `forge_open_view`.
#[tauri::command]
pub async fn forge_cancel_view<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    account_id: String,
    full_name: String,
) -> Res<()> {
    state.core(&app).cancel_view(&account_id, &full_name);
    Ok(())
}

/// The steps to check out a PR as a local branch with the server's existing requests.
#[tauri::command]
pub async fn forge_checkout_pr<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    number: u64,
    remotes: Vec<RemoteIn>,
) -> Res<CheckoutPlan> {
    let core = state.core(&app);
    core.checkout_pr(&remote_url, number, &remotes).await
}

/// A profile photo from the account serving one of the repository's remotes, as a `data:` URL;
/// `null` when there is none or anything fails (the UI shows initials).
#[tauri::command]
pub async fn forge_avatar<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    email: String,
    sha: Option<String>,
    remote_urls: Vec<String>,
    size: u32,
) -> Res<Option<String>> {
    let core = state.core(&app);
    Ok(core
        .avatar(avatar::AvatarReq {
            email,
            sha,
            remote_urls,
            size,
        })
        .await)
}

#[cfg(test)]
mod tests;
