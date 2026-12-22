//! Manual test driver: starts a server command, runs a list of steps against
//! it and prints answers with timings.
//!
//! ```text
//! cargo run --example drive -- [--exec "<command>"] <step>...
//!
//!   --exec "ratatosk serve"                       (default)
//!   --exec "ssh -p 2222 user@host ~/.ratatosk/bin/0.1.0/ratatosk serve"
//!
//! steps: ping | home | ls:<dir> | open:<path> | refs | log:<offset>:<limit>
//!        clog:<offset>:<limit> (compact graph encoding)
//!        find:<sha> | search:<query> | detail:<sha> | detail@<row> | status
//!        order:<topo|commitDate|authorDate> (graph row order)
//!        diff:<unstaged|staged>:<path> | fetch | worktrees | flow | watch:<seconds>
//!        json
//! ```
//! `json` switches to printing whole responses as JSON.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use ratatosk_protocol::*;

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut exec = "ratatosk serve".to_string();
    if args.first().map(String::as_str) == Some("--exec") {
        args.remove(0);
        exec = args.remove(0);
    }
    let words: Vec<&str> = exec.split_whitespace().collect();
    let t_spawn = Instant::now();
    let mut child = Command::new(words[0])
        .args(&words[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn server");
    // One write per frame: write_frame issues two writes (length, body), and
    // over ssh two small writes can stall on Nagle + delayed ACK (~40 ms).
    let mut stdin = std::io::BufWriter::new(child.stdin.take().unwrap());
    let mut stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel::<ServerMsg>();
    std::thread::spawn(move || {
        while let Ok(Some(m)) = read_frame::<_, ServerMsg>(&mut stdout) {
            if tx.send(m).is_err() {
                break;
            }
        }
    });
    let hello = rx.recv_timeout(Duration::from_secs(30)).expect("no hello");
    println!(
        "{:>9.1?}  {}",
        t_spawn.elapsed(),
        serde_json::to_string(&hello).unwrap()
    );

    let mut json = false;
    let mut id = 0u64;
    let mut last_log: Vec<GraphRow> = Vec::new();
    for step in args {
        if step == "json" {
            json = true;
            continue;
        }
        if let Some(secs) = step.strip_prefix("watch:") {
            let until = Instant::now() + Duration::from_secs_f64(secs.parse().unwrap_or(10.0));
            let t0 = Instant::now();
            println!("watching for {secs}s ...");
            while Instant::now() < until {
                if let Ok(m) = rx.recv_timeout(Duration::from_millis(100)) {
                    println!(
                        "{:>9.1?}  {}",
                        t0.elapsed(),
                        serde_json::to_string(&m).unwrap()
                    );
                }
            }
            continue;
        }
        let req = match parse_step(&step, &last_log) {
            Some(r) => r,
            None => {
                eprintln!("unknown step {step:?}");
                std::process::exit(2);
            }
        };
        id += 1;
        let t0 = Instant::now();
        write_frame(&mut stdin, &ClientMsg::Request { id, req }).unwrap();
        stdin.flush().unwrap();
        loop {
            let m = rx
                .recv_timeout(Duration::from_secs(600))
                .expect("server went quiet");
            match m {
                ServerMsg::Response { id: rid, result } if rid == id => {
                    let took = t0.elapsed();
                    if json {
                        println!(
                            "{took:>9.1?}  {}",
                            serde_json::to_string_pretty(&result).unwrap()
                        );
                    } else {
                        let bytes = serde_json::to_vec(&result).map(|v| v.len()).unwrap_or(0);
                        println!(
                            "{took:>9.1?}  {step} ({:.1} KB): {}",
                            bytes as f64 / 1024.0,
                            summarize(&result)
                        );
                    }
                    if let RpcResult::Ok {
                        value: Response::Log { rows, .. },
                    } = result
                    {
                        last_log = rows;
                    }
                    break;
                }
                other => println!(
                    "{:>9.1?}  ({})",
                    t0.elapsed(),
                    serde_json::to_string(&other).unwrap()
                ),
            }
        }
    }
    drop(stdin);
    let _ = child.wait();
}

fn parse_step(step: &str, last_log: &[GraphRow]) -> Option<Request> {
    let (head, rest) = step.split_once(':').unwrap_or((step, ""));
    Some(match head {
        "ping" => Request::Ping,
        "home" => Request::Home,
        "ls" => Request::ListDir { path: rest.into() },
        "open" => Request::OpenRepo { path: rest.into() },
        "refs" => Request::Refs,
        "status" => Request::Status,
        "worktrees" => Request::Worktrees,
        "flow" => Request::FlowConfig,
        "fetch" => Request::Fetch {
            remote: None,
            prune: false,
            refspecs: vec![],
            background: false,
        },
        "log" | "clog" => {
            let (o, l) = rest.split_once(':').unwrap_or((rest, "200"));
            Request::Log {
                offset: o.parse().ok()?,
                limit: l.parse().ok()?,
                compact: head == "clog",
            }
        }
        "find" => Request::FindCommit { sha: rest.into() },
        "search" => Request::Search {
            query: rest.into(),
            limit: 100,
        },
        "detail" => Request::CommitDetail { sha: rest.into() },
        "order" => Request::SetGraphOrder {
            order: serde_json::from_value(serde_json::Value::String(rest.into())).ok()?,
        },
        "diff" => {
            let (t, p) = rest.split_once(':')?;
            let target = if t == "staged" {
                DiffTarget::Staged
            } else {
                DiffTarget::Unstaged
            };
            Request::Diff {
                target,
                path: p.into(),
                ignore_whitespace: false,
            }
        }
        _ if head.starts_with("detail@") => {
            let row: usize = head["detail@".len()..].parse().ok()?;
            Request::CommitDetail {
                sha: last_log.get(row)?.sha.clone(),
            }
        }
        _ => return None,
    })
}

fn summarize(r: &RpcResult) -> String {
    let v = match r {
        RpcResult::Err { error } => return format!("ERROR {:?}: {}", error.code, error.message),
        RpcResult::Ok { value } => value,
    };
    match v {
        Response::Log {
            total,
            offset,
            rows,
            lane_colors,
        } => {
            let width = rows
                .iter()
                .flat_map(|r| r.down.iter().map(|s| s.from.max(s.to)))
                .chain(
                    lane_colors
                        .iter()
                        .map(|c| (c.len() as u16).saturating_sub(1)),
                )
                .max()
                .unwrap_or(0)
                + 1;
            let first = rows
                .first()
                .map(|r| format!("{} {}", r.short, r.summary))
                .unwrap_or_default();
            format!(
                "total {total}, offset {offset}, {} rows, max lane {width}; first: {first}",
                rows.len()
            )
        }
        Response::Refs { refs } => format!(
            "head {:?}, {} local, {} remotes ({} branches), {} tags, {} stashes; local: {}",
            refs.head,
            refs.local.len(),
            refs.remotes.len(),
            refs.remotes.iter().map(|r| r.branches.len()).sum::<usize>(),
            refs.tags.len(),
            refs.stashes.len(),
            refs.local
                .iter()
                .take(5)
                .map(|b| format!(
                    "{}{} +{}/-{}",
                    b.name,
                    b.upstream
                        .as_ref()
                        .map(|u| format!("->{u}"))
                        .unwrap_or_default(),
                    b.ahead,
                    b.behind
                ))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Response::Status { status } => format!(
            "branch {:?} +{}/-{}, {} staged, {} unstaged, op {:?}",
            status.branch,
            status.ahead,
            status.behind,
            status.staged.len(),
            status.unstaged.len(),
            status.operation
        ),
        Response::SearchHits { rows } => {
            format!("{} hits {:?}", rows.len(), &rows[..rows.len().min(10)])
        }
        Response::CommitDetail { detail } => {
            format!(
                "{} by {}, {} files, signature {:?}, msg {:?}",
                &detail.sha[..10],
                detail.author,
                detail.files.len(),
                detail.signature,
                detail.message.lines().next().unwrap_or("")
            )
        }
        Response::Diff { diff } => format!(
            "{} hunks, {} lines, binary {}, truncated {}",
            diff.hunks.len(),
            diff.hunks.iter().map(|h| h.lines.len()).sum::<usize>(),
            diff.binary,
            diff.truncated
        ),
        Response::Dir { path, entries } => format!(
            "{path}: {} entries, {} repos",
            entries.len(),
            entries.iter().filter(|e| e.is_repo).count()
        ),
        other => serde_json::to_string(other).unwrap(),
    }
}
