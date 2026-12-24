//! Pull request review: conversation and line comments, the changed files with their patches, and
//! posting comments and reviews. Line numbers follow the forge's own diff (not a local one), so
//! that a comment lands on the line the user clicked.
//!
//! Bridge commands: `forge_pr_comments`, `forge_pr_files`, `forge_add_pr_comment`,
//! `forge_submit_review` (see docs/spec.md).

use super::http::{Api, PER_PAGE};
use super::*;
use serde_json::{json, Value};

/// Longest comment or review body accepted from the UI.
const MAX_COMMENT: usize = 60_000;
/// Line comments one review can carry.
const MAX_PENDING: usize = 100;
/// A single file's patch beyond this is left out (the UI says it is too large to show).
const MAX_PATCH: usize = 400 * 1024;
/// Gitea has no flat list of line comments: at most this many reviews are asked for theirs.
const MAX_GITEA_REVIEWS: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Old,
    New,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    Approved,
    ChangesRequested,
    Commented,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrComment {
    pub id: String,
    pub author: String,
    /// Markdown source (untrusted text).
    pub body: String,
    pub created_at: String,
    /// Set when this entry is a submitted review.
    pub verdict: Option<Verdict>,
}

/// A single comment, or a comment with its replies. With `path` it sits on a diff line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrThread {
    pub id: String,
    pub path: Option<String>,
    pub old_path: Option<String>,
    pub line: Option<u64>,
    pub side: Side,
    /// The line belongs to an earlier version of the change.
    pub outdated: bool,
    pub resolved: bool,
    pub can_reply: bool,
    pub comments: Vec<PrComment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    /// Oldest first (by the first comment).
    pub threads: Vec<PrThread>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: u64,
    pub deletions: u64,
    /// Unified diff hunks (from the first `@@`); absent for binary or too large files.
    pub patch: Option<String>,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrFiles {
    pub files: Vec<PrFile>,
    pub truncated: bool,
}

/// A diff line a comment is put on: `old_line` only for a removed line, `new_line` only for an
/// added one, both for a context line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineRef {
    pub path: String,
    #[serde(default)]
    pub old_path: Option<String>,
    #[serde(default)]
    pub old_line: Option<u64>,
    #[serde(default)]
    pub new_line: Option<u64>,
}

