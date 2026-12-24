//! Forge tests against local mock HTTP servers (one per forge kind). Nothing here talks to a
//! real service.

use super::store::MemoryStore;
use super::*;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone)]
struct Req {
    method: String,
    path: String,
    query: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Req {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    fn has(&self, kv: &str) -> bool {
        self.query.split('&').any(|p| p == kv)
    }
}

struct Resp {
    status: u16,
    body: String,
    headers: Vec<(String, String)>,
}

fn json(status: u16, v: serde_json::Value) -> Resp {
    Resp {
        status,
        body: v.to_string(),
        headers: vec![],
    }
}

type Handler = dyn Fn(&Req) -> Resp + Send + Sync;

struct Mock {
    base: String,
    log: Arc<Mutex<Vec<Req>>>,
}

impl Mock {
    /// Starts a server on a free loopback port; `make` gets the base URL and returns the router.
    fn start(make: impl FnOnce(String) -> Box<Handler>) -> Mock {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let handler = make(base.clone());
        let log = Arc::new(Mutex::new(Vec::new()));
        let log2 = log.clone();
        std::thread::spawn(move || {
            for mut rq in server.incoming_requests() {
                let url = rq.url().to_string();
                let (path, query) = url.split_once('?').unwrap_or((&url, ""));
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                let req = Req {
                    method: rq.method().as_str().to_string(),
                    path: path.to_string(),
                    query: query.to_string(),
                    headers: rq
                        .headers()
                        .iter()
                        .map(|h| (h.field.as_str().to_string(), h.value.as_str().to_string()))
                        .collect(),
                    body,
                };
                lock(&log2).push(req.clone());
                let r = handler(&req);
                let mut resp = tiny_http::Response::from_string(r.body).with_status_code(r.status);
                resp.add_header(
                    tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap(),
                );
                for (k, v) in r.headers {
                    resp.add_header(tiny_http::Header::from_bytes(k, v).unwrap());
                }
                let _ = rq.respond(resp);
            }
        });
        Mock { base, log }
    }
    fn requests(&self) -> Vec<Req> {
        lock(&self.log).clone()
    }
    fn count(&self, path: &str) -> usize {
        self.requests().iter().filter(|r| r.path == path).count()
    }
}

fn core() -> (ForgeCore, Arc<MemoryStore>) {
    let secrets = Arc::new(MemoryStore::default());
    (ForgeCore::new(None, secrets.clone()), secrets)
}

const TOKEN: &str = "tok_secret_123456";

async fn connect(core: &ForgeCore, kind: ForgeKind, base: &str) -> Account {
    core.add_account(NewAccount {
        kind,
        base_url: base.into(),
        token: TOKEN.into(),
        hosts: vec![],
    })
    .await
    .unwrap()
}

fn remotes(origin: &str) -> Vec<RemoteIn> {
    vec![RemoteIn {
        name: "origin".into(),
        url: Some(origin.into()),
    }]
}

// ───────────── GitHub ─────────────

fn gh_pull(n: u64, base: &str, head_repo: &str, state: &str) -> serde_json::Value {
    serde_json::json!({
        "number": n,
        "title": format!("PR {n}"),
        "user": {"login": "alice"},
        "state": state,
        "merged_at": null,
        "draft": n == 2,
        "head": {"ref": format!("feature-{n}"), "sha": format!("{:040x}", n),
                 "repo": {"full_name": head_repo, "ssh_url": format!("git@127.0.0.1:{head_repo}.git"),
                          "clone_url": format!("{base}/{head_repo}.git")}},
        "base": {"ref": "main", "sha": "0000000", "repo": null},
        "updated_at": "2026-11-01T10:00:00Z",
        "created_at": "2026-10-30T10:00:00Z",
        "html_url": format!("{base}/octo/hello/pull/{n}"),
        "body": "## Summary\n<script>alert(1)</script>\n- item",
        "comments": 2,
        "review_comments": 1,
        "additions": 10,
        "deletions": 3,
        "changed_files": 2,
        "mergeable": true
    })
}

fn github_router(base: String) -> Box<Handler> {
    Box::new(move |r: &Req| {
        if r.header("authorization") != Some(&format!("Bearer {TOKEN}")[..]) {
            return json(401, serde_json::json!({"message": "Bad credentials"}));
        }
        assert_eq!(r.header("accept"), Some("application/vnd.github+json"));
        assert!(r.header("user-agent").unwrap().starts_with("Ratatosk/"));
        match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/api/v3/user") => json(200, serde_json::json!({"login": "alice"})),
            ("GET", "/api/v3/repos/octo/hello/pulls") if r.has("page=2") => json(
                200,
                serde_json::json!([gh_pull(3, &base, "fork/hello", "open")]),
            ),
            ("GET", "/api/v3/repos/octo/hello/pulls") => {
                assert!(r.has("state=open") && r.has("per_page=50"));
                Resp {
                    status: 200,
                    body: serde_json::json!([
                        gh_pull(1, &base, "octo/hello", "open"),
                        gh_pull(2, &base, "octo/hello", "open")
                    ])
                    .to_string(),
                    headers: vec![(
                        "Link".into(),
                        format!(
                            "<{base}/api/v3/repos/octo/hello/pulls?state=open&page=2>; rel=\"next\""
                        ),
                    )],
                }
            }
            ("GET", p)
                if p.starts_with("/api/v3/repos/octo/hello/commits/")
                    && p.ends_with("/check-runs") =>
            {
                let failing = p.contains(&format!("{:040x}", 2));
                json(
                    200,
                    serde_json::json!({"total_count": 1, "check_runs": [
                        {"name": "build", "status": "completed",
                         "conclusion": if failing { "failure" } else { "success" },
                         "html_url": "javascript:alert(1)"}
                    ]}),
                )
            }
            ("GET", p)
                if p.starts_with("/api/v3/repos/octo/hello/commits/") && p.ends_with("/status") =>
            {
                json(
                    200,
                    serde_json::json!({"state": "pending", "statuses": [
                        {"context": "ci/legacy", "state": "pending", "target_url": format!("{base}/ci/1")}
                    ]}),
                )
            }
            ("GET", "/api/v3/repos/octo/hello/pulls/1") => {
                json(200, gh_pull(1, &base, "octo/hello", "open"))
            }
            ("GET", "/api/v3/repos/octo/hello/pulls/3") => {
                json(200, gh_pull(3, &base, "fork/hello", "open"))
            }
            ("GET", "/api/v3/repos/octo/hello/pulls/4") => {
                // the fork was deleted: GitHub reports no head repository
                let mut p = gh_pull(4, &base, "gone/hello", "open");
                p["head"]["repo"] = serde_json::Value::Null;
                json(200, p)
            }
            ("GET", "/api/v3/repos/octo/hello/pulls/1/reviews") => json(
                200,
                serde_json::json!([
                    {"user": {"login": "bob"}, "state": "CHANGES_REQUESTED"},
                    {"user": {"login": "carol"}, "state": "APPROVED"},
                    {"user": {"login": "bob"}, "state": "COMMENTED"},
                    {"user": {"login": "bob"}, "state": "APPROVED"}
                ]),
            ),
            ("POST", "/api/v3/repos/octo/hello/pulls") => {
                let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
                assert_eq!(v["head"], "fork:topic");
                assert_eq!(v["base"], "main");
                assert_eq!(v["draft"], true);
                let mut p = gh_pull(9, &base, "fork/hello", "open");
                p["title"] = v["title"].clone();
                json(201, p)
            }
            ("GET", "/api/v3/repos/octo/hello/issues") => json(
                200,
                serde_json::json!([
                    {"number": 5, "title": "Bug", "user": {"login": "dan"}, "state": "open",
                     "labels": [{"name": "bug"}], "comments": 4, "updated_at": "2026-11-02T00:00:00Z",
                     "html_url": format!("{base}/octo/hello/issues/5")},
                    {"number": 1, "title": "PR as issue", "user": {"login": "alice"}, "state": "open",
                     "labels": [], "comments": 0, "updated_at": "2026-11-01T00:00:00Z",
                     "html_url": "x", "pull_request": {"url": "x"}}
                ]),
            ),
            _ => json(404, serde_json::json!({"message": "Not Found"})),
        }
    })
}

