//! GitLab.com and self-managed GitLab (REST v4). Merge requests are "pull requests" here.

use super::http::{Api, PER_PAGE};
use super::*;

/// `group/sub/repo` → `group%2Fsub%2Frepo` (segments are already checked to be plain).
fn pid(repo: &str) -> String {
    repo.replace('/', "%2F")
}

#[derive(Deserialize)]
struct User {
    username: String,
}

#[derive(Deserialize)]
struct Pipeline {
    status: String,
    web_url: Option<String>,
}

#[derive(Deserialize)]
struct Mr {
    iid: u64,
    title: String,
    author: Option<User>,
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    work_in_progress: bool,
    source_branch: String,
    target_branch: String,
    sha: Option<String>,
    updated_at: String,
    #[serde(default)]
    created_at: String,
    web_url: Option<String>,
    user_notes_count: Option<u64>,
    description: Option<String>,
    source_project_id: Option<u64>,
    target_project_id: Option<u64>,
    head_pipeline: Option<Pipeline>,
    changes_count: Option<String>,
    has_conflicts: Option<bool>,
}

fn pipeline_state(s: &str) -> CheckState {
    match s {
        "success" => CheckState::Success,
        "failed" => CheckState::Failure,
        "running" | "pending" | "created" | "waiting_for_resource" | "preparing" | "scheduled" => {
            CheckState::Pending
        }
        _ => CheckState::None,
    }
}

fn summary(m: &Mr, checks: Option<CheckState>) -> PrSummary {
    PrSummary {
        number: m.iid,
        title: m.title.clone(),
        author: m
            .author
            .as_ref()
            .map(|u| u.username.clone())
            .unwrap_or_default(),
        state: match m.state.as_str() {
            "merged" => PrState::Merged,
            "opened" => PrState::Open,
            _ => PrState::Closed,
        },
        draft: m.draft || m.work_in_progress,
        head: m.source_branch.clone(),
        base: m.target_branch.clone(),
        head_sha: m.sha.clone().filter(|s| valid_sha(s)),
        updated_at: m.updated_at.clone(),
        web_url: web_link(m.web_url.clone()),
        checks,
        comments: m.user_notes_count,
    }
}

pub async fn list_prs(api: &Api, repo: &str, state: ListState) -> Result<PrList, ForgeError> {
    let st = match state {
        ListState::Open => "opened",
        // "closed" alone leaves out merged ones; read all and drop the open ones.
        ListState::Closed | ListState::All => "all",
    };
    let (mrs, truncated): (Vec<Mr>, bool) = api
        .get_pages(
            &format!("/projects/{}/merge_requests", pid(repo)),
            &[
                ("state", st.into()),
                ("order_by", "updated_at".into()),
                ("per_page", PER_PAGE.to_string()),
            ],
        )
        .await?;
    let mrs: Vec<Mr> = mrs
        .into_iter()
        .filter(|m| state != ListState::Closed || m.state != "opened")
        .collect();
    let mut items = Vec::with_capacity(mrs.len());
    for (i, m) in mrs.iter().enumerate() {
        // Lists carry no pipeline; the single MR does.
        let checks = if i < LIST_CHECKS && m.state == "opened" {
            api.get::<Mr>(
                &format!("/projects/{}/merge_requests/{}", pid(repo), m.iid),
                &[],
            )
            .await
            .ok()
            .map(|d| {
                d.head_pipeline
                    .map(|p| pipeline_state(&p.status))
                    .unwrap_or(CheckState::None)
            })
        } else {
            None
        };
        items.push(summary(m, checks));
    }
    Ok(PrList { items, truncated })
}

