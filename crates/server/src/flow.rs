//! Gitflow with plain git (no git-flow binary): branches, `merge --no-ff`
//! and tags. Settings live in `ratatosk.flow.*`; an existing git-flow setup
//! (`gitflow.*`) is read when Ratatosk's own is absent. Repositories set up
//! before the rename have `strata.flow.*`; that is read as Ratatosk's own.
//!
//! Start and finish are journaled for undo. A finish records its ref moves
//! as `Ref` steps and one `Switch`, ordered so undo first restores a deleted
//! flow branch, then switches back to it, and only then moves main /
//! develop back (no longer checked out by then) and deletes the tag.

use std::path::Path;
use std::sync::Mutex;

use ratatosk_protocol::{ErrorCode, FlowConfig, FlowKind, FlowPrefixes, RpcError, UndoKind};

use crate::diff::check_rev;
use crate::git;
use crate::ops::{conflict_or_failure, Stream};
use crate::status;
use crate::undo::{self, Head, Journal, Step};

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// A config value, empty ones included.
fn get_raw(root: &Path, key: &str) -> Option<String> {
    let out = git::run(git::read_cmd(root).args(["config", "--get", key])).ok()?;
    out.ok()
        .then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

fn get(root: &Path, key: &str) -> Option<String> {
    get_raw(root, key).filter(|v| !v.is_empty())
}

/// Sections holding our own settings, newest first: `strata` is the app's former name.
const OWN_SECTIONS: [&str; 2] = ["ratatosk", "strata"];

/// The gitflow setup, if any.
pub fn config(root: &Path) -> Option<FlowConfig> {
    let d = FlowPrefixes::default();
    for section in OWN_SECTIONS {
        let (Some(main), Some(develop)) = (
            get(root, &format!("{section}.flow.branch.main")),
            get(root, &format!("{section}.flow.branch.develop")),
        ) else {
            continue;
        };
        let p = |k: &str, def: &str| {
            get(root, &format!("{section}.flow.prefix.{k}")).unwrap_or_else(|| def.to_string())
        };
        return Some(FlowConfig {
            main,
            develop,
            prefixes: FlowPrefixes {
                feature: p("feature", &d.feature),
                release: p("release", &d.release),
                hotfix: p("hotfix", &d.hotfix),
                version_tag: get_raw(root, &format!("{section}.flow.prefix.versiontag"))
                    .unwrap_or(d.version_tag.clone()),
            },
            source: "ratatosk".into(),
        });
    }
    let main = get(root, "gitflow.branch.master").or_else(|| get(root, "gitflow.branch.main"))?;
    let develop = get(root, "gitflow.branch.develop")?;
    let p = |k: &str, def: &str| {
        get(root, &format!("gitflow.prefix.{k}")).unwrap_or_else(|| def.to_string())
    };
    Some(FlowConfig {
        main,
        develop,
        prefixes: FlowPrefixes {
            feature: p("feature", &d.feature),
            release: p("release", &d.release),
            hotfix: p("hotfix", &d.hotfix),
            version_tag: p("versiontag", &d.version_tag),
        },
        source: "gitflow".into(),
    })
}

fn check_prefix(what: &str, p: &str, may_be_empty: bool) -> Result<(), RpcError> {
    if (!may_be_empty && p.is_empty())
        || p.starts_with('-')
        || p.chars().any(|c| c.is_control() || c.is_whitespace())
        || p.contains("..")
    {
        return Err(bad(format!("invalid {what} prefix: {p:?}")));
    }
    Ok(())
}

fn branch_sha(root: &Path, name: &str) -> Result<Option<String>, RpcError> {
    undo::rev(root, &format!("refs/heads/{name}"))
}

fn set(root: &Path, key: &str, value: &str) -> Result<(), RpcError> {
    git::run_ok(
        git::cmd(root).args(["config", "--local", key, value]),
        "config",
    )?;
    Ok(())
}

pub fn init(
    root: &Path,
    main: &str,
    develop: &str,
    prefixes: &FlowPrefixes,
) -> Result<Option<String>, RpcError> {
    check_rev("branch name", main)?;
    check_rev("branch name", develop)?;
    if main == develop {
        return Err(bad("main and develop must be different branches"));
    }
    check_prefix("feature", &prefixes.feature, false)?;
    check_prefix("release", &prefixes.release, false)?;
    check_prefix("hotfix", &prefixes.hotfix, false)?;
    check_prefix("version tag", &prefixes.version_tag, true)?;
    let main_sha = branch_sha(root, main)?
        .ok_or_else(|| bad(format!("there is no branch {main}; commit to it first")))?;
    let mut created = false;
    if branch_sha(root, develop)?.is_none() {
        git::run_ok(
            git::cmd(root).args(["branch", develop, &main_sha]),
            "branch",
        )?;
        created = true;
    }
    set(root, "ratatosk.flow.branch.main", main)?;
    set(root, "ratatosk.flow.branch.develop", develop)?;
    set(root, "ratatosk.flow.prefix.feature", &prefixes.feature)?;
    set(root, "ratatosk.flow.prefix.release", &prefixes.release)?;
    set(root, "ratatosk.flow.prefix.hotfix", &prefixes.hotfix)?;
    set(
        root,
        "ratatosk.flow.prefix.versiontag",
        &prefixes.version_tag,
    )?;
    Ok(Some(if created {
        format!("Gitflow set up; created {develop} from {main}")
    } else {
        "Gitflow set up".to_string()
    }))
}

fn need_config(root: &Path) -> Result<FlowConfig, RpcError> {
    config(root).ok_or_else(|| bad("gitflow is not set up here; set it up first"))
}

fn prefix_of(cfg: &FlowConfig, kind: FlowKind) -> &str {
    match kind {
        FlowKind::Feature => &cfg.prefixes.feature,
        FlowKind::Release => &cfg.prefixes.release,
        FlowKind::Hotfix => &cfg.prefixes.hotfix,
    }
}

fn word(kind: FlowKind) -> &'static str {
    match kind {
        FlowKind::Feature => "feature",
        FlowKind::Release => "release",
        FlowKind::Hotfix => "hotfix",
    }
}

