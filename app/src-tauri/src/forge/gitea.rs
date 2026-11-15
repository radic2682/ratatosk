//! Gitea and Forgejo (REST v1; the two share the API).

use super::http::{Api, PER_PAGE};
use super::*;

#[derive(Deserialize)]
struct User {
    login: String,
}

#[derive(Deserialize)]
struct RepoJson {
    full_name: String,
    ssh_url: Option<String>,
    clone_url: Option<String>,
}

#[derive(Deserialize)]
struct Side {
    #[serde(rename = "ref")]
    name: String,
    sha: Option<String>,
    repo: Option<RepoJson>,
}

#[derive(Deserialize)]
struct Pull {
    number: u64,
    title: String,
    user: Option<User>,
    state: String,
    #[serde(default)]
    merged: bool,
    /// Newer servers; older ones mark drafts with a `WIP:` title prefix.
    #[serde(default)]
    draft: bool,
    head: Side,
    base: Side,
    updated_at: String,
    #[serde(default)]
    created_at: String,
    html_url: Option<String>,
    body: Option<String>,
    comments: Option<u64>,
    additions: Option<u64>,
    deletions: Option<u64>,
    changed_files: Option<u64>,
    mergeable: Option<bool>,
}

fn is_wip(title: &str) -> bool {
    let t = title.trim_start().to_ascii_lowercase();
    t.starts_with("wip:") || t.starts_with("[wip]") || t.starts_with("draft:")
}

fn summary(p: &Pull, checks: Option<CheckState>) -> PrSummary {
    PrSummary {
        number: p.number,
        title: p.title.clone(),
        author: p.user.as_ref().map(|u| u.login.clone()).unwrap_or_default(),
        state: if p.merged {
            PrState::Merged
        } else if p.state == "open" {
            PrState::Open
        } else {
            PrState::Closed
        },
        draft: p.draft || is_wip(&p.title),
        head: p.head.name.clone(),
        base: p.base.name.clone(),
        head_sha: p.head.sha.clone().filter(|s| valid_sha(s)),
        updated_at: p.updated_at.clone(),
        web_url: web_link(p.html_url.clone()),
        checks,
        comments: p.comments,
    }
}

fn state_param(s: ListState) -> &'static str {
    match s {
        ListState::Open => "open",
        ListState::Closed => "closed",
        ListState::All => "all",
    }
}

#[derive(Deserialize)]
struct Combined {
    #[serde(default)]
    statuses: Option<Vec<Status>>,
}
#[derive(Deserialize)]
struct Status {
    context: String,
    status: String,
    target_url: Option<String>,
}

async fn checks(api: &Api, repo: &str, sha: &str) -> Result<(CheckState, Vec<Check>), ForgeError> {
    let c: Combined = api
        .get(&format!("/repos/{repo}/commits/{sha}/status"), &[])
        .await?;
    let list: Vec<Check> = c
        .statuses
        .unwrap_or_default()
        .into_iter()
        .map(|s| Check {
            state: match s.status.as_str() {
                "success" => CheckState::Success,
                "failure" | "error" => CheckState::Failure,
                "pending" => CheckState::Pending,
                _ => CheckState::None,
            },
            name: s.context,
            url: web_link(s.target_url),
        })
        .collect();
    Ok((combine_checks(list.iter().map(|c| c.state)), list))
}

pub async fn list_prs(api: &Api, repo: &str, state: ListState) -> Result<PrList, ForgeError> {
    let (pulls, truncated): (Vec<Pull>, bool) = api
        .get_pages(
            &format!("/repos/{repo}/pulls"),
            &[
                ("state", state_param(state).into()),
                ("sort", "recentupdate".into()),
                ("limit", PER_PAGE.to_string()),
            ],
        )
        .await?;
    let mut items = Vec::with_capacity(pulls.len());
    for (i, p) in pulls.iter().enumerate() {
        let sha = p.head.sha.as_deref().filter(|s| valid_sha(s));
        let checks = match sha {
            Some(sha) if i < LIST_CHECKS && p.state == "open" => {
                checks(api, repo, sha).await.ok().map(|(s, _)| s)
            }
            _ => None,
        };
        items.push(summary(p, checks));
    }
    Ok(PrList { items, truncated })
}

