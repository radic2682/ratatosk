//! Remote URL parsing and matching remotes to forge accounts. No network.

use super::{Account, ForgeKind};

/// A git remote URL taken apart: host and repository path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteRef {
    /// Lower case, without user or port.
    pub host: String,
    /// `owner/repo` (GitLab: `group/sub/repo`), without `.git` and slashes at the ends.
    pub path: String,
    /// True for http(s) URLs (their path may carry a GitLab relative URL root).
    pub http: bool,
}

/// Parses `git@host:owner/repo.git`, `ssh://git@host:22/owner/repo`, `https://host/owner/repo`
/// and `git://host/owner/repo`. Local paths and `file://` give `None`.
pub fn parse_remote(url: &str) -> Option<RemoteRef> {
    let url = url.trim();
    if url.is_empty() || url.contains(char::is_whitespace) {
        return None;
    }
    let (host_part, path, http) = if let Some((scheme, rest)) = url.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        let http = match scheme.as_str() {
            "http" | "https" => true,
            "ssh" | "git" | "git+ssh" | "ssh+git" => false,
            _ => return None,
        };
        let (authority, path) = rest.split_once('/')?;
        (authority, path, http)
    } else {
        // scp-like: [user@]host:path. A path before the first colon means a local path.
        let colon = url.find(':')?;
        if url[..colon].contains('/') || url[..colon].contains('\\') || colon == 1 {
            // `C:\repo` (drive letter) or `./a:b`
            return None;
        }
        (&url[..colon], &url[colon + 1..], false)
    };
    // Drop user info and port.
    let host = host_part.rsplit('@').next()?;
    let host = if let Some(stripped) = host.strip_prefix('[') {
        stripped.split(']').next()?
    } else {
        host.split(':').next()?
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-._:".contains(c))
    {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or("");
    let path = path.trim_matches('/');
    let path = path.strip_prefix("~/").unwrap_or(path);
    let path = path
        .strip_suffix(".git")
        .unwrap_or(path)
        .trim_end_matches('/');
    if path.is_empty() {
        return None;
    }
    Some(RemoteRef {
        host,
        path: path.to_string(),
        http,
    })
}

/// One path segment of an owner or repository name.
pub fn valid_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= 100
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// Checks the path shape a forge accepts: two segments, GitLab two or more.
pub fn valid_repo_path(kind: ForgeKind, path: &str) -> bool {
    let segs: Vec<&str> = path.split('/').collect();
    let n_ok = match kind {
        ForgeKind::Gitlab => (2..=20).contains(&segs.len()),
        _ => segs.len() == 2,
    };
    n_ok && segs.iter().all(|s| valid_segment(s))
}

/// The host of a base URL (`https://git.example.com:8443/gitlab` → `git.example.com`).
pub fn base_host(base_url: &str) -> Option<String> {
    let rest = base_url.split_once("://")?.1;
    let authority = rest.split('/').next()?;
    let host = authority.rsplit('@').next()?;
    let host = if let Some(s) = host.strip_prefix('[') {
        s.split(']').next()?
    } else {
        host.split(':').next()?
    };
    Some(host.to_ascii_lowercase())
}

/// The path prefix of a base URL (`https://host/gitlab` → `gitlab`), empty when none.
pub fn base_path(base_url: &str) -> String {
    base_url
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once('/'))
        .map(|(_, p)| p.trim_matches('/').to_string())
        .unwrap_or_default()
}

/// Hosts that always mean a public forge (their ssh endpoints included).
pub fn known_host_kind(host: &str) -> Option<ForgeKind> {
    match host {
        "github.com" | "ssh.github.com" | "www.github.com" => Some(ForgeKind::Github),
        "gitlab.com" | "altssh.gitlab.com" => Some(ForgeKind::Gitlab),
        "codeberg.org" => Some(ForgeKind::Gitea),
        _ => None,
    }
}

/// Hosts that stand for the account's own host (public forges' ssh aliases).
fn host_aliases(host: &str) -> &'static [&'static str] {
    match host {
        "github.com" => &["ssh.github.com", "www.github.com"],
        "gitlab.com" => &["altssh.gitlab.com"],
        _ => &[],
    }
}

/// Whether the account serves remotes on `host` (its own host, aliases, or hosts the user mapped).
pub fn account_covers(account: &Account, host: &str) -> bool {
    let Some(own) = base_host(&account.base_url) else {
        return false;
    };
    own == host
        || host_aliases(&own).contains(&host)
        || account.hosts.iter().any(|h| h.eq_ignore_ascii_case(host))
}

/// The repository path on the account's forge: a GitLab relative URL root in an https remote
/// is dropped (`https://host/gitlab/group/repo` with base `https://host/gitlab`).
pub fn repo_path_for(account: &Account, r: &RemoteRef) -> Option<String> {
    let mut path = r.path.as_str();
    let prefix = base_path(&account.base_url);
    if r.http && !prefix.is_empty() {
        if let Some(rest) = path.strip_prefix(prefix.as_str()) {
            path = rest.trim_start_matches('/');
        }
    }
    valid_repo_path(account.kind, path).then(|| path.to_string())
}