fn flow_branch(cfg: &FlowConfig, kind: FlowKind, name: &str) -> Result<String, RpcError> {
    let name = name.trim();
    check_rev("name", name)?;
    let branch = format!("{}{name}", prefix_of(cfg, kind));
    check_rev("branch name", &branch)?;
    if branch == cfg.main || branch == cfg.develop {
        return Err(bad(format!("{branch} is the main or develop branch")));
    }
    Ok(branch)
}

pub fn start(
    root: &Path,
    journal: &Mutex<Journal>,
    kind: FlowKind,
    name: &str,
    base: Option<&str>,
) -> Result<Option<String>, RpcError> {
    let cfg = need_config(root)?;
    let branch = flow_branch(&cfg, kind, name)?;
    let base = match base {
        Some(b) => {
            check_rev("base", b)?;
            b.to_string()
        }
        None if kind == FlowKind::Hotfix => cfg.main.clone(),
        None => cfg.develop.clone(),
    };
    if branch_sha(root, &branch)?.is_some() {
        return Err(bad(format!("a branch {branch} already exists")));
    }
    let before = undo::head(root)?;
    git::run_ok(
        git::cmd(root).args(["checkout", "-q", "-b", &branch, &base, "--"]),
        "checkout",
    )?;
    let after = undo::head(root)?;
    if let Some(sha) = after.sha.clone() {
        let mut steps = vec![Step::Ref {
            name: format!("refs/heads/{branch}"),
            from: None,
            to: Some(sha),
            config: Vec::new(),
        }];
        if after != before {
            steps.push(Step::Switch {
                from: before,
                to: after,
            });
        }
        undo::record(
            journal,
            UndoKind::FlowStart,
            format!("Start {} {name}", word(kind)),
            Some(branch.clone()),
            steps,
        );
    }
    Ok(Some(format!("Started {branch} from {base}")))
}