#[derive(Deserialize)]
struct Review {
    user: Option<User>,
    state: String,
    #[serde(default)]
    dismissed: bool,
    #[serde(default)]
    stale: bool,
}

pub async fn pr_detail(api: &Api, repo: &str, number: u64) -> Result<PrDetail, ForgeError> {
    let p: Pull = api
        .get(&format!("/repos/{repo}/pulls/{number}"), &[])
        .await?;
    let reviews: Vec<Review> = api
        .get_pages(
            &format!("/repos/{repo}/pulls/{number}/reviews"),
            &[("limit", PER_PAGE.to_string())],
        )
        .await
        .map(|(r, _)| r)
        .unwrap_or_default();
    let pairs: Vec<(String, String)> = reviews
        .into_iter()
        .filter(|r| !r.dismissed && !r.stale)
        .map(|r| (r.user.map(|u| u.login).unwrap_or_default(), r.state))
        .collect();
    let (state, check_list) = match p.head.sha.as_deref().filter(|s| valid_sha(s)) {
        Some(sha) => checks(api, repo, sha)
            .await
            .unwrap_or((CheckState::None, Vec::new())),
        None => (CheckState::None, Vec::new()),
    };
    let head_repo = p
        .head
        .repo
        .as_ref()
        .map(|r| r.full_name.clone())
        .filter(|f| !f.eq_ignore_ascii_case(repo));
    Ok(PrDetail {
        summary: summary(&p, Some(state)),
        body: p.body.clone().unwrap_or_default(),
        created_at: p.created_at.clone(),
        review: reduce_reviews(&pairs),
        check_list,
        comment_count: p.comments.unwrap_or(0),
        additions: p.additions,
        deletions: p.deletions,
        changed_files: p.changed_files,
        mergeable: p.mergeable,
        head_repo,
    })
}

pub async fn create_pr(api: &Api, r: CreateReq<'_>) -> Result<PrSummary, ForgeError> {
    let title = if r.draft && !is_wip(r.title) {
        format!("WIP: {}", r.title)
    } else {
        r.title.to_string()
    };
    let head = match r.head_repo {
        Some(fork) => format!("{}:{}", fork.split('/').next().unwrap_or(fork), r.head),
        None => r.head.to_string(),
    };
    let body = serde_json::json!({
        "title": title,
        "head": head,
        "base": r.base,
        "body": r.body,
    });
    let p: Pull = api.post(&format!("/repos/{}/pulls", r.repo), &body).await?;
    Ok(summary(&p, None))
}

#[derive(Deserialize)]
struct Label {
    name: String,
}
#[derive(Deserialize)]
struct IssueJson {
    number: u64,
    title: String,
    user: Option<User>,
    state: String,
    #[serde(default)]
    labels: Vec<Label>,
    #[serde(default)]
    comments: u64,
    updated_at: String,
    html_url: Option<String>,
}

pub async fn list_issues(api: &Api, repo: &str, state: ListState) -> Result<IssueList, ForgeError> {
    let (issues, truncated): (Vec<IssueJson>, bool) = api
        .get_pages(
            &format!("/repos/{repo}/issues"),
            &[
                ("state", state_param(state).into()),
                ("type", "issues".into()),
                ("limit", PER_PAGE.to_string()),
            ],
        )
        .await?;
    let items = issues
        .into_iter()
        .map(|i| Issue {
            number: i.number,
            title: i.title,
            author: i.user.map(|u| u.login).unwrap_or_default(),
            state: i.state,
            labels: i.labels.into_iter().map(|l| l.name).collect(),
            comments: i.comments,
            updated_at: i.updated_at,
            web_url: web_link(i.html_url),
        })
        .collect();
    Ok(IssueList { items, truncated })
}

pub async fn pr_source(api: &Api, repo: &str, number: u64) -> Result<PrSource, ForgeError> {
    let p: Pull = api
        .get(&format!("/repos/{repo}/pulls/{number}"), &[])
        .await?;
    let (src_repo, ssh_url, http_url) = match p.head.repo {
        Some(r) => (r.full_name, r.ssh_url, r.clone_url),
        None => (String::new(), None, None),
    };
    Ok(PrSource {
        number,
        refspec: format!("pull/{number}/head"),
        branch: p.head.name,
        repo: src_repo,
        ssh_url,
        http_url,
    })
}