#[tokio::test]
async fn github_end_to_end() {
    let mock = Mock::start(github_router);
    let (core, secrets) = core();
    let acct = connect(&core, ForgeKind::Github, &mock.base).await;
    assert_eq!(acct.login, "alice");
    assert_eq!(secrets.get(&acct.id).unwrap().as_deref(), Some(TOKEN));
    let origin = "git@127.0.0.1:octo/hello.git";

    let det = core.detect(&remotes(origin));
    assert_eq!(det[0].kind, Some(ForgeKind::Github));
    assert_eq!(det[0].repo.as_deref(), Some("octo/hello"));
    assert_eq!(det[0].account_id.as_deref(), Some(acct.id.as_str()));

    let list = core.list_prs(origin, ListState::Open).await.unwrap();
    assert_eq!(list.items.len(), 3, "two pages read");
    assert!(!list.truncated);
    assert_eq!(list.items[0].checks, Some(CheckState::Pending));
    assert_eq!(list.items[1].checks, Some(CheckState::Failure));
    assert!(list.items[1].draft);
    assert_eq!(list.items[0].comments, Some(3));

    let d = core.pr_detail(origin, 1).await.unwrap();
    assert_eq!(d.summary.author, "alice");
    // bob's latest decisive review is an approval.
    assert_eq!(d.review, ReviewState::Approved);
    assert_eq!(d.check_list.len(), 2);
    assert_eq!(d.check_list[0].url, None, "non-http links are dropped");
    assert!(d.body.contains("<script>"), "body stays source text");
    assert_eq!(d.head_repo, None);

    let created = core
        .create_pr(NewPr {
            remote_url: origin.into(),
            head_remote_url: Some("git@127.0.0.1:fork/hello.git".into()),
            head: "topic".into(),
            base: "main".into(),
            title: "Add topic".into(),
            body: "Body".into(),
            draft: true,
        })
        .await
        .unwrap();
    assert_eq!(created.number, 9);
    assert_eq!(created.title, "Add topic");

    let issues = core.list_issues(origin, ListState::Open).await.unwrap();
    assert_eq!(issues.items.len(), 1, "pull requests filtered out");
    assert_eq!(issues.items[0].labels, vec!["bug".to_string()]);

    // Same repository: the PR head ref from origin, origin/feature-1 as the fallback.
    let plan = core.checkout_pr(origin, 1, &remotes(origin)).await.unwrap();
    assert_eq!(plan.remote, "origin");
    assert_eq!(plan.add_remote, None);
    assert_eq!(
        plan.fetch_refspecs,
        vec!["+refs/pull/1/head:refs/remotes/origin/pr/1".to_string()]
    );
    assert_eq!(plan.remote_branch, "origin/pr/1");
    assert_eq!(plan.refspec, "pull/1/head");
    assert_eq!(plan.branch, "feature-1");
    let fb = plan.fallback.unwrap();
    assert_eq!(
        (fb.remote.as_str(), fb.add_remote, fb.remote_branch.as_str()),
        ("origin", None, "origin/feature-1")
    );

    // A fork with no remote yet: still the base remote first, no remote added; the fallback
    // adds one named after the owner, ssh like origin.
    let plan = core.checkout_pr(origin, 3, &remotes(origin)).await.unwrap();
    assert_eq!(plan.remote, "origin");
    assert_eq!(plan.add_remote, None);
    assert_eq!(plan.remote_branch, "origin/pr/3");
    let fb = plan.fallback.unwrap();
    let add = fb.add_remote.unwrap();
    assert_eq!(add.name, "fork");
    assert_eq!(add.url, "git@127.0.0.1:fork/hello.git");
    assert_eq!(fb.remote_branch, "fork/feature-3");

    // An https origin gets the https clone URL in the fallback.
    let https = format!("{}/octo/hello.git", mock.base);
    let plan = core.checkout_pr(&https, 3, &remotes(&https)).await.unwrap();
    assert!(plan
        .fallback
        .unwrap()
        .add_remote
        .unwrap()
        .url
        .starts_with("http://127.0.0.1"));

    // The fork already a remote: the fallback uses it.
    let mut rs = remotes(origin);
    rs.push(RemoteIn {
        name: "theirs".into(),
        url: Some("ssh://git@127.0.0.1/fork/hello".into()),
    });
    let plan = core.checkout_pr(origin, 3, &rs).await.unwrap();
    let fb = plan.fallback.unwrap();
    assert_eq!((fb.remote.as_str(), fb.add_remote), ("theirs", None));

    // The fork was deleted: the PR head ref still works, there is no fallback.
    let plan = core.checkout_pr(origin, 4, &remotes(origin)).await.unwrap();
    assert_eq!(
        plan.fetch_refspecs,
        vec!["+refs/pull/4/head:refs/remotes/origin/pr/4".to_string()]
    );
    assert_eq!(plan.remote_branch, "origin/pr/4");
    assert_eq!((plan.add_remote, plan.fallback), (None, None));

    // A base remote whose name can't go into a ref: the source route is the plan.
    let odd = vec![RemoteIn {
        name: "my origin".into(),
        url: Some(origin.into()),
    }];
    let plan = core.checkout_pr(origin, 3, &odd).await.unwrap();
    assert!(plan.fetch_refspecs.is_empty());
    assert_eq!(plan.remote, "fork");
    assert_eq!(plan.remote_branch, "fork/feature-3");
    assert!(plan.add_remote.is_some() && plan.fallback.is_none());
    // ... and with the fork deleted too, there is nothing to fetch.
    let e = core.checkout_pr(origin, 4, &odd).await.unwrap_err();
    assert_eq!(e.code, ErrCode::NotFound);

    // The token went out only as a header, never in a URL.
    for r in mock.requests() {
        assert!(!r.path.contains(TOKEN) && !r.query.contains(TOKEN));
    }
}

// ───────────── GitLab ─────────────

fn gl_mr(iid: u64, base: &str, source: u64) -> serde_json::Value {
    serde_json::json!({
        "iid": iid, "title": format!("MR {iid}"), "author": {"username": "erin"},
        "state": "opened", "draft": false, "work_in_progress": false,
        "source_branch": format!("topic-{iid}"), "target_branch": "main",
        "sha": format!("{:040x}", iid), "updated_at": "2026-11-03T00:00:00Z",
        "created_at": "2026-11-01T00:00:00Z",
        "web_url": format!("{base}/team/sub/app/-/merge_requests/{iid}"),
        "user_notes_count": 7, "description": "Fixes **things**",
        "source_project_id": source, "target_project_id": 10,
        "head_pipeline": {"status": if iid == 1 { "success" } else { "running" }, "web_url": format!("{base}/p/1")},
        "changes_count": "4", "has_conflicts": false
    })
}

fn gitlab_router(base: String) -> Box<Handler> {
    Box::new(move |r: &Req| {
        if r.header("private-token") != Some(TOKEN) {
            return json(401, serde_json::json!({"message": "401 Unauthorized"}));
        }
        assert!(r.header("authorization").is_none());
        match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/gl/api/v4/user") => json(200, serde_json::json!({"username": "erin"})),
            ("GET", "/gl/api/v4/projects/team%2Fsub%2Fapp/merge_requests") => {
                assert!(r.has("state=opened"));
                let mut list = vec![gl_mr(1, &base, 10), gl_mr(2, &base, 11)];
                for m in &mut list {
                    m.as_object_mut().unwrap().remove("head_pipeline");
                }
                json(200, serde_json::Value::Array(list))
            }
            ("GET", "/gl/api/v4/projects/team%2Fsub%2Fapp/merge_requests/1") => {
                json(200, gl_mr(1, &base, 10))
            }
            ("GET", "/gl/api/v4/projects/team%2Fsub%2Fapp/merge_requests/2") => {
                json(200, gl_mr(2, &base, 11))
            }
            ("GET", "/gl/api/v4/projects/team%2Fsub%2Fapp/merge_requests/1/approvals") => json(
                200,
                serde_json::json!({"approved_by": [{"user": {"username": "x"}}]}),
            ),
            ("GET", "/gl/api/v4/projects/11") => json(
                200,
                serde_json::json!({
                    "id": 11, "path_with_namespace": "erin/app",
                    "ssh_url_to_repo": "git@127.0.0.1:erin/app.git",
                    "http_url_to_repo": format!("{base}/gl/erin/app.git")
                }),
            ),
            ("GET", "/gl/api/v4/projects/team%2Fsub%2Fapp") => json(
                200,
                serde_json::json!({
                    "id": 10, "path_with_namespace": "team/sub/app"
                }),
            ),
            ("POST", "/gl/api/v4/projects/erin%2Fapp/merge_requests") => {
                let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
                assert_eq!(v["title"], "Draft: New thing");
                assert_eq!(v["source_branch"], "topic");
                assert_eq!(v["target_project_id"], 10);
                let mut m = gl_mr(12, &base, 11);
                m["title"] = v["title"].clone();
                m["draft"] = true.into();
                json(201, m)
            }
            ("GET", "/gl/api/v4/projects/team%2Fsub%2Fapp/issues") => json(
                200,
                serde_json::json!([
                    {"iid": 3, "title": "Crash", "author": {"username": "x"}, "state": "opened",
                     "labels": ["p1"], "user_notes_count": 1, "updated_at": "2026-11-01T00:00:00Z",
                     "web_url": format!("{base}/i/3")}
                ]),
            ),
            _ => json(404, serde_json::json!({"message": "404 Not Found"})),
        }
    })
}

