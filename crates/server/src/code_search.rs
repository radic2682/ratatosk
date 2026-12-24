//! `SearchCode`: `git log -S` / `-G` over the tips of the graph.

use std::path::Path;
use std::time::Duration;

use ratatosk_protocol::{
    check_code_query, parse_code_hits, CodeHit, ErrorCode, RpcError, CODE_SEARCH_FORMAT,
    CODE_SEARCH_MAX,
};

use crate::diff::check_rel_path;
use crate::git;

pub struct Query<'a> {
    pub text: &'a str,
    pub regex: bool,
    pub ignore_case: bool,
    pub path: Option<&'a str>,
    pub limit: u32,
    /// Every branch, remote branch and tag besides `tips`.
    pub all_refs: bool,
}

pub struct Found {
    pub hits: Vec<CodeHit>,
    pub truncated: bool,
    pub timed_out: bool,
}

/// Searches the history of `tips` (commit ids; with `all_refs` of every branch
/// and tag too), for at most `budget`. The text
/// is one argument glued to its option, so it can neither become an option of
/// its own nor reach a shell.
pub fn search(
    root: &Path,
    tips: &[String],
    q: &Query,
    budget: Duration,
) -> Result<Found, RpcError> {
    let bad = |message: String| RpcError {
        code: ErrorCode::BadRequest,
        message,
    };
    check_code_query(q.text).map_err(|m| bad(m.into()))?;
    let path = q.path.filter(|p| !p.is_empty());
    if let Some(p) = path {
        check_rel_path(p)?;
    }
    let mut found = Found {
        hits: Vec::new(),
        truncated: false,
        timed_out: false,
    };
    // no revisions on stdin would make `git log` fall back to HEAD
    if tips.is_empty() && !q.all_refs {
        return Ok(found);
    }
    let limit = q.limit.clamp(1, CODE_SEARCH_MAX) as usize;
    let mut c = git::read_cmd(root);
    c.args(["-c", "log.follow=false", "log", "--stdin", "-z"])
        .args(["--no-textconv", "--no-ext-diff", "--no-show-signature"])
        .arg(CODE_SEARCH_FORMAT)
        // one more than asked, to know whether there is more
        .arg(format!("-n{}", limit + 1));
    if q.all_refs {
        c.args(["--branches", "--remotes", "--tags"]);
    }
    if q.ignore_case {
        c.arg("--regexp-ignore-case");
    }
    let flag = if q.regex { "-G" } else { "-S" };
    c.arg(format!("{flag}{}", q.text)).arg("--");
    if let Some(p) = path {
        c.arg(git::lit(p));
    }
    let mut input = tips.join("\n");
    input.push('\n');
    if tips.is_empty() {
        input.clear();
    }
    let (out, timed_out) = git::run_partial(&mut c, Some(input.as_bytes()), budget)?;
    if !timed_out && !out.ok() {
        return Err(git::git_failed("log", &out));
    }
    found.hits = parse_code_hits(&out.stdout);
    found.truncated = timed_out || found.hits.len() > limit;
    found.timed_out = timed_out;
    found.hits.truncate(limit);
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Repo(tempfile::TempDir);

    impl Repo {
        fn new() -> Repo {
            let r = Repo(tempfile::tempdir().unwrap());
            r.git(&["init", "-q", "-b", "main"]);
            r.git(&["config", "user.name", "Dev"]);
            r.git(&["config", "user.email", "dev@example.com"]);
            r.git(&["config", "core.autocrlf", "false"]);
            r
        }

        fn git(&self, args: &[&str]) -> String {
            let out = git::run_ok(git::cmd(self.0.path()).args(args), "test").unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }

        fn commit(&self, file: &str, text: &str, subject: &str) {
            let path = self.0.path().join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", subject]);
        }

        fn find(&self, q: Query) -> Result<Found, RpcError> {
            let tips = vec![self.git(&["rev-parse", "HEAD"])];
            search(self.0.path(), &tips, &q, Duration::from_secs(30))
        }

        fn subjects(&self, q: Query) -> Vec<String> {
            let found = self.find(q).unwrap();
            found.hits.into_iter().map(|h| h.summary).collect()
        }
    }

    fn q(text: &str) -> Query<'_> {
        Query {
            text,
            regex: false,
            ignore_case: false,
            path: None,
            limit: 50,
            all_refs: false,
        }
    }

    #[test]
    fn all_refs_reaches_commits_outside_the_tips() {
        let r = Repo::new();
        r.commit("a.txt", "one\n", "start");
        r.git(&["checkout", "-q", "-b", "side"]);
        r.commit("s.txt", "needle\n", "on a branch");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["checkout", "-q", "--detach"]);
        r.commit("t.txt", "needle too\n", "only tagged");
        r.git(&["tag", "-a", "-m", "v", "v1"]);
        r.git(&["tag", "-a", "-m", "tree", "tree", "HEAD^{tree}"]);
        r.git(&["checkout", "-q", "main"]);
        assert!(r.subjects(q("needle")).is_empty());
        let all = Query {
            all_refs: true,
            ..q("needle")
        };
        let mut got = r.subjects(all);
        got.sort();
        assert_eq!(got, ["on a branch", "only tagged"]);
        let no_tips = Query {
            all_refs: true,
            ..q("needle")
        };
        let found = search(r.0.path(), &[], &no_tips, Duration::from_secs(30)).unwrap();
        assert_eq!(found.hits.len(), 2);
    }

    #[test]
    fn finds_the_commits_that_add_and_remove_text() {
        let r = Repo::new();
        r.commit("a.txt", "one\n", "start");
        r.commit("a.txt", "one\nfn needle() {}\n", "add it");
        r.commit("a.txt", "one\nfn needle() {}\ntwo\n", "beside it");
        r.commit("a.txt", "one\ntwo\n", "remove it");
        assert_eq!(r.subjects(q("needle")), ["remove it", "add it"]);
        let found = r.find(q("needle")).unwrap();
        assert!(!found.truncated && !found.timed_out);
        assert_eq!(found.hits[0].author, "Dev");
        assert_eq!(found.hits[0].sha.len(), 40);
        assert!(found.hits[0].time > 0);
        assert!(r.subjects(q("nowhere")).is_empty());
    }

    #[test]
    fn regex_ignore_case_and_path() {
        let r = Repo::new();
        r.commit("src/a.rs", "let Alpha = 1;\n", "alpha");
        r.commit("doc/b.md", "beta42\n", "beta");
        assert!(r.subjects(q("alpha")).is_empty());
        let ci = Query {
            ignore_case: true,
            ..q("alpha")
        };
        assert_eq!(r.subjects(ci), ["alpha"]);
        // -G takes an extended regular expression
        let re = |text| Query {
            regex: true,
            ..q(text)
        };
        assert_eq!(r.subjects(re("(beta|gamma)[0-9]+")), ["beta"]);
        assert!(r.subjects(q("(beta|gamma)[0-9]+")).is_empty());
        let re_ci = Query {
            ignore_case: true,
            ..re("^LET ")
        };
        assert_eq!(r.subjects(re_ci), ["alpha"]);
        let under = |text, path| Query {
            path: Some(path),
            ..q(text)
        };
        assert_eq!(r.subjects(under("a", "src")), ["alpha"]);
        assert_eq!(r.subjects(under("a", "src/")), ["alpha"]);
        assert_eq!(r.subjects(under("a", "doc/b.md")), ["beta"]);
        // a literal path, not a glob
        assert!(r.subjects(under("a", "*.rs")).is_empty());
        assert!(r.find(under("a", "../x")).is_err());
    }

    #[test]
    fn odd_text_is_searched_as_it_is() {
        let r = Repo::new();
        let line = "say \"hi\" 'there' -n --all $(id) `id` ; & | 한글 café\n";
        r.commit("a.txt", line, "odd");
        for text in [
            "\"hi\" 'there'",
            "-n --all",
            "--all",
            "-S",
            "$(id) `id` ; & |",
            "한글 café",
        ] {
            let found = r.subjects(q(text));
            if text == "-S" {
                assert!(found.is_empty(), "{text}");
            } else {
                assert_eq!(found, ["odd"], "{text}");
            }
        }
        let ci = Query {
            ignore_case: true,
            ..q("한글 CAF")
        };
        assert_eq!(r.subjects(ci), ["odd"]);
        assert!(r.find(q("")).is_err());
        assert!(r.find(q("a\0b")).is_err());
        let broken = Query {
            regex: true,
            ..q("(")
        };
        let e = r.find(broken).err().unwrap();
        assert_eq!(e.code, ErrorCode::GitFailed);
        assert!(e.message.contains("invalid regex"), "{}", e.message);
    }

    #[test]
    fn stops_at_the_limit() {
        let r = Repo::new();
        for i in 0..4 {
            r.commit(&format!("f{i}"), "needle\n", &format!("c{i}"));
        }
        let limit = |limit| Query {
            limit,
            ..q("needle")
        };
        let two = r.find(limit(2)).unwrap();
        assert_eq!(two.hits.len(), 2);
        assert!(two.truncated && !two.timed_out);
        let all = r.find(limit(4)).unwrap();
        assert_eq!(all.hits.len(), 4);
        assert!(!all.truncated);
    }

    #[test]
    fn a_stopped_git_keeps_what_it_printed() {
        let r = Repo::new();
        let mut c = git::read_cmd(r.0.path());
        c.args(["-c", "alias.slow=!printf 'a\\0'; sleep 20", "slow"]);
        let started = std::time::Instant::now();
        let (out, timed_out) = git::run_partial(&mut c, None, Duration::from_secs(3)).unwrap();
        assert!(timed_out);
        assert_eq!(out.stdout, b"a\0");
        assert!(started.elapsed() < Duration::from_secs(15));
    }
}
