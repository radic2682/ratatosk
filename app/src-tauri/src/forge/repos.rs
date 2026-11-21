//! The user's repositories on one connected account, for the Clone dialog's list.
//!
//! GitHub: `GET /user/repos?affiliation=owner,collaborator,organization_member&sort=updated`
//! (100 a page, up to 10 pages). GitLab: `GET /projects?membership=true&order_by=last_activity_at`
//! (100 a page, up to 10 pages). Gitea/Forgejo: `GET /user/repos?limit=50` (up to 20 pages).
//! Pages follow `Link` on the account's own origin (see `http::Api`), so the token goes nowhere
//! else. The result is sorted by update time, newest first, and kept in memory for a short while.

use super::http::Api;
use super::*;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How long a list is reused before the next read asks the server again.
pub(crate) const CACHE_TTL: Duration = Duration::from_secs(120);
pub(crate) const GITHUB_PAGES: usize = 10;
pub(crate) const GITLAB_PAGES: usize = 10;
pub(crate) const GITEA_PAGES: usize = 20;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeRepo {
    /// `owner/name` (GitLab: the full path, `group/sub/project`).
    pub full_name: String,
    pub description: Option<String>,
    pub private: bool,
    pub fork: bool,
    pub archived: bool,
    pub ssh_url: String,
    pub https_url: String,
    /// ISO 8601 as the server wrote it.
    pub updated_at: String,
    pub web_url: Option<String>,
}

/// Lists kept per account for `CACHE_TTL`.
#[derive(Default)]
pub(crate) struct RepoCache(Mutex<HashMap<String, (Instant, Vec<ForgeRepo>)>>);

impl RepoCache {
    pub fn get(&self, account_id: &str) -> Option<Vec<ForgeRepo>> {
        let m = lock(&self.0);
        let (at, list) = m.get(account_id)?;
        (at.elapsed() < CACHE_TTL).then(|| list.clone())
    }
    pub fn put(&self, account_id: &str, list: &[ForgeRepo]) {
        lock(&self.0).insert(account_id.to_string(), (Instant::now(), list.to_vec()));
    }
    pub fn forget(&self, account_id: &str) {
        lock(&self.0).remove(account_id);
    }
}

/// A clone address from a server is offered only when it can't be mistaken for an option and
/// holds no whitespace or control characters.
fn clone_url(s: Option<String>) -> Option<String> {
    s.map(|u| u.trim().to_string()).filter(|u| {
        !u.is_empty()
            && u.len() < 2048
            && !u.starts_with('-')
            && !u.contains(|c: char| c.is_whitespace() || c.is_control())
    })
}

fn https_clone_url(s: Option<String>) -> Option<String> {
    clone_url(s).filter(|u| u.starts_with("https://") || u.starts_with("http://"))
}

fn description(s: Option<String>) -> Option<String> {
    s.map(|d| d.trim().chars().take(300).collect::<String>())
        .filter(|d| !d.is_empty())
}

/// RFC 3339 to seconds since the epoch (UTC), for ordering across servers that write the time
/// zone differently (`Z`, `+09:00`). Unreadable text sorts as the oldest.
pub(crate) fn epoch(s: &str) -> i64 {
    let parse = || -> Option<i64> {
        let b = s.as_bytes();
        let num = |from: usize, len: usize| -> Option<i64> {
            s.get(from..from + len)?.parse::<i64>().ok()
        };
        if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
            return None;
        }
        let (y, m, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
        let (hh, mm, ss) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
        if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
            return None;
        }
        // Days from the civil date (Howard Hinnant's algorithm).
        let y = if m <= 2 { y - 1 } else { y };
        let era = y.div_euclid(400);
        let yoe = y - era * 400;
        let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146_097 + doe - 719_468;
        let mut rest = &s[19..];
        if let Some(r) = rest.strip_prefix('.') {
            rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
        }
        let offset = match rest.as_bytes().first() {
            Some(b'+') | Some(b'-') if rest.len() >= 6 => {
                let sign = if rest.starts_with('-') { -1 } else { 1 };
                let h = rest.get(1..3)?.parse::<i64>().ok()?;
                let mi = rest.get(4..6)?.parse::<i64>().ok()?;
                sign * (h * 3600 + mi * 60)
            }
            _ => 0,
        };
        Some(days * 86_400 + hh * 3600 + mm * 60 + ss - offset)
    };
    parse().unwrap_or(0)
}