#[tokio::test]
async fn gitlab_end_to_end() {
    let mock = Mock::start(gitlab_router);
    let (core, _) = core();
    // A relative URL root (`/gl`), as self-managed GitLab allows.
    let acct = connect(&core, ForgeKind::Gitlab, &format!("{}/gl", mock.base)).await;
    assert_eq!(acct.login, "erin");
    let origin = format!("{}/gl/team/sub/app.git", mock.base);

    let list = core.list_prs(&origin, ListState::Open).await.unwrap();
    assert_eq!(list.items.len(), 2);
    assert_eq!(list.items[0].checks, Some(CheckState::Success));
    assert_eq!(list.items[1].checks, Some(CheckState::Pending));
    assert_eq!(list.items[0].head, "topic-1");

    let d = core.pr_detail(&origin, 1).await.unwrap();
    assert_eq!(d.review, ReviewState::Approved);
    assert_eq!(d.comment_count, 7);
    assert_eq!(d.changed_files, Some(4));
    assert_eq!(d.mergeable, Some(true));
    assert_eq!(d.check_list[0].state, CheckState::Success);

    // ssh remotes have no URL root.
    let ssh = "git@127.0.0.1:team/sub/app.git";
    let created = core
        .create_pr(NewPr {
            remote_url: ssh.into(),
            head_remote_url: Some("git@127.0.0.1:erin/app.git".into()),
            head: "topic".into(),
            base: "main".into(),
            title: "New thing".into(),
            body: String::new(),
            draft: true,
        })
        .await
        .unwrap();
    assert!(created.draft);

    let issues = core.list_issues(ssh, ListState::Open).await.unwrap();
    assert_eq!(issues.items[0].state, "open");
    assert_eq!(issues.items[0].number, 3);

    let plan = core.checkout_pr(ssh, 2, &remotes(ssh)).await.unwrap();
    assert_eq!(plan.refspec, "merge-requests/2/head");
    assert_eq!(
        plan.fetch_refspecs,
        vec!["+refs/merge-requests/2/head:refs/remotes/origin/pr/2".to_string()]
    );
    assert_eq!(plan.remote_branch, "origin/pr/2");
    assert_eq!(plan.add_remote, None);
    let fb = plan.fallback.unwrap();
    assert_eq!(fb.add_remote.unwrap().url, "git@127.0.0.1:erin/app.git");
    assert_eq!(fb.remote_branch, "erin/topic-2");
    let plan = core.checkout_pr(ssh, 1, &remotes(ssh)).await.unwrap();
    assert_eq!(plan.remote_branch, "origin/pr/1");
    assert_eq!(plan.fallback.unwrap().remote_branch, "origin/topic-1");
}

// ───────────── Gitea / Forgejo ─────────────

fn gt_pull(n: u64, base: &str) -> serde_json::Value {
    serde_json::json!({
        "number": n, "title": if n == 2 { "WIP: half done" } else { "Ready" },
        "user": {"login": "frank"}, "state": "open", "merged": false,
        "head": {"ref": format!("b{n}"), "sha": format!("{:040x}", n),
                 "repo": {"full_name": "me/dots", "ssh_url": "ssh://git@127.0.0.1:2222/me/dots.git",
                          "clone_url": format!("{base}/me/dots.git")}},
        "base": {"ref": "main", "sha": null, "repo": null},
        "updated_at": "2026-11-04T00:00:00Z", "created_at": "2026-11-04T00:00:00Z",
        "html_url": format!("{base}/me/dots/pulls/{n}"), "body": "text", "comments": 1,
        "mergeable": false
    })
}

fn gitea_router(base: String) -> Box<Handler> {
    Box::new(move |r: &Req| {
        if r.header("authorization") != Some(&format!("token {TOKEN}")[..]) {
            return json(401, serde_json::json!({"message": "token is required"}));
        }
        match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/api/v1/user") => json(
                200,
                serde_json::json!({"login": "frank", "username": "frank"}),
            ),
            ("GET", "/api/v1/repos/me/dots/pulls") => {
                assert!(r.has("limit=50"));
                json(
                    200,
                    serde_json::json!([gt_pull(1, &base), gt_pull(2, &base)]),
                )
            }
            ("GET", "/api/v1/repos/me/dots/pulls/1") => json(200, gt_pull(1, &base)),
            ("GET", "/api/v1/repos/me/dots/pulls/1/reviews") => json(
                200,
                serde_json::json!([
                    {"user": {"login": "g"}, "state": "APPROVED"},
                    {"user": {"login": "h"}, "state": "REQUEST_CHANGES"},
                    {"user": {"login": "i"}, "state": "REQUEST_CHANGES", "stale": true}
                ]),
            ),
            ("GET", p) if p.starts_with("/api/v1/repos/me/dots/commits/") => json(
                200,
                serde_json::json!({
                    "state": "success", "statuses": [{"context": "ci", "status": "success", "target_url": null}]
                }),
            ),
            ("POST", "/api/v1/repos/me/dots/pulls") => {
                let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
                assert_eq!(v["title"], "WIP: Try");
                assert_eq!(v["head"], "b9");
                let mut p = gt_pull(9, &base);
                p["title"] = v["title"].clone();
                json(201, p)
            }
            ("GET", "/api/v1/repos/me/dots/issues") => {
                assert!(r.has("type=issues"));
                json(
                    200,
                    serde_json::json!([
                        {"number": 4, "title": "Typo", "user": {"login": "x"}, "state": "open",
                         "labels": [{"name": "docs"}], "comments": 0, "updated_at": "2026-11-01T00:00:00Z",
                         "html_url": format!("{base}/me/dots/issues/4")}
                    ]),
                )
            }
            _ => json(404, serde_json::json!({"message": "not found"})),
        }
    })
}

#[tokio::test]
async fn gitea_end_to_end() {
    let mock = Mock::start(gitea_router);
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Gitea, &mock.base).await;
    assert_eq!(acct.login, "frank");
    let origin = "ssh://git@127.0.0.1:2222/me/dots.git";

    let list = core.list_prs(origin, ListState::Open).await.unwrap();
    assert_eq!(list.items.len(), 2);
    assert!(list.items[1].draft, "WIP: title means draft");
    assert_eq!(list.items[0].checks, Some(CheckState::Success));

    let d = core.pr_detail(origin, 1).await.unwrap();
    assert_eq!(d.review, ReviewState::ChangesRequested);
    assert_eq!(d.mergeable, Some(false));

    let created = core
        .create_pr(NewPr {
            remote_url: origin.into(),
            head_remote_url: Some(origin.into()),
            head: "b9".into(),
            base: "main".into(),
            title: "Try".into(),
            body: "x".into(),
            draft: true,
        })
        .await
        .unwrap();
    assert_eq!(created.number, 9);

    let issues = core.list_issues(origin, ListState::Open).await.unwrap();
    assert_eq!(issues.items[0].labels, vec!["docs".to_string()]);

    let plan = core.checkout_pr(origin, 1, &remotes(origin)).await.unwrap();
    assert_eq!(plan.remote_branch, "origin/pr/1");
    assert_eq!(
        plan.fetch_refspecs,
        vec!["+refs/pull/1/head:refs/remotes/origin/pr/1".to_string()]
    );
    assert_eq!(plan.fallback.unwrap().remote_branch, "origin/b1");
}

// ───────────── errors, limits, privacy ─────────────

#[tokio::test]
async fn no_account_means_no_request() {
    let mock = Mock::start(github_router);
    let (core, _) = core();
    let e = core
        .list_prs("git@127.0.0.1:octo/hello.git", ListState::Open)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::NoAccount);
    assert!(core.detect(&remotes("git@github.com:octo/hello.git"))[0]
        .account_id
        .is_none());
    assert!(mock.requests().is_empty());
}

#[tokio::test]
async fn bad_token_is_refused_and_not_stored() {
    let mock = Mock::start(github_router);
    let (core, secrets) = core();
    let e = core
        .add_account(NewAccount {
            kind: ForgeKind::Github,
            base_url: mock.base.clone(),
            token: "wrong-token".into(),
            hosts: vec![],
        })
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::Auth);
    assert_eq!(e.detail.as_deref(), Some("HTTP 401: Bad credentials"));
    assert!(core.accounts().is_empty());
    assert!(lock(&secrets.0).is_empty());
}

#[tokio::test]
async fn rate_limits_wait_briefly_or_report() {
    let hits = Arc::new(Mutex::new(0u32));
    let h2 = hits.clone();
    let mock = Mock::start(move |_| {
        Box::new(move |r: &Req| {
            if r.path == "/api/v1/user" {
                return json(200, serde_json::json!({"login": "x"}));
            }
            let mut n = lock(&h2);
            *n += 1;
            match r.path.as_str() {
                // First call limited with a 1 s reset, then fine.
                "/api/v1/repos/a/b/pulls" if *n == 1 => Resp {
                    status: 403,
                    body: "{\"message\":\"rate limited\"}".into(),
                    headers: vec![
                        ("X-RateLimit-Remaining".into(), "0".into()),
                        ("Retry-After".into(), "1".into()),
                    ],
                },
                "/api/v1/repos/a/b/pulls" => json(200, serde_json::json!([])),
                _ => Resp {
                    status: 429,
                    body: "{}".into(),
                    headers: vec![("Retry-After".into(), "120".into())],
                },
            }
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitea, &mock.base).await;
    let ok = core
        .list_prs("git@127.0.0.1:a/b.git", ListState::Open)
        .await
        .unwrap();
    assert!(ok.items.is_empty());
    assert_eq!(mock.count("/api/v1/repos/a/b/pulls"), 2, "retried once");
    let e = core
        .list_issues("git@127.0.0.1:a/b.git", ListState::Open)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::RateLimited);
    assert_eq!(e.retry_after, Some(120));
}

#[tokio::test]
async fn pagination_stays_on_origin_and_is_capped() {
    let mock = Mock::start(|base| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "x"})),
            "/api/v1/repos/a/b/issues" => Resp {
                status: 200,
                body: "[]".into(),
                headers: vec![(
                    "Link".into(),
                    format!("<{base}/api/v1/repos/a/b/issues?page=n>; rel=\"next\""),
                )],
            },
            "/api/v1/repos/a/c/issues" => Resp {
                status: 200,
                body: "[]".into(),
                // Another origin: must not receive the token.
                headers: vec![(
                    "Link".into(),
                    "<http://127.0.0.2:9/steal>; rel=\"next\"".into(),
                )],
            },
            _ => json(404, serde_json::json!({})),
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitea, &mock.base).await;
    let l = core
        .list_issues("git@127.0.0.1:a/b.git", ListState::Open)
        .await
        .unwrap();
    assert!(l.truncated);
    assert_eq!(mock.count("/api/v1/repos/a/b/issues"), http::MAX_PAGES);
    let l = core
        .list_issues("git@127.0.0.1:a/c.git", ListState::Open)
        .await
        .unwrap();
    assert!(!l.truncated);
}