/// Merges `branch` (at `sha`) into `target` with `--no-ff`, checking
/// `target` out first. None when it was already merged.
fn merge_into(
    root: &Path,
    git_dir: &Path,
    target: &str,
    branch: &str,
    sha: &str,
    stream: Stream,
) -> Result<Option<(String, String)>, RpcError> {
    let old =
        branch_sha(root, target)?.ok_or_else(|| bad(format!("there is no branch {target}")))?;
    let merged = git::run(git::read_cmd(root).args(["merge-base", "--is-ancestor", sha, &old]))?;
    if merged.ok() {
        return Ok(None);
    }
    git::run_ok(
        git::cmd(root).args(["checkout", "-q", target, "--"]),
        "checkout",
    )?;
    let out = stream(git::cmd(root).args(["merge", "--progress", "--no-ff", "--no-edit", branch]))?;
    if !out.ok() {
        let e = conflict_or_failure("merge", &out, git_dir);
        return Err(if e.code == ErrorCode::Conflict {
            RpcError {
                code: e.code,
                message: format!(
                    "merging {branch} into {target} stopped on conflicts; resolve them, commit, \
                     then finish again\n{}",
                    e.message.split_once('\n').map(|x| x.1).unwrap_or("")
                ),
            }
        } else {
            e
        });
    }
    let new = branch_sha(root, target)?.ok_or_else(|| git::internal("branch vanished"))?;
    Ok(Some((old, new)))
}

#[allow(clippy::too_many_arguments)]
pub fn finish(
    root: &Path,
    git_dir: &Path,
    journal: &Mutex<Journal>,
    kind: FlowKind,
    name: &str,
    tag_message: Option<&str>,
    delete_branch: bool,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    let cfg = need_config(root)?;
    let branch = flow_branch(&cfg, kind, name)?;
    let name = name.trim();
    if let Some(op) = status::operation(git_dir) {
        return Err(bad(format!(
            "a {op} is in progress; finish or abort it first"
        )));
    }
    let sha =
        branch_sha(root, &branch)?.ok_or_else(|| bad(format!("there is no branch {branch}")))?;
    if undo::dirty(root)? {
        return Err(bad(
            "the work tree has changes; commit, stash or discard them first",
        ));
    }
    let mut steps: Vec<Step> = Vec::new();
    let ref_step = |name: String, from: Option<String>, to: Option<String>| Step::Ref {
        name,
        from,
        to,
        config: Vec::new(),
    };
    if kind != FlowKind::Feature {
        if let Some((old, new)) = merge_into(root, git_dir, &cfg.main, &branch, &sha, stream)? {
            steps.push(ref_step(
                format!("refs/heads/{}", cfg.main),
                Some(old),
                Some(new),
            ));
        }
        let tag = format!("{}{name}", cfg.prefixes.version_tag);
        check_rev("tag name", &tag)?;
        if undo::rev(root, &format!("refs/tags/{tag}"))?.is_none() {
            let default = format!(
                "{} {name}",
                if kind == FlowKind::Release {
                    "Release"
                } else {
                    "Hotfix"
                }
            );
            let msg = tag_message
                .filter(|m| !m.trim().is_empty())
                .unwrap_or(&default);
            git::run_with_input(
                git::cmd(root)
                    .args(["tag", "-a", &tag, "-F", "-"])
                    .arg(format!("refs/heads/{}", cfg.main)),
                Some(msg.as_bytes()),
            )?
            .into_result("tag")?;
            if let Some(obj) = undo::rev(root, &format!("refs/tags/{tag}"))? {
                steps.push(ref_step(format!("refs/tags/{tag}"), None, Some(obj)));
            }
        }
    }
    if let Some((old, new)) = merge_into(root, git_dir, &cfg.develop, &branch, &sha, stream)? {
        steps.push(ref_step(
            format!("refs/heads/{}", cfg.develop),
            Some(old),
            Some(new),
        ));
    }
    let now = undo::head(root)?;
    if now.branch.as_deref() != Some(cfg.develop.as_str()) {
        git::run_ok(
            git::cmd(root).args(["checkout", "-q", &cfg.develop, "--"]),
            "checkout",
        )?;
    }
    let after = undo::head(root)?;
    let from = Head {
        branch: Some(branch.clone()),
        sha: Some(sha.clone()),
    };
    steps.push(Step::Switch { from, to: after });
    if delete_branch {
        let config = undo::branch_config(root, &branch);
        git::run_ok(git::cmd(root).args(["branch", "-d", &branch]), "branch")?;
        steps.push(Step::Ref {
            name: format!("refs/heads/{branch}"),
            from: Some(sha),
            to: None,
            config,
        });
    }
    undo::record(
        journal,
        UndoKind::FlowFinish,
        format!("Finish {} {name}", word(kind)),
        Some(branch.clone()),
        steps,
    );
    Ok(Some(format!("Finished {branch}")))
}