/// Newest first; equal times keep the name order.
pub(crate) fn sort(list: &mut [ForgeRepo]) {
    list.sort_by(|a, b| {
        epoch(&b.updated_at)
            .cmp(&epoch(&a.updated_at))
            .then_with(|| a.full_name.cmp(&b.full_name))
    });
}

// ───────────── GitHub ─────────────

mod gh {
    use super::*;

    #[derive(Deserialize)]
    pub struct Repo {
        pub full_name: String,
        pub description: Option<String>,
        #[serde(default)]
        pub private: bool,
        #[serde(default)]
        pub fork: bool,
        #[serde(default)]
        pub archived: bool,
        pub ssh_url: Option<String>,
        pub clone_url: Option<String>,
        pub updated_at: Option<String>,
        pub pushed_at: Option<String>,
        pub html_url: Option<String>,
    }

    pub fn convert(r: Repo) -> Option<ForgeRepo> {
        if !remote::valid_repo_path(ForgeKind::Github, &r.full_name) {
            return None;
        }
        Some(ForgeRepo {
            full_name: r.full_name,
            description: description(r.description),
            private: r.private,
            fork: r.fork,
            archived: r.archived,
            ssh_url: clone_url(r.ssh_url)?,
            https_url: https_clone_url(r.clone_url)?,
            // `sort=updated` orders by `updated_at`; a push is the more useful "recent".
            updated_at: r.updated_at.or(r.pushed_at).unwrap_or_default(),
            web_url: web_link(r.html_url),
        })
    }

    pub async fn list(api: &Api) -> Result<Vec<ForgeRepo>, ForgeError> {
        let (repos, _): (Vec<Repo>, bool) = api
            .get_pages_max(
                "/user/repos",
                &[
                    (
                        "affiliation",
                        "owner,collaborator,organization_member".into(),
                    ),
                    ("sort", "updated".into()),
                    ("per_page", "100".into()),
                ],
                GITHUB_PAGES,
            )
            .await?;
        Ok(repos.into_iter().filter_map(convert).collect())
    }
}

// ───────────── GitLab ─────────────

mod gl {
    use super::*;

    #[derive(Deserialize)]
    pub struct Parent {}

    #[derive(Deserialize)]
    pub struct Project {
        pub path_with_namespace: String,
        pub description: Option<String>,
        pub visibility: Option<String>,
        pub forked_from_project: Option<Parent>,
        #[serde(default)]
        pub archived: bool,
        pub ssh_url_to_repo: Option<String>,
        pub http_url_to_repo: Option<String>,
        pub last_activity_at: Option<String>,
        pub web_url: Option<String>,
    }

    pub fn convert(p: Project) -> Option<ForgeRepo> {
        if !remote::valid_repo_path(ForgeKind::Gitlab, &p.path_with_namespace) {
            return None;
        }
        Some(ForgeRepo {
            full_name: p.path_with_namespace,
            description: description(p.description),
            // Internal projects are open to every signed-in user of the server: not private.
            private: p.visibility.as_deref() == Some("private"),
            fork: p.forked_from_project.is_some(),
            archived: p.archived,
            ssh_url: clone_url(p.ssh_url_to_repo)?,
            https_url: https_clone_url(p.http_url_to_repo)?,
            updated_at: p.last_activity_at.unwrap_or_default(),
            web_url: web_link(p.web_url),
        })
    }