#[tokio::test]
async fn redirects_to_other_hosts_are_not_followed() {
    let mock = Mock::start(|_| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "x"})),
            _ => Resp {
                status: 302,
                body: String::new(),
                headers: vec![("Location".into(), "http://127.0.0.2:9/elsewhere".into())],
            },
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitea, &mock.base).await;
    let e = core
        .list_prs("git@127.0.0.1:a/b.git", ListState::Open)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::Invalid);
}

#[tokio::test]
async fn server_errors_never_echo_the_token() {
    let mock = Mock::start(|_| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "x"})),
            _ => json(
                500,
                serde_json::json!({"message": format!("bad header token {TOKEN}")}),
            ),
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitea, &mock.base).await;
    let e = core
        .pr_detail("git@127.0.0.1:a/b.git", 1)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::Server);
    let shown = serde_json::to_string(&e).unwrap();
    assert!(!shown.contains(TOKEN), "{shown}");
    assert!(shown.contains("***"));
}

#[tokio::test]
async fn accounts_file_holds_no_token() {
    let mock = Mock::start(gitea_router);
    let dir = std::env::temp_dir().join(format!("ratatosk-forge-test-{}", uuid::Uuid::new_v4()));
    let path = dir.join(store::ACCOUNTS_FILE);
    let secrets = Arc::new(MemoryStore::default());
    let core = ForgeCore::new(Some(path.clone()), secrets.clone());
    let a = connect(&core, ForgeKind::Gitea, &mock.base).await;
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains(TOKEN));
    assert!(text.contains("frank"));

    // Connecting the same server again keeps the id and replaces the token.
    let again = connect(&core, ForgeKind::Gitea, &format!("{}/", mock.base)).await;
    assert_eq!(again.id, a.id);
    assert_eq!(core.accounts().len(), 1);

    let mapped = core
        .set_hosts(&a.id, &["Forge-Alias".into(), " ".into()])
        .unwrap();
    assert_eq!(mapped.hosts, vec!["forge-alias".to_string()]);
    assert!(core.set_hosts(&a.id, &["bad host".into()]).is_err());
    let det = core.detect(&remotes("forge-alias:me/dots.git"));
    assert_eq!(det[0].account_id.as_deref(), Some(a.id.as_str()));

    // Renewing the token without naming hosts keeps them; naming some replaces them.
    let renewed = connect(&core, ForgeKind::Gitea, &mock.base).await;
    assert_eq!(renewed.hosts, vec!["forge-alias".to_string()]);
    let named = core
        .add_account(NewAccount {
            kind: ForgeKind::Gitea,
            base_url: mock.base.clone(),
            token: TOKEN.into(),
            hosts: vec!["other".into()],
        })
        .await
        .unwrap();
    assert_eq!(named.hosts, vec!["other".to_string()]);
    core.set_hosts(&a.id, &["forge-alias".into()]).unwrap();

    // A fresh core reads the same list back.
    let reread = ForgeCore::new(Some(path.clone()), secrets.clone());
    assert_eq!(reread.accounts()[0].hosts, vec!["forge-alias".to_string()]);

    core.remove_account(&a.id).unwrap();
    assert!(secrets.get(&a.id).unwrap().is_none());
    assert!(core.accounts().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn base_urls_are_normalized() {
    let n = |k, s: &str| normalize_base_url(k, s).ok();
    assert_eq!(n(ForgeKind::Github, ""), Some("https://github.com".into()));
    assert_eq!(
        n(ForgeKind::Github, "https://api.github.com/"),
        Some("https://github.com".into())
    );
    assert_eq!(
        n(ForgeKind::Gitlab, "git.example.com/gitlab/"),
        Some("https://git.example.com/gitlab".into())
    );
    assert_eq!(
        n(ForgeKind::Gitlab, "https://Git.Example.com/api/v4"),
        Some("https://git.example.com".into())
    );
    assert_eq!(
        n(ForgeKind::Gitea, "https://forge.example.org:8443"),
        Some("https://forge.example.org:8443".into())
    );
    assert_eq!(
        n(ForgeKind::Gitea, "http://localhost:3000"),
        Some("http://localhost:3000".into())
    );
    // Private-LAN servers may use plain http (the dialog warns).
    for lan in [
        "http://10.1.2.3:3000",
        "http://172.16.0.9",
        "http://172.31.255.1",
        "http://192.168.1.40:3022",
        "http://forge.local",
        "http://127.0.0.2:8080",
        "http://[::1]:3000",
    ] {
        assert_eq!(n(ForgeKind::Gitea, lan).as_deref(), Some(lan), "{lan}");
    }
    // Plain http elsewhere would send the token in clear text.
    assert_eq!(n(ForgeKind::Gitea, "http://forge.example.org"), None);
    assert_eq!(n(ForgeKind::Gitea, "http://172.32.0.1"), None);
    assert_eq!(n(ForgeKind::Gitea, "http://8.8.8.8"), None);
    assert_eq!(n(ForgeKind::Gitea, "http://local.example.com"), None);
    assert_eq!(n(ForgeKind::Gitea, "http://192.169.0.1"), None);
    assert_eq!(
        n(ForgeKind::Gitea, "https://user:pw@forge.example.org"),
        None
    );
    assert_eq!(n(ForgeKind::Gitea, ""), None);
    assert_eq!(n(ForgeKind::Gitea, "ftp://x"), None);
}

#[test]
fn review_and_check_reduction() {
    let r = |v: &[(&str, &str)]| {
        reduce_reviews(
            &v.iter()
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .collect::<Vec<_>>(),
        )
    };
    assert_eq!(r(&[]), ReviewState::None);
    assert_eq!(
        r(&[("a", "APPROVED"), ("b", "CHANGES_REQUESTED")]),
        ReviewState::ChangesRequested
    );
    assert_eq!(
        r(&[("a", "CHANGES_REQUESTED"), ("a", "APPROVED")]),
        ReviewState::Approved
    );
    assert_eq!(
        r(&[("a", "APPROVED"), ("a", "DISMISSED")]),
        ReviewState::None
    );
    assert_eq!(combine_checks([]), CheckState::None);
    assert_eq!(
        combine_checks([CheckState::Success, CheckState::Pending]),
        CheckState::Pending
    );
    assert_eq!(
        combine_checks([CheckState::Pending, CheckState::Failure]),
        CheckState::Failure
    );
    assert_eq!(
        combine_checks([CheckState::None, CheckState::Success]),
        CheckState::Success
    );
}

#[test]
fn branch_and_remote_names() {
    assert!(valid_branch("feature/x-1"));
    assert!(!valid_branch("-rf"));
    assert!(!valid_branch("a..b"));
    assert!(!valid_branch("a b"));
    let taken = remotes("x");
    assert_eq!(fork_remote_name("origin", &taken), "origin-2");
    assert_eq!(fork_remote_name("we!rd", &taken), "we-rd");
}

#[test]
fn errors_serialize_for_the_ui() {
    let e = ForgeError::rate_limited(30);
    let v = serde_json::to_value(&e).unwrap();
    assert_eq!(v["code"], "rateLimited");
    assert_eq!(v["retryAfter"], 30);
    assert!(v.get("detail").is_none());
    let v = serde_json::to_value(ForgeError::from_status(422, Some("x".into()))).unwrap();
    assert_eq!(v["code"], "invalid");
    assert_eq!(v["detail"], "HTTP 422: x");
}

// ───────────── Launchpad ─────────────

#[tokio::test]
async fn launchpad_without_accounts_makes_no_request() {
    let mock = Mock::start(github_router);
    let (core, _) = core();
    assert!(core.launchpad().await.accounts.is_empty());
    assert!(mock.requests().is_empty());
}

fn gh_hit(n: u64, base: &str, repo: &str, pr: bool, updated: &str) -> serde_json::Value {
    let mut v = serde_json::json!({
        "number": n, "title": format!("Item {n}"), "user": {"login": "bob"}, "state": "open",
        "draft": n == 2, "updated_at": updated, "html_url": format!("{base}/{repo}/pull/{n}"),
        "repository_url": format!("{base}/api/v3/repos/{repo}"), "labels": [{"name": "ui"}]
    });
    if pr {
        v["pull_request"] = serde_json::json!({"url": "x"});
    }
    v
}

#[tokio::test]
async fn launchpad_github_lists_and_own_pr_state() {
    let mock = Mock::start(|base| {
        let inner = github_router(base.clone());
        Box::new(move |r: &Req| {
            if r.path != "/api/v3/search/issues" {
                return inner(r);
            }
            assert!(r.has("per_page=50") && r.has("sort=updated"));
            let q = r
                .query
                .replace('+', " ")
                .replace("%3A", ":")
                .replace("%40", "@");
            let items = if q.contains("review-requested:@me") {
                vec![
                    gh_hit(7, &base, "octo/other", true, "2026-11-02T00:00:00Z"),
                    gh_hit(8, &base, "octo/hello", true, "2026-11-05T00:00:00Z"),
                ]
            } else if q.contains("author:@me") {
                vec![gh_hit(1, &base, "octo/hello", true, "2026-11-01T00:00:00Z")]
            } else {
                assert!(q.contains("assignee:@me") && q.contains("is:issue"));
                // A bad repository URL is dropped, a PR in the issue list is filtered out.
                let mut bad = gh_hit(9, &base, "octo/hello", false, "2026-11-01T00:00:00Z");
                bad["repository_url"] = "javascript:alert(1)".into();
                vec![
                    gh_hit(5, &base, "octo/hello", false, "2026-11-01T00:00:00Z"),
                    bad,
                    gh_hit(6, &base, "octo/hello", true, "2026-11-01T00:00:00Z"),
                ]
            };
            json(
                200,
                serde_json::json!({"total_count": items.len(), "incomplete_results": false, "items": items}),
            )
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Github, &mock.base).await;
    let lp = core.launchpad().await;
    let a = &lp.accounts[0];
    assert!(a.error.is_none(), "{:?}", a.error);
    assert_eq!(a.login, "alice");
    // Newest first.
    let numbers: Vec<u64> = a.review_requested.iter().map(|i| i.number).collect();
    assert_eq!(numbers, [8, 7]);
    assert_eq!(a.review_requested[1].repo, "octo/other");
    assert_eq!(
        a.review_requested[1].remote_url,
        format!("{}/octo/other.git", mock.base)
    );
    let issues: Vec<u64> = a.issues.iter().map(|i| i.number).collect();
    assert_eq!(issues, [5]);
    assert_eq!(a.issues[0].labels, ["ui"]);
    let mine = &a.mine[0];
    assert_eq!(mine.number, 1);
    // CI and review from the PR's own detail.
    assert_eq!(mine.checks, Some(CheckState::Pending));
    assert_eq!(mine.review, Some(ReviewState::Approved));
    assert!(!a.truncated);
    // The detail view can open a Launchpad item through its remote URL.
    let d = core.pr_detail(&mine.remote_url, 1).await.unwrap();
    assert_eq!(d.summary.number, 1);
}

#[tokio::test]
async fn launchpad_gitlab_uses_reviewer_and_scopes() {
    let mock = Mock::start(|base| {
        let inner = gitlab_router(base.clone());
        Box::new(move |r: &Req| match r.path.as_str() {
            "/gl/api/v4/merge_requests" => {
                assert!(r.has("state=opened"));
                let mut m = gl_mr(1, &base, 10);
                if r.has("scope=created_by_me") {
                    m["references"] = serde_json::json!({"full": "team/sub/app!1"});
                } else {
                    assert!(r.has("scope=all") && r.has("reviewer_username=erin"));
                    m["iid"] = 2.into();
                    m["references"] = serde_json::json!({"full": "team/sub/app!2"});
                }
                json(200, serde_json::json!([m]))
            }
            "/gl/api/v4/issues" => {
                assert!(r.has("scope=assigned_to_me"));
                json(
                    200,
                    serde_json::json!([
                        {"iid": 3, "title": "Crash", "author": {"username": "x"}, "updated_at": "2026-11-01T00:00:00Z",
                         "web_url": format!("{base}/i/3"), "references": {"full": "team/sub/app#3"}, "labels": ["p1"]}
                    ]),
                )
            }
            _ => inner(r),
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitlab, &format!("{}/gl", mock.base)).await;
    let a = core.launchpad().await.accounts.remove(0);
    assert!(a.error.is_none(), "{:?}", a.error);
    assert_eq!(a.review_requested[0].number, 2);
    assert_eq!(a.review_requested[0].repo, "team/sub/app");
    assert_eq!(a.mine[0].checks, Some(CheckState::Success));
    assert_eq!(a.mine[0].review, Some(ReviewState::Approved));
    assert_eq!(a.issues[0].number, 3);
    assert_eq!(a.issues[0].labels, vec!["p1".to_string()]);
    assert!(!a.issues[0].is_pr);
}

#[tokio::test]
async fn launchpad_gitea_reports_rate_limits_per_account_and_keeps_lists() {
    let mock = Mock::start(|base| {
        let inner = gitea_router(base.clone());
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/repos/issues/search" => {
                assert!(r.has("state=open") && r.has("limit=50"));
                let hit = |n: u64, pr: bool| {
                    let mut v = serde_json::json!({
                        "number": n, "title": if n == 2 { "WIP: later" } else { "Ready" },
                        "user": {"login": "frank"}, "updated_at": "2026-11-04T00:00:00Z",
                        "html_url": format!("{base}/me/dots/pulls/{n}"),
                        "repository": {"full_name": "me/dots"}, "labels": []
                    });
                    if pr {
                        v["pull_request"] = serde_json::json!({"merged": false});
                    }
                    v
                };
                if r.has("review_requested=true") {
                    json(200, serde_json::json!([hit(2, true)]))
                } else if r.has("created=true") {
                    json(200, serde_json::json!([hit(1, true)]))
                } else {
                    assert!(r.has("assigned=true") && r.has("type=issues"));
                    json(200, serde_json::json!([hit(4, false)]))
                }
            }
            // The detail read is rate limited for a long time.
            "/api/v1/repos/me/dots/pulls/1" => Resp {
                status: 429,
                body: "{}".into(),
                headers: vec![("Retry-After".into(), "120".into())],
            },
            _ => inner(r),
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitea, &mock.base).await;
    let a = core.launchpad().await.accounts.remove(0);
    assert_eq!(a.review_requested[0].number, 2);
    assert!(a.review_requested[0].draft, "WIP: title");
    assert_eq!(a.mine[0].number, 1);
    assert_eq!(a.mine[0].checks, None);
    assert_eq!(a.issues[0].number, 4);
    let e = a.error.unwrap();
    assert_eq!((e.code, e.retry_after), (ErrCode::RateLimited, Some(120)));
}

#[tokio::test]
async fn launchpad_keeps_going_when_one_account_fails() {
    let good = Mock::start(gitea_router);
    let (core, secrets) = core();
    connect(&core, ForgeKind::Gitea, &good.base).await;
    let gid = core.accounts()[0].id.clone();
    // A second account whose token went missing from the store.
    let bad = Mock::start(github_router);
    connect(&core, ForgeKind::Github, &bad.base).await;
    let bid = core.accounts()[1].id.clone();
    lock(&secrets.0).remove(&bid);
    let lp = core.launchpad().await;
    assert_eq!(lp.accounts.len(), 2);
    let b = lp.accounts.iter().find(|a| a.account_id == bid).unwrap();
    assert_eq!(b.error.as_ref().unwrap().code, ErrCode::Auth);
    let g = lp.accounts.iter().find(|a| a.account_id == gid).unwrap();
    // The Gitea mock has no search route: a 404 shows up on that account only.
    assert_eq!(g.error.as_ref().unwrap().code, ErrCode::NotFound);
}

// ───────────── repository lists (Clone dialog) ─────────────

fn next_link(base: &str, path: &str, page: u32) -> Vec<(String, String)> {
    vec![(
        "Link".into(),
        format!("<{base}{path}?page={page}>; rel=\"next\""),
    )]
}

fn gh_repo(name: &str, updated: &str) -> serde_json::Value {
    serde_json::json!({
        "full_name": name, "description": "  A tool  ", "private": true, "fork": false,
        "archived": false, "ssh_url": format!("git@example.test:{name}.git"),
        "clone_url": format!("https://example.test/{name}.git"),
        "updated_at": updated, "html_url": format!("https://example.test/{name}")
    })
}

#[tokio::test]
async fn github_repos_follow_pages_sort_and_cache() {
    let mock = Mock::start(|base| {
        Box::new(move |r: &Req| {
            if r.header("authorization") != Some(&format!("Bearer {TOKEN}")[..]) {
                return json(401, serde_json::json!({"message": "Bad credentials"}));
            }
            match r.path.as_str() {
                "/api/v3/user" => json(200, serde_json::json!({"login": "alice"})),
                "/api/v3/user/repos" if r.has("page=2") => json(
                    200,
                    serde_json::json!([
                        gh_repo("dev/new", "2026-11-03T00:00:00Z"),
                        {"full_name": "bad name/x", "ssh_url": "git@e:x.git", "clone_url": "https://e/x.git"},
                        {"full_name": "dev/no-https", "ssh_url": "git@e:x.git", "clone_url": "ssh://e/x.git"}
                    ]),
                ),
                "/api/v3/user/repos" => {
                    assert!(r.has("per_page=100") && r.has("sort=updated"));
                    assert!(r.has("affiliation=owner%2Ccollaborator%2Corganization_member"));
                    Resp {
                        status: 200,
                        body: serde_json::json!([
                            gh_repo("dev/old", "2026-10-01T00:00:00Z"),
                            {"full_name": "dev/fork", "fork": true, "archived": true,
                             "ssh_url": "git@e:dev/fork.git", "clone_url": "https://e/dev/fork.git",
                             "updated_at": "2026-11-02T00:00:00Z"}
                        ])
                        .to_string(),
                        headers: next_link(&base, "/api/v3/user/repos", 2),
                    }
                }
                _ => json(404, serde_json::json!({})),
            }
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Github, &mock.base).await;
    let list = core.list_repos(&acct.id, false).await.unwrap();
    let names: Vec<_> = list.iter().map(|r| r.full_name.as_str()).collect();
    assert_eq!(names, ["dev/new", "dev/fork", "dev/old"]);
    assert_eq!(list[2].description.as_deref(), Some("A tool"));
    assert!(list[2].private && !list[2].fork);
    assert!(list[1].fork && list[1].archived);
    assert_eq!(list[0].ssh_url, "git@example.test:dev/new.git");
    assert_eq!(list[0].https_url, "https://example.test/dev/new.git");
    assert_eq!(mock.count("/api/v3/user/repos"), 2);
    // Within the cache window nothing is asked again; refresh asks again.
    core.list_repos(&acct.id, false).await.unwrap();
    assert_eq!(mock.count("/api/v3/user/repos"), 2);
    core.list_repos(&acct.id, true).await.unwrap();
    assert_eq!(mock.count("/api/v3/user/repos"), 4);
}

#[tokio::test]
async fn github_repo_pages_are_capped_at_ten() {
    let mock = Mock::start(|base| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v3/user" => json(200, serde_json::json!({"login": "x"})),
            "/api/v3/user/repos" => Resp {
                status: 200,
                body: "[]".into(),
                headers: next_link(&base, "/api/v3/user/repos", 9),
            },
            _ => json(404, serde_json::json!({})),
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Github, &mock.base).await;
    assert!(core.list_repos(&acct.id, false).await.unwrap().is_empty());
    assert_eq!(mock.count("/api/v3/user/repos"), repos::GITHUB_PAGES);
}

#[tokio::test]
async fn gitlab_repos_use_full_paths_and_the_url_root() {
    let mock = Mock::start(|_| {
        Box::new(move |r: &Req| {
            if r.header("private-token") != Some(TOKEN) {
                return json(401, serde_json::json!({"message": "401 Unauthorized"}));
            }
            match r.path.as_str() {
                "/gl/api/v4/user" => json(200, serde_json::json!({"username": "erin"})),
                "/gl/api/v4/projects" => {
                    assert!(r.has("membership=true") && r.has("per_page=100"));
                    assert!(r.has("order_by=last_activity_at"));
                    json(
                        200,
                        serde_json::json!([
                            {"path_with_namespace": "team/sub/app", "description": null,
                             "visibility": "private", "archived": false,
                             "ssh_url_to_repo": "git@example.test:team/sub/app.git",
                             "http_url_to_repo": "https://example.test/gl/team/sub/app.git",
                             "last_activity_at": "2026-11-02T10:00:00.500Z",
                             "web_url": "https://example.test/gl/team/sub/app"},
                            {"path_with_namespace": "erin/lib", "visibility": "internal",
                             "archived": true, "forked_from_project": {"id": 3},
                             "ssh_url_to_repo": "git@example.test:erin/lib.git",
                             "http_url_to_repo": "https://example.test/gl/erin/lib.git",
                             "last_activity_at": "2026-11-04T10:00:00Z"}
                        ]),
                    )
                }
                _ => json(404, serde_json::json!({})),
            }
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Gitlab, &format!("{}/gl", mock.base)).await;
    let list = core.list_repos(&acct.id, false).await.unwrap();
    assert_eq!(list[0].full_name, "erin/lib");
    assert!(list[0].fork && list[0].archived && !list[0].private);
    assert_eq!(list[1].full_name, "team/sub/app");
    assert!(list[1].private && list[1].description.is_none());
    assert_eq!(mock.count("/gl/api/v4/projects"), 1);
}

#[tokio::test]
async fn gitea_repos_sort_across_time_zones_and_cap_at_twenty() {
    let mock = Mock::start(|base| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "frank"})),
            "/api/v1/user/repos" => {
                let n = r
                    .query
                    .split('&')
                    .find_map(|p| p.strip_prefix("page="))
                    .and_then(|p| p.parse::<u32>().ok())
                    .unwrap_or(1);
                let body = if n == 1 {
                    assert!(r.has("limit=50"));
                    serde_json::json!([
                        // 10:00 UTC written in +09:00: older than the 12:00 UTC one below
                        {"full_name": "me/east", "ssh_url": "git@e:me/east.git",
                         "clone_url": "https://e/me/east.git", "updated_at": "2026-11-01T19:00:00+09:00"},
                        {"full_name": "me/utc", "ssh_url": "git@e:me/utc.git",
                         "clone_url": "https://e/me/utc.git", "updated_at": "2026-11-01T12:00:00Z"}
                    ])
                } else {
                    serde_json::json!([])
                };
                Resp {
                    status: 200,
                    body: body.to_string(),
                    headers: next_link(&base, "/api/v1/user/repos", n + 1),
                }
            }
            _ => json(404, serde_json::json!({})),
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Gitea, &mock.base).await;
    let list = core.list_repos(&acct.id, false).await.unwrap();
    assert_eq!(list[0].full_name, "me/utc");
    assert_eq!(list[1].full_name, "me/east");
    assert_eq!(mock.count("/api/v1/user/repos"), repos::GITEA_PAGES);
}

#[tokio::test]
async fn repo_list_maps_401_scrubs_the_token_and_does_not_cache_failures() {
    let mock = Mock::start(|_| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "frank"})),
            "/api/v1/user/repos" => json(
                401,
                serde_json::json!({"message": format!("bad token {TOKEN}")}),
            ),
            _ => json(404, serde_json::json!({})),
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Gitea, &mock.base).await;
    let e = core.list_repos(&acct.id, false).await.unwrap_err();
    assert_eq!(e.code, ErrCode::Auth);
    assert!(!serde_json::to_string(&e).unwrap().contains(TOKEN));
    core.list_repos(&acct.id, false).await.unwrap_err();
    assert_eq!(mock.count("/api/v1/user/repos"), 2);
    let e = core.list_repos("nope", false).await.unwrap_err();
    assert_eq!(e.code, ErrCode::NoAccount);
}

#[tokio::test]
async fn repo_list_pages_never_leave_the_origin() {
    let mock = Mock::start(|_| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "frank"})),
            "/api/v1/user/repos" => Resp {
                status: 200,
                body: "[]".into(),
                headers: vec![(
                    "Link".into(),
                    "<http://127.0.0.2:9/steal>; rel=\"next\"".into(),
                )],
            },
            _ => json(404, serde_json::json!({})),
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Gitea, &mock.base).await;
    core.list_repos(&acct.id, false).await.unwrap();
    assert_eq!(mock.count("/api/v1/user/repos"), 1);
}

#[tokio::test]
async fn a_view_gets_its_credentials_through_the_environment_only() {
    let mock = Mock::start(|_| {
        Box::new(move |r: &Req| match r.path.as_str() {
            "/api/v1/user" => json(200, serde_json::json!({"login": "frank"})),
            _ => json(404, serde_json::json!({})),
        })
    });
    let (core, _) = core();
    let acct = connect(&core, ForgeKind::Gitea, &mock.base).await;
    let env = core.view_git_env(&acct.id).unwrap();
    let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
    let key = get("GIT_CONFIG_KEY_0").unwrap();
    assert_eq!(key, format!("http.{}/.extraheader", mock.base));
    let value = get("GIT_CONFIG_VALUE_0").unwrap();
    assert!(value.starts_with("Authorization: Basic "));
    // the token is only inside the base64, never plain
    assert!(!key.contains(TOKEN) && !value.contains(TOKEN));
    assert_eq!(get("GIT_TERMINAL_PROMPT").as_deref(), Some("0"));
    assert_eq!(
        core.view_git_env("nope").unwrap_err().code,
        ErrCode::NoAccount
    );
    // no account, no clone; a bad name is refused before anything runs; no folder, no copy
    assert_eq!(
        core.open_view("nope", "o/r").await.unwrap_err().code,
        ErrCode::NoAccount
    );
    assert_eq!(
        core.open_view(&acct.id, "../x").await.unwrap_err().code,
        ErrCode::Invalid
    );
    assert_eq!(
        core.open_view(&acct.id, "o/r").await.unwrap_err().code,
        ErrCode::Storage
    );
}

// ───────────── review ─────────────

use super::review::{
    FileStatus, LineComment, LineRef, NewComment, NewReview, ReviewEvent, Side, Verdict,
};

fn line(path: &str, old: Option<u64>, new: Option<u64>) -> LineRef {
    LineRef {
        path: path.into(),
        old_path: None,
        old_line: old,
        new_line: new,
    }
}

const HEAD: &str = "1111111111111111111111111111111111111111";

fn review_of(event: ReviewEvent, body: &str, comments: Vec<LineComment>) -> NewReview {
    NewReview {
        remote_url: "git@127.0.0.1:octo/hello.git".into(),
        number: 7,
        event,
        body: body.into(),
        head_sha: HEAD.into(),
        comments,
    }
}

fn comment(at: Option<LineRef>, thread: Option<&str>) -> NewComment {
    NewComment {
        remote_url: "git@127.0.0.1:octo/hello.git".into(),
        number: 7,
        body: "note".into(),
        head_sha: Some(HEAD.into()),
        at,
        thread_id: thread.map(str::to_string),
    }
}

fn body_of(mock: &Mock, path: &str) -> serde_json::Value {
    let r = mock
        .requests()
        .into_iter()
        .rfind(|r| r.method == "POST" && r.path == path)
        .unwrap_or_else(|| panic!("no POST {path}"));
    serde_json::from_str(&r.body).unwrap()
}

#[tokio::test]
async fn github_review() {
    let mock = Mock::start(|_| {
        Box::new(|r: &Req| match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/api/v3/user") => json(200, serde_json::json!({"login": "alice"})),
            ("GET", "/api/v3/repos/octo/hello/issues/7/comments") => json(
                200,
                serde_json::json!([{"id": 1, "user": {"login": "bob"}, "body": "<b>hi</b>",
                    "created_at": "2026-11-01T10:00:00Z"}]),
            ),
            ("GET", "/api/v3/repos/octo/hello/pulls/7/reviews") => json(
                200,
                serde_json::json!([
                    {"id": 2, "user": {"login": "carol"}, "body": "", "state": "COMMENTED", "submitted_at": "2026-11-01T11:00:00Z"},
                    {"id": 3, "user": {"login": "carol"}, "body": "ship it", "state": "APPROVED", "submitted_at": "2026-11-01T12:00:00Z"},
                    {"id": 4, "user": {"login": "me"}, "body": "draft", "state": "PENDING", "submitted_at": null}
                ]),
            ),
            ("GET", "/api/v3/repos/octo/hello/pulls/7/comments") => json(
                200,
                serde_json::json!([
                    {"id": 10, "user": {"login": "bob"}, "body": "why", "created_at": "2026-11-01T10:30:00Z",
                     "path": "a.rs", "line": 4, "original_line": 4, "side": "RIGHT"},
                    {"id": 11, "in_reply_to_id": 10, "user": {"login": "alice"}, "body": "because",
                     "created_at": "2026-11-01T10:40:00Z", "path": "a.rs", "line": 4, "side": "RIGHT"},
                    {"id": 12, "user": {"login": "bob"}, "body": "old", "created_at": "2026-11-01T10:50:00Z",
                     "path": "b.rs", "line": null, "original_line": 9, "side": "LEFT"}
                ]),
            ),
            ("GET", "/api/v3/repos/octo/hello/pulls/7/files") => json(
                200,
                serde_json::json!([
                    {"filename": "a.rs", "status": "modified", "additions": 1, "deletions": 1, "changes": 2,
                     "patch": "@@ -1 +1 @@\n-a\n+b"},
                    {"filename": "c.rs", "previous_filename": "old.rs", "status": "renamed", "changes": 0},
                    {"filename": "i.png", "status": "added", "changes": 0}
                ]),
            ),
            ("POST", "/api/v3/repos/octo/hello/pulls/7/reviews")
                if r.body.contains("\"APPROVE\"") =>
            {
                json(
                    422,
                    serde_json::json!({"message": "Unprocessable Entity",
                        "errors": ["Review Can not approve your own pull request"]}),
                )
            }
            ("POST", _) => json(201, serde_json::json!({"id": 1})),
            _ => json(404, serde_json::json!({"message": "Not Found"})),
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Github, &mock.base).await;
    let origin = "git@127.0.0.1:octo/hello.git";

    let conv = core.pr_comments(origin, 7).await.unwrap();
    let ids: Vec<&str> = conv.threads.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, ["i1", "10", "12", "r3"]);
    assert_eq!(conv.threads[0].comments[0].body, "<b>hi</b>");
    let t = &conv.threads[1];
    assert_eq!(
        (t.path.as_deref(), t.line, t.side),
        (Some("a.rs"), Some(4), Side::New)
    );
    assert_eq!(t.comments.len(), 2);
    assert!(t.can_reply && !t.outdated);
    assert!(conv.threads[2].outdated && conv.threads[2].side == Side::Old);
    assert_eq!(conv.threads[3].comments[0].verdict, Some(Verdict::Approved));

    let files = core.pr_files(origin, 7).await.unwrap().files;
    assert_eq!(files[0].patch.as_deref(), Some("@@ -1 +1 @@\n-a\n+b"));
    assert!(!files[0].binary);
    assert_eq!(files[1].status, FileStatus::Renamed);
    assert_eq!(files[1].old_path.as_deref(), Some("old.rs"));
    assert!(!files[1].binary && files[2].binary);

    core.add_pr_comment(comment(None, None)).await.unwrap();
    assert_eq!(
        body_of(&mock, "/api/v3/repos/octo/hello/issues/7/comments")["body"],
        "note"
    );
    core.add_pr_comment(comment(Some(line("a.rs", Some(3), None)), None))
        .await
        .unwrap();
    let v = body_of(&mock, "/api/v3/repos/octo/hello/pulls/7/comments");
    assert_eq!(
        (v["line"].as_u64(), v["side"].as_str()),
        (Some(3), Some("LEFT"))
    );
    assert_eq!(v["commit_id"], HEAD);
    core.add_pr_comment(comment(None, Some("10")))
        .await
        .unwrap();
    assert_eq!(
        body_of(
            &mock,
            "/api/v3/repos/octo/hello/pulls/7/comments/10/replies"
        )["body"],
        "note"
    );

    let out = core
        .submit_review(review_of(
            ReviewEvent::RequestChanges,
            "please",
            vec![LineComment {
                at: line("a.rs", Some(2), Some(5)),
                body: "here".into(),
            }],
        ))
        .await
        .unwrap();
    assert_eq!((out.posted, out.body_posted), (1, true));
    let v = body_of(&mock, "/api/v3/repos/octo/hello/pulls/7/reviews");
    assert_eq!(v["event"], "REQUEST_CHANGES");
    assert_eq!(
        v["comments"][0],
        serde_json::json!({"path": "a.rs", "line": 5, "side": "RIGHT", "body": "here"})
    );

    // The forge's own words reach the UI.
    let e = core
        .submit_review(review_of(ReviewEvent::Approve, "", vec![]))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::Invalid);
    assert!(e.detail.unwrap().contains("approve your own pull request"));

    // Refused before any request.
    let posts = || {
        mock.requests()
            .iter()
            .filter(|r| r.method == "POST")
            .count()
    };
    let n = posts();
    for bad in [
        review_of(ReviewEvent::Comment, " ", vec![]),
        review_of(ReviewEvent::RequestChanges, "", vec![]),
        review_of(
            ReviewEvent::Comment,
            "x",
            vec![LineComment {
                at: line("a.rs", None, None),
                body: "y".into(),
            }],
        ),
    ] {
        assert_eq!(
            core.submit_review(bad).await.unwrap_err().code,
            ErrCode::Invalid
        );
    }
    assert!(core
        .add_pr_comment(comment(None, Some("1/../2")))
        .await
        .is_err());
    assert_eq!(posts(), n);
}

#[tokio::test]
async fn gitlab_review() {
    let mock = Mock::start(|_| {
        Box::new(|r: &Req| {
            let mr = "/api/v4/projects/octo%2Fhello/merge_requests/7";
            let p = r.path.strip_prefix(mr).unwrap_or(&r.path);
            match (r.method.as_str(), p) {
                ("GET", "/api/v4/user") => json(200, serde_json::json!({"username": "alice"})),
                ("GET", "") => json(
                    200,
                    serde_json::json!({"diff_refs": {"base_sha": "b".repeat(40),
                        "start_sha": "c".repeat(40), "head_sha": HEAD}}),
                ),
                ("GET", "/discussions") => json(
                    200,
                    serde_json::json!([
                        {"id": "abc1", "notes": [
                            {"id": 1, "author": {"username": "bob"}, "body": "why", "created_at": "2026-11-01T10:00:00Z",
                             "resolvable": true, "resolved": true,
                             "position": {"new_path": "a.rs", "old_path": "a.rs", "new_line": null, "old_line": 3, "head_sha": HEAD}},
                            {"id": 2, "author": {"username": "alice"}, "body": "because", "created_at": "2026-11-01T10:10:00Z",
                             "resolvable": true, "resolved": true}
                        ]},
                        {"id": "abc2", "notes": [{"id": 3, "author": {"username": "gl"}, "body": "added 1 commit",
                            "created_at": "2026-11-01T11:00:00Z", "system": true}]},
                        {"id": "abc3", "notes": [{"id": 4, "author": {"username": "bob"}, "body": "stale",
                            "created_at": "2026-11-01T12:00:00Z",
                            "position": {"new_path": "a.rs", "new_line": 2, "head_sha": "d".repeat(40)}}]}
                    ]),
                ),
                // An older server: no /diffs.
                ("GET", "/changes") => json(
                    200,
                    serde_json::json!({"changes": [
                        {"old_path": "a.rs", "new_path": "a.rs", "diff": "@@ -1 +1,2 @@\n a\n+b\n"},
                        {"old_path": "big", "new_path": "big", "diff": "", "too_large": true}
                    ]}),
                ),
                ("POST", "/approve") => {
                    json(401, serde_json::json!({"message": "401 Unauthorized"}))
                }
                ("POST", "/unapprove") => json(404, serde_json::json!({"message": "Not Found"})),
                ("POST", _) => json(201, serde_json::json!({"id": 9})),
                _ => json(404, serde_json::json!({"message": "Not Found"})),
            }
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitlab, &mock.base).await;
    let origin = "git@127.0.0.1:octo/hello.git";
    let mr = "/api/v4/projects/octo%2Fhello/merge_requests/7";

    let conv = core.pr_comments(origin, 7).await.unwrap();
    assert_eq!(conv.threads.len(), 2);
    let t = &conv.threads[0];
    assert_eq!(
        (t.id.as_str(), t.line, t.side),
        ("abc1", Some(3), Side::Old)
    );
    assert!(t.resolved && !t.outdated && t.comments.len() == 2);
    assert!(conv.threads[1].outdated);

    let files = core.pr_files(origin, 7).await.unwrap().files;
    assert_eq!(files[0].patch.as_deref(), Some("@@ -1 +1,2 @@\n a\n+b"));
    assert_eq!((files[0].additions, files[0].deletions), (1, 0));
    assert!(files[1].patch.is_none());

    core.add_pr_comment(comment(Some(line("a.rs", Some(1), Some(1))), None))
        .await
        .unwrap();
    let v = body_of(&mock, &format!("{mr}/discussions"));
    assert_eq!(v["position"]["position_type"], "text");
    assert_eq!(v["position"]["head_sha"], HEAD);
    assert_eq!(v["position"]["old_path"], "a.rs");
    assert_eq!(
        (
            v["position"]["old_line"].as_u64(),
            v["position"]["new_line"].as_u64()
        ),
        (Some(1), Some(1))
    );
    core.add_pr_comment(comment(None, Some("abc1")))
        .await
        .unwrap();
    assert_eq!(
        body_of(&mock, &format!("{mr}/discussions/abc1/notes"))["body"],
        "note"
    );
    core.add_pr_comment(comment(None, None)).await.unwrap();
    assert_eq!(body_of(&mock, &format!("{mr}/notes"))["body"], "note");

    // The comments go out before the refused approval: reported as partly done.
    let out = core
        .submit_review(review_of(
            ReviewEvent::Approve,
            "lgtm",
            vec![LineComment {
                at: line("a.rs", None, Some(2)),
                body: "nit".into(),
            }],
        ))
        .await
        .unwrap();
    assert_eq!((out.posted, out.body_posted), (1, true));
    assert_eq!(out.failed.unwrap().code, ErrCode::Forbidden);
    // Nothing posted before the refusal: a plain error.
    let e = core
        .submit_review(review_of(ReviewEvent::Approve, "", vec![]))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrCode::Forbidden);

    // No request-changes call: the note, then an approval taken back (its failure is ignored).
    let out = core
        .submit_review(review_of(ReviewEvent::RequestChanges, "fix", vec![]))
        .await
        .unwrap();
    assert!(out.failed.is_none() && out.body_posted);
    assert_eq!(mock.count(&format!("{mr}/unapprove")), 1);

    // A diff that moved on is not commented at stale positions.
    let mut stale = comment(Some(line("a.rs", None, Some(2))), None);
    stale.head_sha = Some("2".repeat(40));
    assert_eq!(
        core.add_pr_comment(stale).await.unwrap_err().code,
        ErrCode::Conflict
    );
}

#[tokio::test]
async fn gitea_review() {
    let mock = Mock::start(|_| {
        Box::new(|r: &Req| {
            match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/api/v1/user") => json(200, serde_json::json!({"login": "alice"})),
            ("GET", "/api/v1/repos/octo/hello/issues/7/comments") => {
                json(200, serde_json::json!([]))
            }
            ("GET", "/api/v1/repos/octo/hello/pulls/7/reviews") => json(
                200,
                serde_json::json!([
                    {"id": 5, "user": {"login": "bob"}, "body": "no", "state": "REQUEST_CHANGES",
                     "submitted_at": "2026-11-01T10:00:00Z", "comments_count": 2},
                    {"id": 6, "user": {"login": "me"}, "body": "", "state": "PENDING", "comments_count": 1}
                ]),
            ),
            ("GET", "/api/v1/repos/octo/hello/pulls/7/reviews/5/comments") => json(
                200,
                serde_json::json!([
                    {"id": 21, "user": {"login": "bob", "username": "bob"}, "body": "one", "created_at": "2026-11-01T10:00:00Z",
                     "path": "a.rs", "position": 4, "original_position": 0, "resolver": null},
                    {"id": 22, "user": {"login": "bob"}, "body": "gone", "created_at": "2026-11-01T10:01:00Z",
                     "path": "a.rs", "position": 0, "original_position": 4, "resolver": {"login": "x"}}
                ]),
            ),
            ("GET", "/api/v1/repos/octo/hello/pulls/7.diff") => Resp {
                status: 200,
                body: "diff --git a/a.rs b/a.rs\nindex 1..2 100644\n--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-x\n+y\n\
                       diff --git a/old name b/new name\nsimilarity index 100%\nrename from old name\nrename to new name\n\
                       diff --git \"a/\\355\\225\\234.txt\" \"b/\\355\\225\\234.txt\"\ndeleted file mode 100644\n--- \"a/\\355\\225\\234.txt\"\n+++ /dev/null\n@@ -1 +0,0 @@\n-z\n\
                       diff --git a/i.png b/i.png\nnew file mode 100644\nBinary files /dev/null and b/i.png differ\n"
                    .into(),
                headers: vec![],
            },
            ("POST", _) => json(201, serde_json::json!({"id": 1})),
            _ => json(404, serde_json::json!({"message": "Not Found"})),
        }
        })
    });
    let (core, _) = core();
    connect(&core, ForgeKind::Gitea, &mock.base).await;
    let origin = "git@127.0.0.1:octo/hello.git";

    let conv = core.pr_comments(origin, 7).await.unwrap();
    assert_eq!(conv.threads.len(), 3);
    assert_eq!(
        conv.threads[0].comments[0].verdict,
        Some(Verdict::ChangesRequested)
    );
    assert_eq!(
        (conv.threads[1].line, conv.threads[1].side),
        (Some(4), Side::New)
    );
    assert_eq!(
        (conv.threads[2].line, conv.threads[2].side),
        (Some(4), Side::Old)
    );
    assert!(conv.threads[2].resolved);
    assert_eq!(
        mock.count("/api/v1/repos/octo/hello/pulls/7/reviews/6/comments"),
        0
    );

    let files = core.pr_files(origin, 7).await.unwrap().files;
    let got: Vec<(&str, FileStatus, bool)> = files
        .iter()
        .map(|f| (f.path.as_str(), f.status, f.binary))
        .collect();
    assert_eq!(
        got,
        [
            ("a.rs", FileStatus::Modified, false),
            ("new name", FileStatus::Renamed, false),
            ("\u{d55c}.txt", FileStatus::Deleted, false),
            ("i.png", FileStatus::Added, true),
        ]
    );
    assert_eq!(files[0].patch.as_deref(), Some("@@ -1 +1 @@\n-x\n+y"));
    assert_eq!(files[1].old_path.as_deref(), Some("old name"));

    let reviews = "/api/v1/repos/octo/hello/pulls/7/reviews";
    core.add_pr_comment(comment(Some(line("a.rs", Some(4), None)), Some("22")))
        .await
        .unwrap();
    let v = body_of(&mock, reviews);
    assert_eq!(v["event"], "COMMENT");
    assert_eq!(
        v["comments"][0],
        serde_json::json!({"path": "a.rs", "body": "note", "new_position": 0, "old_position": 4})
    );
    core.submit_review(review_of(ReviewEvent::Approve, "", vec![]))
        .await
        .unwrap();
    let v = body_of(&mock, reviews);
    assert_eq!(
        (v["event"].as_str(), v["commit_id"].as_str()),
        (Some("APPROVED"), Some(HEAD))
    );
}