impl LineRef {
    /// (line, side) as GitHub counts them.
    fn anchor(&self) -> (u64, Side) {
        match (self.new_line, self.old_line) {
            (Some(n), _) => (n, Side::New),
            (None, o) => (o.unwrap_or(0), Side::Old),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewComment {
    pub remote_url: String,
    pub number: u64,
    pub body: String,
    /// Head commit the diff on screen shows; needed for a new line comment.
    #[serde(default)]
    pub head_sha: Option<String>,
    /// A new comment on this line (neither this nor `thread_id`: a general comment).
    #[serde(default)]
    pub at: Option<LineRef>,
    /// Reply to this thread.
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewEvent {
    Approve,
    RequestChanges,
    Comment,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineComment {
    #[serde(flatten)]
    pub at: LineRef,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewReview {
    pub remote_url: String,
    pub number: u64,
    pub event: ReviewEvent,
    #[serde(default)]
    pub body: String,
    pub head_sha: String,
    #[serde(default)]
    pub comments: Vec<LineComment>,
}

/// GitHub and Gitea take a review in one request (all or nothing). GitLab takes it piece by
/// piece, so a failure can leave part of it posted.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Submitted {
    /// Line comments that reached the server, in the order given.
    pub posted: usize,
    pub body_posted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed: Option<ForgeError>,
}

// ───────────── core ─────────────

fn check_body(body: &str) -> Result<(), ForgeError> {
    if body.trim().is_empty() {
        return Err(ForgeError::bad_input(tr!(
            "내용을 넣으세요.",
            "Enter a comment."
        )));
    }
    if body.chars().count() > MAX_COMMENT {
        return Err(ForgeError::bad_input(tr!(
            "내용이 너무 깁니다.",
            "The comment is too long."
        )));
    }
    Ok(())
}

fn bad_position() -> ForgeError {
    ForgeError::bad_input(tr!(
        "댓글을 달 위치가 올바르지 않습니다.",
        "The place for the comment isn't valid."
    ))
}

fn valid_path(p: &str) -> bool {
    !p.is_empty() && p.len() <= 1024 && !p.chars().any(|c| c.is_control())
}

fn check_line(at: &LineRef) -> Result<(), ForgeError> {
    let lines_ok =
        at.old_line.or(at.new_line).is_some() && at.old_line != Some(0) && at.new_line != Some(0);
    if !valid_path(&at.path) || !at.old_path.as_deref().is_none_or(valid_path) || !lines_ok {
        return Err(bad_position());
    }
    Ok(())
}

impl ForgeCore {
    pub async fn pr_comments(
        &self,
        remote_url: &str,
        number: u64,
    ) -> Result<Conversation, ForgeError> {
        let (_, repo, api) = self.target(remote_url)?;
        let (mut threads, truncated) = match api.kind {
            ForgeKind::Github => github_comments(&api, &repo, number).await?,
            ForgeKind::Gitlab => gitlab_comments(&api, &repo, number).await?,
            ForgeKind::Gitea => gitea_comments(&api, &repo, number).await?,
        };
        threads.sort_by(|a, b| {
            let at = |t: &PrThread| t.comments.first().map(|c| c.created_at.clone());
            at(a).cmp(&at(b))
        });
        Ok(Conversation { threads, truncated })
    }

    pub async fn pr_files(&self, remote_url: &str, number: u64) -> Result<PrFiles, ForgeError> {
        let (_, repo, api) = self.target(remote_url)?;
        match api.kind {
            ForgeKind::Github => github_files(&api, &repo, number).await,
            ForgeKind::Gitlab => gitlab_files(&api, &repo, number).await,
            ForgeKind::Gitea => gitea_files(&api, &repo, number).await,
        }
    }

    pub async fn add_pr_comment(&self, c: NewComment) -> Result<(), ForgeError> {
        check_body(&c.body)?;
        if let Some(at) = &c.at {
            check_line(at)?;
        }
        if c.thread_id.as_deref().is_some_and(|t| {
            t.is_empty() || t.len() > 64 || !t.bytes().all(|b| b.is_ascii_alphanumeric())
        }) {
            return Err(bad_position());
        }
        let head = c.head_sha.as_deref().filter(|s| valid_sha(s));
        if c.at.is_some() && c.thread_id.is_none() && head.is_none() {
            return Err(bad_position());
        }
        let (_, repo, api) = self.target(&c.remote_url)?;
        match api.kind {
            ForgeKind::Github => github_add(&api, &repo, &c).await,
            ForgeKind::Gitlab => gitlab_add(&api, &repo, &c).await,
            ForgeKind::Gitea => gitea_add(&api, &repo, &c).await,
        }
    }

    pub async fn submit_review(&self, r: NewReview) -> Result<Submitted, ForgeError> {
        let has_body = !r.body.trim().is_empty();
        if has_body {
            check_body(&r.body)?;
        }
        if r.event == ReviewEvent::RequestChanges && !has_body {
            return Err(ForgeError::bad_input(tr!(
                "변경을 요청하려면 요약을 넣으세요.",
                "Write a summary to request changes."
            )));
        }
        if r.event == ReviewEvent::Comment && !has_body && r.comments.is_empty() {
            return Err(ForgeError::bad_input(tr!(
                "요약이나 줄 댓글을 넣으세요.",
                "Write a summary or a line comment."
            )));
        }
        if r.comments.len() > MAX_PENDING {
            return Err(ForgeError::bad_input(tr!(
                "한 번에 댓글 100개까지 올릴 수 있습니다.",
                "A review can carry up to 100 comments."
            )));
        }
        for c in &r.comments {
            check_body(&c.body)?;
            check_line(&c.at)?;
        }
        if !valid_sha(&r.head_sha) {
            return Err(bad_position());
        }
        let (_, repo, api) = self.target(&r.remote_url)?;
        let done = Submitted {
            posted: r.comments.len(),
            body_posted: has_body,
            failed: None,
        };
        match api.kind {
            ForgeKind::Github => {
                let _: Value = api
                    .post(
                        &format!("/repos/{repo}/pulls/{}/reviews", r.number),
                        &github_review(&r),
                    )
                    .await?;
                Ok(done)
            }
            ForgeKind::Gitea => {
                let _: Value = api
                    .post(
                        &format!("/repos/{repo}/pulls/{}/reviews", r.number),
                        &gitea_review(&r),
                    )
                    .await?;
                Ok(done)
            }
            ForgeKind::Gitlab => gitlab_submit(&api, &repo, &r).await,
        }
    }
}

// ───────────── shared parsing ─────────────

/// GitHub says `login`, GitLab `username`, Gitea both (so no serde alias).
#[derive(Deserialize)]
struct User {
    login: Option<String>,
    username: Option<String>,
}

fn login(u: &Option<User>) -> String {
    u.as_ref()
        .and_then(|u| u.login.clone().or_else(|| u.username.clone()))
        .unwrap_or_default()
}

fn general(comment: PrComment) -> PrThread {
    PrThread {
        id: comment.id.clone(),
        path: None,
        old_path: None,
        line: None,
        side: Side::New,
        outdated: false,
        resolved: false,
        can_reply: false,
        comments: vec![comment],
    }
}

fn count_lines(patch: &str) -> (u64, u64) {
    let mut n = (0, 0);
    for l in patch.lines() {
        if l.starts_with('+') {
            n.0 += 1;
        } else if l.starts_with('-') {
            n.1 += 1;
        }
    }
    n
}

fn capped(patch: String) -> Option<String> {
    (!patch.is_empty() && patch.len() <= MAX_PATCH).then_some(patch)
}

// ───────────── GitHub ─────────────

#[derive(Deserialize)]
struct GhIssueComment {
    id: u64,
    user: Option<User>,
    body: Option<String>,
    created_at: String,
}

#[derive(Deserialize)]
struct GhReview {
    id: u64,
    user: Option<User>,
    body: Option<String>,
    state: String,
    submitted_at: Option<String>,
}

#[derive(Deserialize)]
struct GhLineComment {
    id: u64,
    in_reply_to_id: Option<u64>,
    user: Option<User>,
    body: Option<String>,
    created_at: String,
    path: String,
    line: Option<u64>,
    original_line: Option<u64>,
    side: Option<String>,
}

fn verdict(state: &str) -> Option<Verdict> {
    match state {
        "APPROVED" => Some(Verdict::Approved),
        "CHANGES_REQUESTED" | "REQUEST_CHANGES" => Some(Verdict::ChangesRequested),
        "COMMENTED" | "COMMENT" => Some(Verdict::Commented),
        _ => None,
    }
}

/// A submitted review as a conversation entry; a bare "commented" with no text adds nothing.
fn review_entry(
    id: u64,
    author: String,
    body: Option<String>,
    state: &str,
    at: Option<String>,
) -> Option<PrThread> {
    let v = verdict(state)?;
    let body = body.unwrap_or_default();
    if v == Verdict::Commented && body.trim().is_empty() {
        return None;
    }
    Some(general(PrComment {
        id: format!("r{id}"),
        author,
        body,
        created_at: at?,
        verdict: Some(v),
    }))
}

async fn github_comments(
    api: &Api,
    repo: &str,
    n: u64,
) -> Result<(Vec<PrThread>, bool), ForgeError> {
    let page = [("per_page", "100".to_string())];
    let (issue, t1): (Vec<GhIssueComment>, bool) = api
        .get_pages(&format!("/repos/{repo}/issues/{n}/comments"), &page)
        .await?;
    let (reviews, t2): (Vec<GhReview>, bool) = api
        .get_pages(&format!("/repos/{repo}/pulls/{n}/reviews"), &page)
        .await?;
    let (lines, t3): (Vec<GhLineComment>, bool) = api
        .get_pages(&format!("/repos/{repo}/pulls/{n}/comments"), &page)
        .await?;
    let mut threads: Vec<PrThread> = issue
        .into_iter()
        .map(|c| {
            general(PrComment {
                id: format!("i{}", c.id),
                author: login(&c.user),
                body: c.body.unwrap_or_default(),
                created_at: c.created_at,
                verdict: None,
            })
        })
        .collect();
    threads.extend(reviews.into_iter().filter_map(|r| {
        let author = login(&r.user);
        review_entry(r.id, author, r.body, &r.state, r.submitted_at)
    }));
    for c in lines {
        let comment = PrComment {
            id: c.id.to_string(),
            author: login(&c.user),
            body: c.body.unwrap_or_default(),
            created_at: c.created_at,
            verdict: None,
        };
        let root = c.in_reply_to_id.map(|i| i.to_string());
        match threads
            .iter_mut()
            .find(|t| t.path.is_some() && root.as_deref() == Some(t.id.as_str()))
        {
            Some(t) => t.comments.push(comment),
            None => threads.push(PrThread {
                id: root.unwrap_or_else(|| comment.id.clone()),
                path: Some(c.path),
                old_path: None,
                line: c.line.or(c.original_line),
                side: if c.side.as_deref() == Some("LEFT") {
                    Side::Old
                } else {
                    Side::New
                },
                outdated: c.line.is_none(),
                resolved: false,
                can_reply: true,
                comments: vec![comment],
            }),
        }
    }
    Ok((threads, t1 || t2 || t3))
}

#[derive(Deserialize)]
struct GhFile {
    filename: String,
    previous_filename: Option<String>,
    status: String,
    #[serde(default)]
    additions: u64,
    #[serde(default)]
    deletions: u64,
    #[serde(default)]
    changes: u64,
    patch: Option<String>,
}

async fn github_files(api: &Api, repo: &str, n: u64) -> Result<PrFiles, ForgeError> {
    let (files, truncated): (Vec<GhFile>, bool) = api
        .get_pages(
            &format!("/repos/{repo}/pulls/{n}/files"),
            &[("per_page", "100".into())],
        )
        .await?;
    let files = files
        .into_iter()
        .map(|f| {
            // No patch and no counted lines: a binary file (or a pure rename).
            let binary = f.patch.is_none() && f.changes == 0 && f.status != "renamed";
            PrFile {
                status: match f.status.as_str() {
                    "added" => FileStatus::Added,
                    "removed" => FileStatus::Deleted,
                    "renamed" => FileStatus::Renamed,
                    _ => FileStatus::Modified,
                },
                path: f.filename,
                old_path: f.previous_filename,
                additions: f.additions,
                deletions: f.deletions,
                patch: f.patch.and_then(capped),
                binary,
            }
        })
        .collect();
    Ok(PrFiles { files, truncated })
}

fn gh_side(s: Side) -> &'static str {
    match s {
        Side::Old => "LEFT",
        Side::New => "RIGHT",
    }
}

async fn github_add(api: &Api, repo: &str, c: &NewComment) -> Result<(), ForgeError> {
    let n = c.number;
    let (path, body) = match (&c.thread_id, &c.at) {
        (Some(id), _) => (
            format!("/repos/{repo}/pulls/{n}/comments/{id}/replies"),
            json!({ "body": c.body }),
        ),
        (None, Some(at)) => {
            let (line, side) = at.anchor();
            (
                format!("/repos/{repo}/pulls/{n}/comments"),
                json!({
                    "body": c.body,
                    "commit_id": c.head_sha,
                    "path": at.path,
                    "line": line,
                    "side": gh_side(side),
                }),
            )
        }
        (None, None) => (
            format!("/repos/{repo}/issues/{n}/comments"),
            json!({ "body": c.body }),
        ),
    };
    let _: Value = api.post(&path, &body).await?;
    Ok(())
}

fn github_review(r: &NewReview) -> Value {
    let comments: Vec<Value> = r
        .comments
        .iter()
        .map(|c| {
            let (line, side) = c.at.anchor();
            json!({ "path": c.at.path, "line": line, "side": gh_side(side), "body": c.body })
        })
        .collect();
    json!({
        "commit_id": r.head_sha,
        "event": match r.event {
            ReviewEvent::Approve => "APPROVE",
            ReviewEvent::RequestChanges => "REQUEST_CHANGES",
            ReviewEvent::Comment => "COMMENT",
        },
        "body": r.body,
        "comments": comments,
    })
}

// ───────────── Gitea / Forgejo ─────────────

#[derive(Deserialize)]
struct GtReview {
    id: u64,
    user: Option<User>,
    body: Option<String>,
    state: String,
    submitted_at: Option<String>,
    #[serde(default)]
    comments_count: u64,
}

#[derive(Deserialize)]
struct GtLineComment {
    id: u64,
    user: Option<User>,
    body: Option<String>,
    created_at: String,
    path: String,
    /// Line in the new file; 0 for a comment on a removed line.
    #[serde(default)]
    position: u64,
    #[serde(default)]
    original_position: u64,
    resolver: Option<Value>,
}

async fn gitea_comments(
    api: &Api,
    repo: &str,
    n: u64,
) -> Result<(Vec<PrThread>, bool), ForgeError> {
    let page = [("limit", PER_PAGE.to_string())];
    let (issue, t1): (Vec<GhIssueComment>, bool) = api
        .get_pages(&format!("/repos/{repo}/issues/{n}/comments"), &page)
        .await?;
    let (reviews, mut truncated): (Vec<GtReview>, bool) = api
        .get_pages(&format!("/repos/{repo}/pulls/{n}/reviews"), &page)
        .await?;
    truncated |= t1;
    let mut threads: Vec<PrThread> = issue
        .into_iter()
        .filter(|c| c.body.as_deref().is_some_and(|b| !b.is_empty()))
        .map(|c| {
            general(PrComment {
                id: format!("i{}", c.id),
                author: login(&c.user),
                body: c.body.unwrap_or_default(),
                created_at: c.created_at,
                verdict: None,
            })
        })
        .collect();
    let mut lines: Vec<GtLineComment> = Vec::new();
    let mut asked = 0;
    for r in reviews {
        // A pending review is a draft: neither it nor its comments are shown.
        if r.state == "PENDING" || r.state == "REQUEST_REVIEW" {
            continue;
        }
        if r.comments_count > 0 {
            if asked == MAX_GITEA_REVIEWS {
                truncated = true;
            } else {
                asked += 1;
                let got: Vec<GtLineComment> = api
                    .get(
                        &format!("/repos/{repo}/pulls/{n}/reviews/{}/comments", r.id),
                        &[],
                    )
                    .await?;
                lines.extend(got);
            }
        }
        let author = login(&r.user);
        threads.extend(review_entry(r.id, author, r.body, &r.state, r.submitted_at));
    }
    // Gitea has no reply links: comments on the same line are one conversation.
    lines.sort_by(|a, b| (&a.created_at, a.id).cmp(&(&b.created_at, b.id)));
    for c in lines {
        let (line, side) = if c.position > 0 {
            (c.position, Side::New)
        } else {
            (c.original_position, Side::Old)
        };
        let line = (line > 0).then_some(line);
        let comment = PrComment {
            id: c.id.to_string(),
            author: login(&c.user),
            body: c.body.unwrap_or_default(),
            created_at: c.created_at,
            verdict: None,
        };
        match threads.iter_mut().find(|t| {
            t.path.as_deref() == Some(c.path.as_str()) && t.line == line && t.side == side
        }) {
            Some(t) => {
                t.resolved |= c.resolver.is_some();
                t.comments.push(comment);
            }
            None => threads.push(PrThread {
                id: comment.id.clone(),
                path: Some(c.path),
                old_path: None,
                line,
                side,
                outdated: false,
                resolved: c.resolver.is_some(),
                can_reply: line.is_some(),
                comments: vec![comment],
            }),
        }
    }
    Ok((threads, truncated))
}

/// Undoes git's C-style quoting of a path (`"a/\355\225\234.txt"`).
fn unquote(s: &str) -> String {
    let Some(inner) = s.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return s.to_string();
    };
    let b = inner.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' || i + 1 == b.len() {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let octal = b
            .get(i + 1..i + 4)
            .filter(|d| d.iter().all(|c| (b'0'..=b'7').contains(c)));
        if let Some(d) = octal {
            out.push(
                d.iter()
                    .fold(0u8, |n, c| n.wrapping_mul(8).wrapping_add(c - b'0')),
            );
            i += 4;
        } else {
            out.push(match b[i + 1] {
                b'n' => b'\n',
                b't' => b'\t',
                c => c,
            });
            i += 2;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Splits `git diff` output (Gitea's `pulls/{n}.diff`) into files.
pub(crate) fn split_diff(diff: &str) -> Vec<PrFile> {
    let mut blocks: Vec<Vec<&str>> = Vec::new();
    for line in diff.split('\n') {
        if line.starts_with("diff --git ") {
            blocks.push(vec![line]);
        } else if let Some(b) = blocks.last_mut() {
            b.push(line);
        }
    }
    let side = |s: &str| {
        // git ends a name holding a space with a tab.
        let s = unquote(s.trim_end_matches('\t'));
        s.strip_prefix("a/")
            .or_else(|| s.strip_prefix("b/"))
            .map(str::to_string)
    };
    blocks
        .into_iter()
        .filter_map(|block| {
            let start = block.iter().position(|l| l.starts_with("@@"));
            let head = &block[..start.unwrap_or(block.len())];
            let (mut old, mut new) = (None, None);
            let mut status = FileStatus::Modified;
            let mut binary = false;
            for l in head {
                if let Some(p) = l.strip_prefix("--- ") {
                    old = old.or_else(|| side(p));
                } else if let Some(p) = l.strip_prefix("+++ ") {
                    new = new.or_else(|| side(p));
                } else if let Some(p) = l.strip_prefix("rename from ") {
                    old = Some(unquote(p));
                    status = FileStatus::Renamed;
                } else if let Some(p) = l.strip_prefix("rename to ") {
                    new = Some(unquote(p));
                    status = FileStatus::Renamed;
                } else if l.starts_with("new file mode") {
                    status = FileStatus::Added;
                } else if l.starts_with("deleted file mode") {
                    status = FileStatus::Deleted;
                } else if l.starts_with("Binary files ") || l.starts_with("GIT binary patch") {
                    binary = true;
                }
            }
            // A binary or mode-only change names the file only on the first line.
            let named = block[0]
                .strip_prefix("diff --git ")
                .and_then(|r| r.find(" b/").map(|i| r[i + 3..].to_string()));
            let path = new.clone().or_else(|| old.clone()).or(named)?;
            let old_path = old.filter(|o| *o != path);
            let mut patch = start.map(|i| block[i..].join("\n")).unwrap_or_default();
            while patch.ends_with('\n') {
                patch.pop();
            }
            let (additions, deletions) = count_lines(&patch);
            Some(PrFile {
                path,
                old_path,
                status,
                additions,
                deletions,
                patch: capped(patch),
                binary,
            })
        })
        .collect()
}

async fn gitea_files(api: &Api, repo: &str, n: u64) -> Result<PrFiles, ForgeError> {
    let (text, truncated) = api
        .get_text(&format!("/repos/{repo}/pulls/{n}.diff"))
        .await?;
    Ok(PrFiles {
        files: split_diff(&text),
        truncated,
    })
}

fn gitea_comment(at: &LineRef, body: &str) -> Value {
    let (line, side) = at.anchor();
    let (new, old) = match side {
        Side::New => (line, 0),
        Side::Old => (0, line),
    };
    json!({ "path": at.path, "body": body, "new_position": new, "old_position": old })
}

async fn gitea_add(api: &Api, repo: &str, c: &NewComment) -> Result<(), ForgeError> {
    let n = c.number;
    let (path, body) = match &c.at {
        // There is no reply call: a comment on the thread's line joins that conversation.
        Some(at) => {
            let mut body = json!({
                "event": "COMMENT",
                "body": "",
                "comments": [gitea_comment(at, &c.body)],
            });
            if let Some(sha) = c.head_sha.as_deref().filter(|s| valid_sha(s)) {
                body["commit_id"] = sha.into();
            }
            (format!("/repos/{repo}/pulls/{n}/reviews"), body)
        }
        None if c.thread_id.is_some() => return Err(bad_position()),
        None => (
            format!("/repos/{repo}/issues/{n}/comments"),
            json!({ "body": c.body }),
        ),
    };
    let _: Value = api.post(&path, &body).await?;
    Ok(())
}

fn gitea_review(r: &NewReview) -> Value {
    let comments: Vec<Value> = r
        .comments
        .iter()
        .map(|c| gitea_comment(&c.at, &c.body))
        .collect();
    json!({
        "commit_id": r.head_sha,
        "event": match r.event {
            ReviewEvent::Approve => "APPROVED",
            ReviewEvent::RequestChanges => "REQUEST_CHANGES",
            ReviewEvent::Comment => "COMMENT",
        },
        "body": r.body,
        "comments": comments,
    })
}

// ───────────── GitLab ─────────────

fn mr_path(repo: &str, n: u64) -> String {
    format!("/projects/{}/merge_requests/{n}", repo.replace('/', "%2F"))
}

#[derive(Deserialize, Clone)]
struct DiffRefs {
    base_sha: String,
    start_sha: String,
    head_sha: String,
}

#[derive(Deserialize)]
struct MrRefs {
    diff_refs: Option<DiffRefs>,
}

async fn diff_refs(api: &Api, repo: &str, n: u64) -> Result<Option<DiffRefs>, ForgeError> {
    Ok(api.get::<MrRefs>(&mr_path(repo, n), &[]).await?.diff_refs)
}

#[derive(Deserialize)]
struct Position {
    new_path: Option<String>,
    old_path: Option<String>,
    new_line: Option<u64>,
    old_line: Option<u64>,
    head_sha: Option<String>,
}

#[derive(Deserialize)]
struct Note {
    id: u64,
    author: Option<User>,
    body: String,
    created_at: String,
    #[serde(default)]
    system: bool,
    #[serde(default)]
    resolvable: bool,
    #[serde(default)]
    resolved: bool,
    position: Option<Position>,
}

#[derive(Deserialize)]
struct Discussion {
    id: String,
    notes: Vec<Note>,
}

async fn gitlab_comments(
    api: &Api,
    repo: &str,
    n: u64,
) -> Result<(Vec<PrThread>, bool), ForgeError> {
    let head = diff_refs(api, repo, n).await?.map(|d| d.head_sha);
    let (discussions, truncated): (Vec<Discussion>, bool) = api
        .get_pages(
            &format!("{}/discussions", mr_path(repo, n)),
            &[("per_page", "100".into())],
        )
        .await?;
    let threads = discussions
        .into_iter()
        .filter_map(|d| {
            let notes: Vec<Note> = d.notes.into_iter().filter(|x| !x.system).collect();
            let first = notes.first()?;
            let pos = first.position.as_ref();
            let (line, side) = match pos {
                Some(p) if p.new_line.is_some() => (p.new_line, Side::New),
                Some(p) => (p.old_line, Side::Old),
                None => (None, Side::New),
            };
            let path = pos.and_then(|p| p.new_path.clone().or_else(|| p.old_path.clone()));
            let old_path = pos
                .and_then(|p| p.old_path.clone())
                .filter(|o| Some(o) != path.as_ref());
            let outdated = pos
                .and_then(|p| p.head_sha.as_ref())
                .zip(head.as_ref())
                .is_some_and(|(a, b)| a != b);
            let resolvable = notes.iter().any(|x| x.resolvable);
            let resolved = resolvable && notes.iter().all(|x| !x.resolvable || x.resolved);
            Some(PrThread {
                id: d.id,
                path,
                old_path,
                line,
                side,
                outdated,
                resolved,
                can_reply: true,
                comments: notes
                    .into_iter()
                    .map(|x| PrComment {
                        id: x.id.to_string(),
                        author: login(&x.author),
                        body: x.body,
                        created_at: x.created_at,
                        verdict: None,
                    })
                    .collect(),
            })
        })
        .collect();
    Ok((threads, truncated))
}

#[derive(Deserialize)]
struct GlDiff {
    old_path: String,
    new_path: String,
    #[serde(default)]
    new_file: bool,
    #[serde(default)]
    renamed_file: bool,
    #[serde(default)]
    deleted_file: bool,
    #[serde(default)]
    diff: String,
    #[serde(default)]
    too_large: bool,
    #[serde(default)]
    collapsed: bool,
}

#[derive(Deserialize)]
struct GlChanges {
    changes: Vec<GlDiff>,
}

fn gitlab_file(d: GlDiff) -> PrFile {
    let status = if d.new_file {
        FileStatus::Added
    } else if d.deleted_file {
        FileStatus::Deleted
    } else if d.renamed_file {
        FileStatus::Renamed
    } else {
        FileStatus::Modified
    };
    let binary = d.diff.starts_with("Binary files ");
    let patch = match d.diff.find("@@") {
        Some(i) => d.diff[i..].trim_end_matches('\n').to_string(),
        None => String::new(),
    };
    let (additions, deletions) = count_lines(&patch);
    PrFile {
        old_path: Some(d.old_path).filter(|o| *o != d.new_path),
        path: d.new_path,
        status,
        additions,
        deletions,
        patch: capped(patch).filter(|_| !d.too_large && !d.collapsed),
        binary,
    }
}

async fn gitlab_files(api: &Api, repo: &str, n: u64) -> Result<PrFiles, ForgeError> {
    let paged: Result<(Vec<GlDiff>, bool), ForgeError> = api
        .get_pages(
            &format!("{}/diffs", mr_path(repo, n)),
            &[("per_page", PER_PAGE.to_string())],
        )
        .await;
    let (diffs, truncated) = match paged {
        Ok(v) => v,
        // GitLab before 15.7 has only the older call.
        Err(e) if e.code == ErrCode::NotFound => {
            let c: GlChanges = api
                .get(&format!("{}/changes", mr_path(repo, n)), &[])
                .await?;
            (c.changes, false)
        }
        Err(e) => return Err(e),
    };
    Ok(PrFiles {
        files: diffs.into_iter().map(gitlab_file).collect(),
        truncated,
    })
}

fn gitlab_position(refs: &DiffRefs, at: &LineRef) -> Value {
    let mut p = json!({
        "position_type": "text",
        "base_sha": refs.base_sha,
        "start_sha": refs.start_sha,
        "head_sha": refs.head_sha,
        "old_path": at.old_path.as_deref().unwrap_or(&at.path),
        "new_path": at.path,
    });
    if let Some(l) = at.old_line {
        p["old_line"] = l.into();
    }
    if let Some(l) = at.new_line {
        p["new_line"] = l.into();
    }
    p
}

/// The refs a new position needs, only when they still describe the diff on screen.
async fn current_refs(api: &Api, repo: &str, n: u64, head: &str) -> Result<DiffRefs, ForgeError> {
    match diff_refs(api, repo, n).await? {
        Some(r) if r.head_sha == head => Ok(r),
        _ => Err(ForgeError::new(ErrCode::Conflict, "").with_message(tr!(
            "그사이 새 커밋이 올라왔습니다. 새로 고친 뒤 다시 시도하세요.",
            "New commits arrived meanwhile. Refresh and try again."
        ))),
    }
}

async fn gitlab_add(api: &Api, repo: &str, c: &NewComment) -> Result<(), ForgeError> {
    let mr = mr_path(repo, c.number);
    let (path, body) = match (&c.thread_id, &c.at) {
        (Some(id), _) => (
            format!("{mr}/discussions/{id}/notes"),
            json!({ "body": c.body }),
        ),
        (None, Some(at)) => {
            let head = c.head_sha.as_deref().unwrap_or_default();
            let refs = current_refs(api, repo, c.number, head).await?;
            (
                format!("{mr}/discussions"),
                json!({ "body": c.body, "position": gitlab_position(&refs, at) }),
            )
        }
        (None, None) => (format!("{mr}/notes"), json!({ "body": c.body })),
    };
    let _: Value = api.post(&path, &body).await?;
    Ok(())
}

/// Line comments, then the summary as a note, then the approval. GitLab's REST API has no
/// "request changes": that event posts the comments and takes an earlier approval back.
async fn gitlab_submit(api: &Api, repo: &str, r: &NewReview) -> Result<Submitted, ForgeError> {
    let mr = mr_path(repo, r.number);
    let refs = if r.comments.is_empty() {
        None
    } else {
        Some(current_refs(api, repo, r.number, &r.head_sha).await?)
    };
    let mut done = Submitted {
        posted: 0,
        body_posted: false,
        failed: None,
    };
    let result: Result<(), ForgeError> = async {
        if let Some(refs) = &refs {
            for c in &r.comments {
                let body = json!({ "body": c.body, "position": gitlab_position(refs, &c.at) });
                let _: Value = api.post(&format!("{mr}/discussions"), &body).await?;
                done.posted += 1;
            }
        }
        if !r.body.trim().is_empty() {
            let _: Value = api
                .post(&format!("{mr}/notes"), &json!({ "body": r.body }))
                .await?;
            done.body_posted = true;
        }
        match r.event {
            ReviewEvent::Approve => {
                let _: Value = api
                    .post(&format!("{mr}/approve"), &json!({ "sha": r.head_sha }))
                    .await
                    // GitLab answers 401 when this user may not approve this request.
                    .map_err(|e| match e.code {
                        ErrCode::Auth => ForgeError {
                            detail: e.detail,
                            ..ForgeError::new(ErrCode::Forbidden, "").with_message(tr!(
                                "이 Merge Request는 승인할 수 없습니다.",
                                "You can't approve this merge request."
                            ))
                        },
                        _ => e,
                    })?;
            }
            // Fails when there was nothing to take back; that is fine.
            ReviewEvent::RequestChanges => {
                let _ = api
                    .post::<Value, _>(&format!("{mr}/unapprove"), &json!({}))
                    .await;
            }
            ReviewEvent::Comment => {}
        }
        Ok(())
    }
    .await;
    match result {
        Ok(()) => Ok(done),
        // Nothing reached the server: an ordinary error.
        Err(e) if done.posted == 0 && !done.body_posted => Err(e),
        Err(e) => {
            done.failed = Some(e);
            Ok(done)
        }
    }
}

// ───────────── Tauri commands ─────────────

#[tauri::command]
pub async fn forge_pr_comments<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    number: u64,
) -> Result<Conversation, ForgeError> {
    let core = state.core(&app);
    core.pr_comments(&remote_url, number).await
}

#[tauri::command]
pub async fn forge_pr_files<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    remote_url: String,
    number: u64,
) -> Result<PrFiles, ForgeError> {
    let core = state.core(&app);
    core.pr_files(&remote_url, number).await
}

#[tauri::command]
pub async fn forge_add_pr_comment<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    input: NewComment,
) -> Result<(), ForgeError> {
    let core = state.core(&app);
    core.add_pr_comment(input).await
}

#[tauri::command]
pub async fn forge_submit_review<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ForgeState>,
    input: NewReview,
) -> Result<Submitted, ForgeError> {
    let core = state.core(&app);
    core.submit_review(input).await
}