    /// No `simple=true`: that shortens the answer but leaves out visibility, archived and fork.
    pub async fn list(api: &Api) -> Result<Vec<ForgeRepo>, ForgeError> {
        let (projects, _): (Vec<Project>, bool) = api
            .get_pages_max(
                "/projects",
                &[
                    ("membership", "true".into()),
                    ("order_by", "last_activity_at".into()),
                    ("per_page", "100".into()),
                ],
                GITLAB_PAGES,
            )
            .await?;
        Ok(projects.into_iter().filter_map(convert).collect())
    }
}

// ───────────── Gitea / Forgejo ─────────────

mod gt {
    use super::*;

    #[derive(Deserialize)]
    pub struct Repo {
        pub full_name: String,
        pub description: Option<String>,
        #[serde(default)]
        pub private: bool,
        #[serde(default)]
        pub fork: bool,
        #[serde(default)]
        pub archived: bool,
        pub ssh_url: Option<String>,
        pub clone_url: Option<String>,
        pub updated_at: Option<String>,
        pub html_url: Option<String>,
    }

    pub fn convert(r: Repo) -> Option<ForgeRepo> {
        if !remote::valid_repo_path(ForgeKind::Gitea, &r.full_name) {
            return None;
        }
        Some(ForgeRepo {
            full_name: r.full_name,
            description: description(r.description),
            private: r.private,
            fork: r.fork,
            archived: r.archived,
            ssh_url: clone_url(r.ssh_url)?,
            https_url: https_clone_url(r.clone_url)?,
            updated_at: r.updated_at.unwrap_or_default(),
            web_url: web_link(r.html_url),
        })
    }

    pub async fn list(api: &Api) -> Result<Vec<ForgeRepo>, ForgeError> {
        let (repos, _): (Vec<Repo>, bool) = api
            .get_pages_max("/user/repos", &[("limit", "50".into())], GITEA_PAGES)
            .await?;
        Ok(repos.into_iter().filter_map(convert).collect())
    }
}

/// Reads and sorts the account's repositories.
pub(crate) async fn list(api: &Api) -> Result<Vec<ForgeRepo>, ForgeError> {
    let mut out = match api.kind {
        ForgeKind::Github => gh::list(api).await?,
        ForgeKind::Gitlab => gl::list(api).await?,
        ForgeKind::Gitea => gt::list(api).await?,
    };
    sort(&mut out);
    Ok(out)
}

#[cfg(test)]
mod unit {
    use super::*;

    #[test]
    fn reads_times_with_any_zone() {
        assert_eq!(epoch("1970-01-01T00:00:00Z"), 0);
        assert_eq!(epoch("2026-11-01T10:00:00Z"), 1_793_527_200);
        assert_eq!(
            epoch("2026-11-01T19:00:00+09:00"),
            epoch("2026-11-01T10:00:00Z")
        );
        assert_eq!(
            epoch("2026-11-01T10:00:00.123456Z"),
            epoch("2026-11-01T10:00:00Z")
        );
        assert_eq!(
            epoch("2026-11-01T05:30:00-04:30"),
            epoch("2026-11-01T10:00:00Z")
        );
        assert_eq!(epoch("nonsense"), 0);
        assert_eq!(epoch(""), 0);
    }

    #[test]
    fn clone_addresses_are_vetted() {
        assert_eq!(
            clone_url(Some(" git@h:o/r.git ".into())).as_deref(),
            Some("git@h:o/r.git")
        );
        assert!(clone_url(Some("--upload-pack=x".into())).is_none());
        assert!(clone_url(Some("git@h:o/r .git".into())).is_none());
        assert!(clone_url(None).is_none());
        assert!(https_clone_url(Some("ssh://git@h/o/r.git".into())).is_none());
        assert!(https_clone_url(Some("https://h/o/r.git".into())).is_some());
    }
}