/// The first account (in list order) that serves this remote, with the repository path.
pub fn find_account<'a>(accounts: &'a [Account], url: &str) -> Option<(&'a Account, String)> {
    let r = parse_remote(url)?;
    accounts
        .iter()
        .filter(|a| account_covers(a, &r.host))
        .find_map(|a| repo_path_for(a, &r).map(|p| (a, p)))
}

/// Same repository on the same forge? Hosts compare through the account (aliases, mapped hosts),
/// paths case-insensitively.
pub fn same_repo(account: &Account, url: &str, repo: &str) -> bool {
    parse_remote(url)
        .filter(|r| account_covers(account, &r.host))
        .and_then(|r| repo_path_for(account, &r))
        .is_some_and(|p| p.eq_ignore_ascii_case(repo))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acct(kind: ForgeKind, base: &str, hosts: &[&str]) -> Account {
        Account {
            id: "a".into(),
            kind,
            base_url: base.into(),
            login: "me".into(),
            hosts: hosts.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn parses_remote_forms() {
        let p = |s: &str| parse_remote(s).map(|r| (r.host, r.path, r.http));
        let gh = Some(("github.com".to_string(), "octo/hello".to_string(), false));
        assert_eq!(p("git@github.com:octo/hello.git"), gh);
        assert_eq!(p("github.com:octo/hello"), gh);
        assert_eq!(p("ssh://git@github.com/octo/hello.git"), gh);
        assert_eq!(p("ssh://git@GitHub.com:22/octo/hello/"), gh);
        assert_eq!(
            p("https://user:secret@github.com/octo/hello.git"), // release-scan-allow
            Some(("github.com".into(), "octo/hello".into(), true))
        );
        assert_eq!(
            p("https://git.example.com:8443/gitlab/team/sub/app.git"),
            Some(("git.example.com".into(), "gitlab/team/sub/app".into(), true))
        );
        assert_eq!(
            p("git://git.example.com/a/b"),
            Some(("git.example.com".into(), "a/b".into(), false))
        );
        assert_eq!(
            p("ssh://git@[::1]:2222/a/b.git"),
            Some(("::1".into(), "a/b".into(), false))
        );
        assert_eq!(p("/srv/git/infra"), None);
        assert_eq!(p("../other"), None);
        assert_eq!(p("file:///srv/git/x"), None);
        assert_eq!(p("C:\\repos\\x"), None);
        assert_eq!(p("git@github.com:"), None);
        assert_eq!(p(""), None);
    }

    #[test]
    fn repo_path_shapes() {
        assert!(valid_repo_path(ForgeKind::Github, "octo/hello"));
        assert!(!valid_repo_path(ForgeKind::Github, "a/b/c"));
        assert!(!valid_repo_path(ForgeKind::Gitea, "a/.."));
        assert!(valid_repo_path(ForgeKind::Gitlab, "group/sub/repo"));
        assert!(!valid_repo_path(ForgeKind::Gitlab, "repo"));
        assert!(!valid_repo_path(ForgeKind::Gitlab, "a/b c"));
        assert!(!valid_repo_path(ForgeKind::Github, "a/b%2f"));
    }

    #[test]
    fn matches_accounts() {
        let accounts = vec![
            acct(ForgeKind::Github, "https://github.com", &[]),
            acct(
                ForgeKind::Gitlab,
                "https://git.example.com/gitlab",
                &["gitlab-ssh"],
            ),
            acct(ForgeKind::Gitea, "https://forge.example.org", &[]),
        ];
        let f = |u: &str| find_account(&accounts, u).map(|(a, p)| (a.kind, p));
        assert_eq!(
            f("git@ssh.github.com:octo/hello.git"),
            Some((ForgeKind::Github, "octo/hello".into()))
        );
        assert_eq!(
            f("https://git.example.com/gitlab/team/sub/app.git"),
            Some((ForgeKind::Gitlab, "team/sub/app".into()))
        );
        // ssh remotes have no relative URL root; a mapped ssh alias works too.
        assert_eq!(
            f("git@gitlab-ssh:team/app.git"),
            Some((ForgeKind::Gitlab, "team/app".into()))
        );
        assert_eq!(
            f("ssh://git@forge.example.org:2222/me/dots.git"),
            Some((ForgeKind::Gitea, "me/dots".into()))
        );
        assert_eq!(f("git@gitlab.com:x/y.git"), None);
        assert_eq!(f("git@github.com:too/many/parts.git"), None);
        assert!(same_repo(
            &accounts[0],
            "https://github.com/Octo/Hello",
            "octo/hello"
        ));
        assert!(!same_repo(
            &accounts[0],
            "git@github.com:fork/hello",
            "octo/hello"
        ));
    }

    #[test]
    fn base_url_parts() {
        assert_eq!(
            base_host("https://Git.Example.com:8443/x"),
            Some("git.example.com".into())
        );
        assert_eq!(base_path("https://git.example.com/gitlab/"), "gitlab");
        assert_eq!(base_path("https://git.example.com"), "");
        assert_eq!(known_host_kind("codeberg.org"), Some(ForgeKind::Gitea));
    }
}