#[derive(Deserialize)]
struct Approvals {
    #[serde(default)]
    approved_by: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct Project {
    id: u64,
    path_with_namespace: String,
    ssh_url_to_repo: Option<String>,
    http_url_to_repo: Option<String>,
}

pub async fn pr_detail(api: &Api, repo: &str, number: u64) -> Result<PrDetail, ForgeError> {
    let m: Mr = api
        .get(
            &format!("/projects/{}/merge_requests/{number}", pid(repo)),
            &[],
        )
        .await?;
    // Approvals exist on every tier (the rules API does not); ignore a refusal.
    let review = match api
        .get::<Approvals>(
            &format!("/projects/{}/merge_requests/{number}/approvals", pid(repo)),
            &[],
        )
        .await
    {
        Ok(a) if !a.approved_by.is_empty() => ReviewState::Approved,
        _ => ReviewState::None,
    };
    let (checks, check_list) = match &m.head_pipeline {
        Some(p) => {
            let s = pipeline_state(&p.status);
            (
                s,
                vec![Check {
                    name: format!("pipeline ({})", p.status),
                    state: s,
                    url: web_link(p.web_url.clone()),
                }],
            )
        }
        None => (CheckState::None, Vec::new()),
    };
    let head_repo = if m.source_project_id.is_some() && m.source_project_id != m.target_project_id {
        match m.source_project_id {
            Some(id) => api
                .get::<Project>(&format!("/projects/{id}"), &[])
                .await
                .ok()
                .map(|p| p.path_with_namespace),
            None => None,
        }
    } else {
        None
    };
    Ok(PrDetail {
        summary: summary(&m, Some(checks)),
        body: m.description.clone().unwrap_or_default(),
        created_at: m.created_at.clone(),
        review,
        check_list,
        comment_count: m.user_notes_count.unwrap_or(0),
        additions: None,
        deletions: None,
        changed_files: m
            .changes_count
            .as_deref()
            .and_then(|c| c.trim_end_matches('+').parse().ok()),
        mergeable: m.has_conflicts.map(|c| !c),
        head_repo,
    })
}

pub async fn create_pr(api: &Api, r: CreateReq<'_>) -> Result<PrSummary, ForgeError> {
    let title = if r.draft && !r.title.to_ascii_lowercase().starts_with("draft:") {
        format!("Draft: {}", r.title)
    } else {
        r.title.to_string()
    };
    let mut body = serde_json::json!({
        "source_branch": r.head,
        "target_branch": r.base,
        "title": title,
        "description": r.body,
    });
    // A fork's MR is created on the fork, pointing at the target project.
    let project = match r.head_repo {
        Some(fork) => {
            let target: Project = api.get(&format!("/projects/{}", pid(r.repo)), &[]).await?;
            body["target_project_id"] = target.id.into();
            fork
        }
        None => r.repo,
    };
    let m: Mr = api
        .post(&format!("/projects/{}/merge_requests", pid(project)), &body)
        .await?;
    Ok(summary(&m, None))
}

#[derive(Deserialize)]
struct IssueJson {
    iid: u64,
    title: String,
    author: Option<User>,
    state: String,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    user_notes_count: u64,
    updated_at: String,
    web_url: Option<String>,
}

pub async fn list_issues(api: &Api, repo: &str, state: ListState) -> Result<IssueList, ForgeError> {
    let st = match state {
        ListState::Open => "opened",
        ListState::Closed => "closed",
        ListState::All => "all",
    };
    let (issues, truncated): (Vec<IssueJson>, bool) = api
        .get_pages(
            &format!("/projects/{}/issues", pid(repo)),
            &[
                ("state", st.into()),
                ("order_by", "updated_at".into()),
                ("per_page", PER_PAGE.to_string()),
            ],
        )
        .await?;
    let items = issues
        .into_iter()
        .map(|i| Issue {
            number: i.iid,
            title: i.title,
            author: i.author.map(|u| u.username).unwrap_or_default(),
            state: if i.state == "opened" {
                "open".into()
            } else {
                "closed".into()
            },
            labels: i.labels,
            comments: i.user_notes_count,
            updated_at: i.updated_at,
            web_url: web_link(i.web_url),
        })
        .collect();
    Ok(IssueList { items, truncated })
}

pub async fn pr_source(api: &Api, repo: &str, number: u64) -> Result<PrSource, ForgeError> {
    let m: Mr = api
        .get(
            &format!("/projects/{}/merge_requests/{number}", pid(repo)),
            &[],
        )
        .await?;
    let (src_repo, ssh_url, http_url) = match m.source_project_id {
        Some(id) if Some(id) != m.target_project_id => {
            match api.get::<Project>(&format!("/projects/{id}"), &[]).await {
                Ok(p) => (p.path_with_namespace, p.ssh_url_to_repo, p.http_url_to_repo),
                Err(e) if e.code == ErrCode::NotFound => (String::new(), None, None),
                Err(e) => return Err(e),
            }
        }
        _ => (repo.to_string(), None, None),
    };
    Ok(PrSource {
        number,
        refspec: format!("merge-requests/{number}/head"),
        branch: m.source_branch,
        repo: src_repo,
        ssh_url,
        http_url,
    })
}
