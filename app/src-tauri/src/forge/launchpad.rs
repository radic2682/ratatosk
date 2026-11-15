//! Launchpad: across every connected account, the pull requests waiting for the user's review,
//! the user's own open pull requests (with CI and review state for the first few) and the
//! issues assigned to them. One search per list per account; no account, no request.
//!
//! GitHub: `/search/issues` (`review-requested:@me`, `author:@me`, `assignee:@me`).
//! GitLab: `/merge_requests` (`reviewer_username`, `scope=created_by_me`), `/issues`
//! (`scope=assigned_to_me`). Gitea/Forgejo: `/repos/issues/search` (`review_requested`,
//! `created`, `assigned`). Lists follow `Link` pages (same origin, up to 4); rate limits are
//! handled by `http::Api` and reported per account, so one busy server never hides the others.

use super::http::{Api, PER_PAGE};
use super::*;

/// Own pull requests that get CI and review state (a detail read each, 3-4 requests).
pub(crate) const DETAILS: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LpItem {
    /// `owner/repo` (GitLab: `group/sub/project`).
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub author: String,
    pub updated_at: String,
    pub web_url: Option<String>,
    pub draft: bool,
    pub is_pr: bool,
    pub checks: Option<CheckState>,
    pub review: Option<ReviewState>,
    pub labels: Vec<String>,
    /// A remote URL on the account's server for this repository, for `forge_pr_detail`.
    pub remote_url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LpAccount {
    pub account_id: String,
    pub kind: ForgeKind,
    pub base_url: String,
    pub login: String,
    pub review_requested: Vec<LpItem>,
    pub mine: Vec<LpItem>,
    pub issues: Vec<LpItem>,
    /// Some list had more items than were read.
    pub truncated: bool,
    /// The first error; the lists hold whatever was read before it.
    pub error: Option<ForgeError>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Launchpad {
    pub accounts: Vec<LpAccount>,
}

struct Lists {
    review: Vec<LpItem>,
    mine: Vec<LpItem>,
    issues: Vec<LpItem>,
    truncated: bool,
}

fn item(account: &Account, repo: String, number: u64, is_pr: bool) -> LpItem {
    LpItem {
        remote_url: format!("{}/{repo}.git", account.base_url),
        repo,
        number,
        title: String::new(),
        author: String::new(),
        updated_at: String::new(),
        web_url: None,
        draft: false,
        is_pr,
        checks: None,
        review: None,
        labels: Vec::new(),
    }
}

/// Newest first, at most one entry per repo and number.
fn tidy(mut v: Vec<LpItem>) -> Vec<LpItem> {
    v.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let mut seen = std::collections::HashSet::new();
    v.retain(|i| seen.insert((i.repo.clone(), i.number)));
    v
}

// ───────────── GitHub ─────────────

mod gh {
    use super::*;

    #[derive(Deserialize)]
    pub struct User {
        pub login: String,
    }
    #[derive(Deserialize)]
    pub struct Label {
        pub name: String,
    }
    #[derive(Deserialize)]
    pub struct Hit {
        pub number: u64,
        pub title: String,
        pub user: Option<User>,
        #[serde(default)]
        pub draft: bool,
        pub updated_at: String,
        pub html_url: Option<String>,
        pub repository_url: String,
        #[serde(default)]
        pub labels: Vec<Label>,
        pub pull_request: Option<serde_json::Value>,
    }
    #[derive(Deserialize)]
    pub struct Search {
        pub total_count: u64,
        #[serde(default)]
        pub incomplete_results: bool,
        pub items: Vec<Hit>,
    }

    /// `https://api.github.com/repos/o/r` → `o/r`.
    pub fn repo_of(url: &str) -> Option<String> {
        let r = url.split_once("/repos/")?.1.trim_end_matches('/');
        remote::valid_repo_path(ForgeKind::Github, r).then(|| r.to_string())
    }

    pub async fn search(
        api: &Api,
        account: &Account,
        q: &str,
    ) -> Result<(Vec<LpItem>, bool), ForgeError> {
        let s: Search = api
            .get(
                "/search/issues",
                &[
                    ("q", q.to_string()),
                    ("sort", "updated".into()),
                    ("order", "desc".into()),
                    ("per_page", PER_PAGE.to_string()),
                ],
            )
            .await?;
        let truncated = s.incomplete_results || s.total_count as usize > s.items.len();
        let items = s
            .items
            .into_iter()
            .filter_map(|h| {
                let repo = repo_of(&h.repository_url)?;
                let mut i = item(account, repo, h.number, h.pull_request.is_some());
                i.title = h.title;
                i.author = h.user.map(|u| u.login).unwrap_or_default();
                i.updated_at = h.updated_at;
                i.web_url = web_link(h.html_url);
                i.draft = h.draft;
                i.labels = h.labels.into_iter().map(|l| l.name).collect();
                Some(i)
            })
            .collect();
        Ok((items, truncated))
    }
}

async fn github(api: &Api, account: &Account, out: &mut Lists) -> Result<(), ForgeError> {
    let queries = [
        "is:open is:pr archived:false review-requested:@me",
        "is:open is:pr archived:false author:@me",
        "is:open is:issue archived:false assignee:@me",
    ];
    for (n, q) in queries.iter().enumerate() {
        match gh::search(api, account, q).await {
            Ok((items, more)) => {
                out.truncated |= more;
                match n {
                    0 => out.review = items,
                    1 => out.mine = items,
                    _ => out.issues = items.into_iter().filter(|i| !i.is_pr).collect(),
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

// ───────────── GitLab ─────────────

mod gl {
    use super::*;

    #[derive(Deserialize)]
    pub struct User {
        pub username: String,
    }
    #[derive(Deserialize)]
    pub struct Refs {
        pub full: Option<String>,
    }
    #[derive(Deserialize)]
    pub struct Entry {
        pub iid: u64,
        pub title: String,
        pub author: Option<User>,
        #[serde(default)]
        pub draft: bool,
        #[serde(default)]
        pub work_in_progress: bool,
        pub updated_at: String,
        pub web_url: Option<String>,
        pub references: Option<Refs>,
        #[serde(default)]
        pub labels: Vec<serde_json::Value>,
    }

    /// `group/sub/project!12` (or `#12`) → `group/sub/project`.
    pub fn repo_of(full: &str) -> Option<String> {
        let r = full.split(['!', '#']).next()?.trim();
        remote::valid_repo_path(ForgeKind::Gitlab, r).then(|| r.to_string())
    }

    pub async fn list(
        api: &Api,
        account: &Account,
        path: &str,
        query: &[(&str, String)],
        is_pr: bool,
    ) -> Result<(Vec<LpItem>, bool), ForgeError> {
        let mut q: Vec<(&str, String)> = query.to_vec();
        q.push(("state", "opened".into()));
        q.push(("order_by", "updated_at".into()));
        q.push(("per_page", PER_PAGE.to_string()));
        let (entries, truncated): (Vec<Entry>, bool) = api.get_pages(path, &q).await?;
        let items = entries
            .into_iter()
            .filter_map(|e| {
                let repo = repo_of(e.references.as_ref()?.full.as_deref()?)?;
                let mut i = item(account, repo, e.iid, is_pr);
                i.title = e.title;
                i.author = e.author.map(|u| u.username).unwrap_or_default();
                i.updated_at = e.updated_at;
                i.web_url = web_link(e.web_url);
                i.draft = e.draft || e.work_in_progress;
                i.labels = e
                    .labels
                    .into_iter()
                    .filter_map(|l| {
                        l.as_str()
                            .map(String::from)
                            .or_else(|| l["name"].as_str().map(String::from))
                    })
                    .collect();
                Some(i)
            })
            .collect();
        Ok((items, truncated))
    }
}

async fn gitlab(api: &Api, account: &Account, out: &mut Lists) -> Result<(), ForgeError> {
    type Step<'a> = (&'a str, Vec<(&'a str, String)>, bool);
    let steps: [Step; 3] = [
        (
            "/merge_requests",
            vec![
                ("scope", "all".into()),
                ("reviewer_username", account.login.clone()),
            ],
            true,
        ),
        (
            "/merge_requests",
            vec![("scope", "created_by_me".into())],
            true,
        ),
        ("/issues", vec![("scope", "assigned_to_me".into())], false),
    ];
    for (n, (path, q, is_pr)) in steps.iter().enumerate() {
        match gl::list(api, account, path, q, *is_pr).await {
            Ok((items, more)) => {
                out.truncated |= more;
                match n {
                    0 => out.review = items,
                    1 => out.mine = items,
                    _ => out.issues = items,
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

// ───────────── Gitea / Forgejo ─────────────

mod gt {
    use super::*;

    #[derive(Deserialize)]
    pub struct User {
        pub login: String,
    }
    #[derive(Deserialize)]
    pub struct Repo {
        pub full_name: String,
    }
    #[derive(Deserialize)]
    pub struct Label {
        pub name: String,
    }
    #[derive(Deserialize)]
    pub struct Pull {
        #[serde(default)]
        pub draft: bool,
    }
    #[derive(Deserialize)]
    pub struct Entry {
        pub number: u64,
        pub title: String,
        pub user: Option<User>,
        pub updated_at: String,
        pub html_url: Option<String>,
        pub repository: Option<Repo>,
        #[serde(default)]
        pub labels: Vec<Label>,
        pub pull_request: Option<Pull>,
    }

    pub async fn search(
        api: &Api,
        account: &Account,
        query: &[(&str, String)],
    ) -> Result<(Vec<LpItem>, bool), ForgeError> {
        let mut q: Vec<(&str, String)> = query.to_vec();
        q.push(("state", "open".into()));
        q.push(("limit", PER_PAGE.to_string()));
        let (entries, truncated): (Vec<Entry>, bool) =
            api.get_pages("/repos/issues/search", &q).await?;
        let items = entries
            .into_iter()
            .filter_map(|e| {
                let repo = e.repository?.full_name;
                if !remote::valid_repo_path(ForgeKind::Gitea, &repo) {
                    return None;
                }
                let lower = e.title.trim_start().to_ascii_lowercase();
                let wip = lower.starts_with("wip:")
                    || lower.starts_with("[wip]")
                    || lower.starts_with("draft:");
                let mut i = item(account, repo, e.number, e.pull_request.is_some());
                i.draft = e.pull_request.as_ref().is_some_and(|p| p.draft) || (i.is_pr && wip);
                i.title = e.title;
                i.author = e.user.map(|u| u.login).unwrap_or_default();
                i.updated_at = e.updated_at;
                i.web_url = web_link(e.html_url);
                i.labels = e.labels.into_iter().map(|l| l.name).collect();
                Some(i)
            })
            .collect();
        Ok((items, truncated))
    }
}

async fn gitea(api: &Api, account: &Account, out: &mut Lists) -> Result<(), ForgeError> {
    let steps: [Vec<(&str, String)>; 3] = [
        vec![
            ("type", "pulls".into()),
            ("review_requested", "true".into()),
        ],
        vec![("type", "pulls".into()), ("created", "true".into())],
        vec![("type", "issues".into()), ("assigned", "true".into())],
    ];
    for (n, q) in steps.iter().enumerate() {
        match gt::search(api, account, q).await {
            Ok((items, more)) => {
                out.truncated |= more;
                match n {
                    0 => out.review = items,
                    1 => out.mine = items,
                    _ => out.issues = items.into_iter().filter(|i| !i.is_pr).collect(),
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

// ───────────── per account ─────────────

/// The three lists for one account, plus CI and review state for the first own PRs.
pub(crate) async fn for_account(api: &Api, account: &Account) -> LpAccount {
    let mut lists = Lists {
        review: vec![],
        mine: vec![],
        issues: vec![],
        truncated: false,
    };
    let mut error = match api.kind {
        ForgeKind::Github => github(api, account, &mut lists).await,
        ForgeKind::Gitlab => gitlab(api, account, &mut lists).await,
        ForgeKind::Gitea => gitea(api, account, &mut lists).await,
    }
    .err();
    let mut mine = tidy(lists.mine);
    if error.is_none() {
        for i in mine.iter_mut().take(DETAILS) {
            let d = match api.kind {
                ForgeKind::Github => github::pr_detail(api, &i.repo, i.number).await,
                ForgeKind::Gitlab => gitlab::pr_detail(api, &i.repo, i.number).await,
                ForgeKind::Gitea => gitea::pr_detail(api, &i.repo, i.number).await,
            };
            match d {
                Ok(d) => {
                    i.checks = d.summary.checks;
                    i.review = Some(d.review);
                }
                // Rate limited mid-way: keep what we have and say so.
                Err(e) if e.code == ErrCode::RateLimited => {
                    error = Some(e);
                    break;
                }
                Err(_) => {}
            }
        }
    }
    LpAccount {
        account_id: account.id.clone(),
        kind: account.kind,
        base_url: account.base_url.clone(),
        login: account.login.clone(),
        review_requested: tidy(lists.review),
        mine,
        issues: tidy(lists.issues),
        truncated: lists.truncated,
        error,
    }
}

/// An account whose lists couldn't be read at all.
pub(crate) fn failed(account: &Account, e: ForgeError) -> LpAccount {
    LpAccount {
        account_id: account.id.clone(),
        kind: account.kind,
        base_url: account.base_url.clone(),
        login: account.login.clone(),
        review_requested: vec![],
        mine: vec![],
        issues: vec![],
        truncated: false,
        error: Some(e),
    }
}
