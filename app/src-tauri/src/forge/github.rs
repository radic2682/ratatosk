//! GitHub and GitHub Enterprise Server (REST v3).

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
    sha: String,
    repo: Option<RepoJson>,
}

#[derive(Deserialize)]
struct Pull {
    number: u64,
    title: String,
    user: Option<User>,
    state: String,
    merged_at: Option<String>,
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
    review_comments: Option<u64>,
    additions: Option<u64>,
    deletions: Option<u64>,
    changed_files: Option<u64>,
    mergeable: Option<bool>,
}

fn summary(p: &Pull, checks: Option<CheckState>) -> PrSummary {
    PrSummary {
        number: p.number,
        title: p.title.clone(),
        author: p.user.as_ref().map(|u| u.login.clone()).unwrap_or_default(),
        state: if p.merged_at.is_some() {
            PrState::Merged
        } else if p.state == "open" {
            PrState::Open
        } else {
            PrState::Closed
        },
        draft: p.draft,
        head: p.head.name.clone(),
        base: p.base.name.clone(),
        head_sha: Some(p.head.sha.clone()).filter(|s| valid_sha(s)),
        updated_at: p.updated_at.clone(),
        web_url: web_link(p.html_url.clone()),
        checks,
        comments: p.comments.map(|c| c + p.review_comments.unwrap_or(0)),
    }
}

fn state_param(s: ListState) -> &'static str {
    match s {
        ListState::Open => "open",
        ListState::Closed => "closed",
        ListState::All => "all",
    }
}

pub async fn list_prs(api: &Api, repo: &str, state: ListState) -> Result<PrList, ForgeError> {
    let (pulls, truncated): (Vec<Pull>, bool) = api
        .get_pages(
            &format!("/repos/{repo}/pulls"),
            &[
                ("state", state_param(state).into()),
                ("sort", "updated".into()),
                ("direction", "desc".into()),
                ("per_page", PER_PAGE.to_string()),
            ],
        )
        .await?;
    let mut items = Vec::with_capacity(pulls.len());
    for (i, p) in pulls.iter().enumerate() {
        let checks = if i < LIST_CHECKS && p.state == "open" && valid_sha(&p.head.sha) {
            checks(api, repo, &p.head.sha).await.ok().map(|(s, _)| s)
        } else {
            None
        };
        items.push(summary(p, checks));
    }
    Ok(PrList { items, truncated })
}

#[derive(Deserialize)]
struct CheckRuns {
    check_runs: Vec<CheckRun>,
}
#[derive(Deserialize)]
struct CheckRun {
    name: String,
    status: String,
    conclusion: Option<String>,
    html_url: Option<String>,
}
#[derive(Deserialize)]
struct Combined {
    #[serde(default)]
    statuses: Vec<Status>,
}
#[derive(Deserialize)]
struct Status {
    context: String,
    state: String,
    target_url: Option<String>,
}

fn status_state(s: &str) -> CheckState {
    match s {
        "success" => CheckState::Success,
        "failure" | "error" => CheckState::Failure,
        "pending" => CheckState::Pending,
        _ => CheckState::None,
    }
}

/// Check runs (Actions and apps) plus legacy commit statuses for one commit.
async fn checks(api: &Api, repo: &str, sha: &str) -> Result<(CheckState, Vec<Check>), ForgeError> {
    let runs: CheckRuns = api
        .get(
            &format!("/repos/{repo}/commits/{sha}/check-runs"),
            &[("per_page", "100".into())],
        )
        .await?;
    let mut list: Vec<Check> = runs
        .check_runs
        .into_iter()
        .map(|r| Check {
            state: if r.status != "completed" {
                CheckState::Pending
            } else {
                match r.conclusion.as_deref() {
                    Some("success") => CheckState::Success,
                    Some("failure" | "timed_out" | "action_required" | "startup_failure") => {
                        CheckState::Failure
                    }
                    _ => CheckState::None,
                }
            },
            name: r.name,
            url: web_link(r.html_url),
        })
        .collect();
    // Statuses are optional; a repository without them answers with an empty list.
    if let Ok(c) = api
        .get::<Combined>(&format!("/repos/{repo}/commits/{sha}/status"), &[])
        .await
    {
        list.extend(c.statuses.into_iter().map(|s| Check {
            state: status_state(&s.state),
            name: s.context,
            url: web_link(s.target_url),
        }));
    }
    Ok((combine_checks(list.iter().map(|c| c.state)), list))
}

#[derive(Deserialize)]
struct Review {
    user: Option<User>,
    state: String,
}

pub async fn pr_detail(api: &Api, repo: &str, number: u64) -> Result<PrDetail, ForgeError> {
    let p: Pull = api
        .get(&format!("/repos/{repo}/pulls/{number}"), &[])
        .await?;
    let reviews: Vec<Review> = api
        .get_pages(
            &format!("/repos/{repo}/pulls/{number}/reviews"),
            &[("per_page", "100".into())],
        )
        .await
        .map(|(r, _)| r)
        .unwrap_or_default();
    let pairs: Vec<(String, String)> = reviews
        .into_iter()
        .map(|r| (r.user.map(|u| u.login).unwrap_or_default(), r.state))
        .collect();
    let (state, check_list) = if valid_sha(&p.head.sha) {
        checks(api, repo, &p.head.sha)
            .await
            .unwrap_or((CheckState::None, Vec::new()))
    } else {
        (CheckState::None, Vec::new())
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
        comment_count: p.comments.unwrap_or(0) + p.review_comments.unwrap_or(0),
        additions: p.additions,
        deletions: p.deletions,
        changed_files: p.changed_files,
        mergeable: p.mergeable,
        head_repo,
    })
}

pub async fn create_pr(api: &Api, r: CreateReq<'_>) -> Result<PrSummary, ForgeError> {
    let head = match r.head_repo {
        Some(fork) => format!("{}:{}", fork.split('/').next().unwrap_or(fork), r.head),
        None => r.head.to_string(),
    };
    let body = serde_json::json!({
        "title": r.title,
        "head": head,
        "base": r.base,
        "body": r.body,
        "draft": r.draft,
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
    /// Present on pull requests, which the issues API also lists.
    pull_request: Option<serde_json::Value>,
}

pub async fn list_issues(api: &Api, repo: &str, state: ListState) -> Result<IssueList, ForgeError> {
    let (issues, truncated): (Vec<IssueJson>, bool) = api
        .get_pages(
            &format!("/repos/{repo}/issues"),
            &[
                ("state", state_param(state).into()),
                ("sort", "updated".into()),
                ("per_page", PER_PAGE.to_string()),
            ],
        )
        .await?;
    let items = issues
        .into_iter()
        .filter(|i| i.pull_request.is_none())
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
