//! Performance benchmark driver: starts a server, runs steps against it and
//! prints one line per step with wall time, answer size and, on Linux, the
//! server's memory and CPU (from /proc). See docs/design/performance.md.
//!
//! ```text
//! cargo run --release --example bench -- [--exec "<command>"] <step>...
//!
//! steps (append xN to repeat a request step N times: min / median / max):
//!   open:<path>            OpenRepo
//!   clog:<offset>[:limit]  compact Log page (default 200 rows); log:... = full rows
//!   refs | status | search:<q> | blame:<path> | diff:<path> (unstaged)
//!   find:<sha> | detail:<sha>
//!   mem                    server RSS / peak RSS
//!   codec                  encode + decode cost of the last answer (in this process)
//!   commit:<repo>          `git commit --allow-empty` there; time until RefsChanged
//!   idle:<secs>            server CPU while nothing happens
//!   storm:<dir>:<n>        writes n files under <dir> (100 per subdirectory), waits
//!                          for the events to settle, reports server CPU, then removes it
//!   live:<repo>:<secs>     edits a tracked file every 200 ms and commits every 5 s,
//!                          answering events like the app (Status, first Log page);
//!                          samples RSS every 10 s
//!   sleep:<secs>
//! ```

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use ratatosk_protocol::*;

struct Bench {
    stdin: std::io::BufWriter<std::process::ChildStdin>,
    rx: mpsc::Receiver<(Instant, ServerMsg)>,
    pid: u32,
    id: u64,
    events: Vec<(Instant, Event)>,
    last: Option<Response>,
    peak_anon_kb: u64,
    peak_file_kb: u64,
}

#[derive(Default, Clone, Copy)]
struct ProcStat {
    rss_kb: u64,
    hwm_kb: u64,
    /// RSS split: heap and other private memory vs mapped files (pack files).
    anon_kb: u64,
    file_kb: u64,
    /// utime + stime of the server itself, in ms.
    cpu_ms: u64,
    /// Same for its waited-for children (git), in ms.
    child_ms: u64,
}

fn proc_stat(pid: u32) -> Option<ProcStat> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let kb = |key: &str| {
        status
            .lines()
            .find(|l| l.starts_with(key))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|v| v.parse().ok())
            .unwrap_or(0)
    };
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // fields after the ")" of the command name; utime is field 14 (1-based)
    let rest = &stat[stat.rfind(')')? + 2..];
    let f: Vec<u64> = rest
        .split_whitespace()
        .map(|v| v.parse().unwrap_or(0))
        .collect();
    let tick = 10; // USER_HZ = 100 on Linux
    Some(ProcStat {
        rss_kb: kb("VmRSS:"),
        hwm_kb: kb("VmHWM:"),
        anon_kb: kb("RssAnon:"),
        file_kb: kb("RssFile:") + kb("RssShmem:"),
        cpu_ms: (f[11] + f[12]) * tick,
        child_ms: (f[13] + f[14]) * tick,
    })
}

impl Bench {
    fn stat(&self) -> ProcStat {
        proc_stat(self.pid).unwrap_or_default()
    }

    fn send(&mut self, req: Request) -> u64 {
        self.id += 1;
        let id = self.id;
        write_frame(&mut self.stdin, &ClientMsg::Request { id, req }).unwrap();
        self.stdin.flush().unwrap();
        id
    }

    /// Sends `req` and waits for its answer; returns (wall time, answer, bytes).
    fn call(&mut self, req: Request) -> (Duration, RpcResult, usize) {
        let t0 = Instant::now();
        let id = self.send(req);
        loop {
            // sample memory while waiting, for the peak split by kind
            let got = self.rx.recv_timeout(Duration::from_millis(5));
            let s = self.stat();
            self.peak_anon_kb = self.peak_anon_kb.max(s.anon_kb);
            self.peak_file_kb = self.peak_file_kb.max(s.file_kb);
            let (at, m) = match got {
                Ok(v) => v,
                Err(mpsc::RecvTimeoutError::Timeout) if t0.elapsed() < Duration::from_secs(600) => {
                    continue
                }
                Err(_) => panic!("server went quiet"),
            };
            match m {
                ServerMsg::Response { id: rid, result } if rid == id => {
                    let took = t0.elapsed();
                    let bytes = serde_json::to_vec(&result).map(|v| v.len()).unwrap_or(0);
                    return (took, result, bytes);
                }
                ServerMsg::Event { event } => self.events.push((at, event)),
                _ => {}
            }
        }
    }

    /// Collects events until none arrived for `quiet` (or `max` passed).
    fn settle(&mut self, quiet: Duration, max: Duration) {
        let end = Instant::now() + max;
        while Instant::now() < end {
            match self.rx.recv_timeout(quiet) {
                Ok((at, ServerMsg::Event { event })) => self.events.push((at, event)),
                Ok(_) => {}
                Err(_) => return,
            }
        }
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn summarize(r: &RpcResult) -> String {
    match r {
        RpcResult::Err { error } => format!("ERROR {:?}: {}", error.code, error.message),
        RpcResult::Ok { value } => match value {
            Response::Repo { info } => format!(
                "{} commits, {} files, watch {}",
                info.commit_count, info.file_count, info.watch_mode
            ),
            Response::Log { total, rows, .. } => format!("{} rows of {total}", rows.len()),
            Response::Refs { refs } => format!(
                "{} local, {} remote branches, {} tags",
                refs.local.len(),
                refs.remotes.iter().map(|r| r.branches.len()).sum::<usize>(),
                refs.tags.len()
            ),
            Response::Status { status } => format!(
                "{} staged, {} unstaged",
                status.staged.len(),
                status.unstaged.len()
            ),
            Response::SearchHits { rows } => format!("{} hits", rows.len()),
            Response::Blame { lines, truncated } => {
                format!("{} lines, truncated {truncated}", lines.len())
            }
            Response::Diff { diff } => format!(
                "{} hunks, {} lines, truncated {}",
                diff.hunks.len(),
                diff.hunks.iter().map(|h| h.lines.len()).sum::<usize>(),
                diff.truncated
            ),
            Response::Found { row } => format!("row {row:?}"),
            Response::CommitDetail { detail } => format!("{} files", detail.files.len()),
            _ => String::new(),
        },
    }
}

fn parse_request(head: &str, rest: &str) -> Option<Request> {
    Some(match head {
        "open" => Request::OpenRepo { path: rest.into() },
        "refs" => Request::Refs,
        "status" => Request::Status,
        "log" | "clog" => {
            let (o, l) = rest.split_once(':').unwrap_or((rest, "200"));
            Request::Log {
                offset: o.parse().ok()?,
                limit: l.parse().ok()?,
                compact: head == "clog",
            }
        }
        "search" => Request::Search {
            query: rest.into(),
            limit: 1000,
        },
        "blame" => Request::Blame {
            path: rest.into(),
            rev: None,
        },
        "diff" => Request::Diff {
            target: DiffTarget::Unstaged,
            path: rest.into(),
            ignore_whitespace: false,
        },
        "find" => Request::FindCommit { sha: rest.into() },
        "detail" => Request::CommitDetail { sha: rest.into() },
        _ => return None,
    })
}

fn git(repo: &str, args: &[&str]) {
    let ok = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Bench")
        .env("GIT_AUTHOR_EMAIL", "bench@example.com")
        .env("GIT_COMMITTER_NAME", "Bench")
        .env("GIT_COMMITTER_EMAIL", "bench@example.com")
        .stdout(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    assert!(ok, "git {args:?} failed in {repo}");
}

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
    let stdin = std::io::BufWriter::new(child.stdin.take().unwrap());
    let mut stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        while let Ok(Some(m)) = read_frame::<_, ServerMsg>(&mut stdout) {
            if tx.send((Instant::now(), m)).is_err() {
                break;
            }
        }
    });
    let (_, hello) = rx.recv_timeout(Duration::from_secs(30)).expect("no hello");
    let ServerMsg::Hello { pid, .. } = hello else {
        panic!("expected Hello")
    };
    let mut b = Bench {
        stdin,
        rx,
        pid,
        id: 0,
        events: Vec::new(),
        last: None,
        peak_anon_kb: 0,
        peak_file_kb: 0,
    };
    println!(
        "{:<34} {:>9} {:>9} {:>9} {:>9}  notes",
        "step", "median ms", "min", "max", "KB"
    );
    println!("{:<34} {:>9.1}", "spawn + hello", ms(t_spawn.elapsed()));

    for step in args {
        let (step_s, reps) = match step.rsplit_once('x') {
            Some((s, n)) if !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()) => {
                (s.to_string(), n.parse::<usize>().unwrap())
            }
            _ => (step.clone(), 1),
        };
        let (head, rest) = step_s.split_once(':').unwrap_or((&step_s, ""));
        if let Some(req) = parse_request(head, rest) {
            let mut times = Vec::new();
            let mut bytes = 0;
            let mut note = String::new();
            for _ in 0..reps {
                let (t, r, n) = b.call(req.clone());
                times.push(ms(t));
                bytes = n;
                note = summarize(&r);
                if let RpcResult::Ok { value } = r {
                    b.last = Some(value);
                }
            }
            times.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let s = b.stat();
            println!(
                "{:<34} {:>9.1} {:>9.1} {:>9.1} {:>9.1}  {note}; rss {} MB",
                step,
                times[times.len() / 2],
                times[0],
                times[times.len() - 1],
                bytes as f64 / 1024.0,
                s.rss_kb / 1024
            );
            continue;
        }
        match head {
            "mem" => {
                let s = b.stat();
                println!(
                    "{:<34} rss {:.1} MB (heap {:.1}, files {:.1}), peak {:.1} MB (sampled: heap {:.1}, files {:.1}), cpu {} ms (+{} ms in children)",
                    step,
                    s.rss_kb as f64 / 1024.0,
                    s.anon_kb as f64 / 1024.0,
                    s.file_kb as f64 / 1024.0,
                    s.hwm_kb as f64 / 1024.0,
                    b.peak_anon_kb as f64 / 1024.0,
                    b.peak_file_kb as f64 / 1024.0,
                    s.cpu_ms,
                    s.child_ms
                );
            }
            "codec" => codec(&b, &step),
            "sleep" => std::thread::sleep(Duration::from_secs_f64(rest.parse().unwrap_or(1.0))),
            "idle" => {
                let secs: f64 = rest.parse().unwrap_or(10.0);
                b.settle(Duration::from_secs(2), Duration::from_secs(10));
                let s0 = b.stat();
                let n0 = b.events.len();
                b.settle(Duration::from_secs_f64(secs), Duration::from_secs_f64(secs));
                let s1 = b.stat();
                println!(
                    "{:<34} cpu {} ms in {secs} s ({:.2}%), {} events",
                    step,
                    s1.cpu_ms - s0.cpu_ms,
                    (s1.cpu_ms - s0.cpu_ms) as f64 / (secs * 10.0),
                    b.events.len() - n0
                );
            }
            "commit" => {
                b.settle(Duration::from_millis(500), Duration::from_secs(5));
                let n0 = b.events.len();
                let t0 = Instant::now();
                git(
                    rest,
                    &["commit", "--allow-empty", "-q", "-m", "bench commit"],
                );
                let t_git = Instant::now();
                b.settle(Duration::from_millis(1500), Duration::from_secs(30));
                let refs = b.events[n0..]
                    .iter()
                    .find(|(_, e)| matches!(e, Event::RefsChanged { .. }));
                match refs {
                    Some((at, _)) => {
                        let at = *at;
                        let (t, _, n) = b.call(Request::Log {
                            offset: 0,
                            limit: 200,
                            compact: true,
                        });
                        println!(
                            "{:<34} {:>9.1}  RefsChanged {:.1} ms after git exited (git {:.1} ms; debounce included); first page {:.1} ms, {:.1} KB",
                            step,
                            ms(at - t0),
                            ms(at - t_git),
                            ms(t_git - t0),
                            ms(t),
                            n as f64 / 1024.0
                        )
                    }
                    None => println!("{step:<34} no RefsChanged"),
                }
            }
            "storm" => {
                let (dir, n) = rest.rsplit_once(':').expect("storm:<dir>:<n>");
                let n: usize = n.parse().unwrap();
                b.settle(Duration::from_millis(500), Duration::from_secs(5));
                let s0 = b.stat();
                let n0 = b.events.len();
                let t0 = Instant::now();
                for i in 0..n {
                    let d = format!("{dir}/pkg{}", i / 100);
                    if i % 100 == 0 {
                        std::fs::create_dir_all(&d).unwrap();
                    }
                    std::fs::write(format!("{d}/f{i}.js"), b"module.exports = 1;\n").unwrap();
                }
                let t_write = t0.elapsed();
                b.settle(Duration::from_secs(2), Duration::from_secs(120));
                let s1 = b.stat();
                let evs = b.events.len() - n0;
                let last = b.events.last().map(|(at, _)| ms(*at - t0)).unwrap_or(0.0);
                println!(
                    "{:<34} write {:.0} ms; server cpu {} ms (+{} ms git), {evs} events, last at {last:.0} ms, rss {} MB",
                    step,
                    ms(t_write),
                    s1.cpu_ms - s0.cpu_ms,
                    s1.child_ms - s0.child_ms,
                    s1.rss_kb / 1024
                );
                let s0 = b.stat();
                let t0 = Instant::now();
                std::fs::remove_dir_all(dir).unwrap();
                b.settle(Duration::from_secs(2), Duration::from_secs(120));
                let s1 = b.stat();
                println!(
                    "{:<34} remove {:.0} ms; server cpu {} ms (+{} ms git)",
                    format!("{step} (rm)"),
                    ms(t0.elapsed()),
                    s1.cpu_ms - s0.cpu_ms,
                    s1.child_ms - s0.child_ms
                );
            }
            "live" => {
                let (repo, secs) = rest.rsplit_once(':').expect("live:<repo>:<secs>");
                let secs: u64 = secs.parse().unwrap();
                live(&mut b, repo, Duration::from_secs(secs));
            }
            _ => {
                eprintln!("unknown step {step:?}");
                std::process::exit(2);
            }
        }
    }
    drop(b);
    let _ = child.wait();
}

fn codec(b: &Bench, step: &str) {
    let Some(value) = &b.last else {
        println!("{step:<34} nothing to encode");
        return;
    };
    let msg = ServerMsg::Response {
        id: 1,
        result: RpcResult::Ok {
            value: value.clone(),
        },
    };
    let n = 50;
    let mut buf = Vec::new();
    let t0 = Instant::now();
    for _ in 0..n {
        buf.clear();
        write_frame(&mut buf, &msg).unwrap();
    }
    let enc = t0.elapsed() / n;
    let t0 = Instant::now();
    for _ in 0..n {
        let _: ServerMsg = read_frame(&mut &buf[..]).unwrap().unwrap();
    }
    let dec = t0.elapsed() / n;
    let t0 = Instant::now();
    for _ in 0..n {
        let _: serde_json::Value = read_frame(&mut &buf[..]).unwrap().unwrap();
    }
    let dec_value = t0.elapsed() / n;
    // what the app's reader did before 0.2.1: Value, then a clone of it, then typed
    let t0 = Instant::now();
    for _ in 0..n {
        let v: serde_json::Value = read_frame(&mut &buf[..]).unwrap().unwrap();
        let _: ServerMsg = serde_json::from_value(v.clone()).unwrap();
    }
    let dec_old = t0.elapsed() / n;
    // and what Tauri does with the answer: serialize it again for the webview
    let t0 = Instant::now();
    for _ in 0..n {
        let _ = serde_json::to_string(value).unwrap();
    }
    let ipc = t0.elapsed() / n;
    println!(
        "{:<34} {:.1} KB frame: encode {:.2} ms, decode typed {:.2} ms, decode to Value {:.2} ms, Value+clone+typed {:.2} ms, re-encode for IPC {:.2} ms",
        step,
        buf.len() as f64 / 1024.0,
        ms(enc),
        ms(dec),
        ms(dec_value),
        ms(dec_old),
        ms(ipc)
    );
}

fn live(b: &mut Bench, repo: &str, dur: Duration) {
    let file = format!("{repo}/bench-live.txt");
    let start = Instant::now();
    let mut next_sample = start;
    let mut next_commit = start + Duration::from_secs(5);
    let mut edits = 0u64;
    let mut commits = 0u64;
    let mut samples = Vec::new();
    let s0 = b.stat();
    while start.elapsed() < dur {
        if Instant::now() >= next_sample {
            let s = b.stat();
            samples.push((start.elapsed().as_secs(), s.rss_kb / 1024));
            next_sample += Duration::from_secs(10);
        }
        edits += 1;
        std::fs::write(&file, format!("edit {edits}\n")).unwrap();
        if Instant::now() >= next_commit {
            git(repo, &["add", "bench-live.txt"]);
            git(repo, &["commit", "-q", "-m", "live bench"]);
            commits += 1;
            next_commit += Duration::from_secs(5);
        }
        // answer what arrived like the app does
        let until = Instant::now() + Duration::from_millis(200);
        let (mut wt, mut refs) = (false, false);
        while let Some(left) = until.checked_duration_since(Instant::now()) {
            match b.rx.recv_timeout(left) {
                Ok((_, ServerMsg::Event { event })) => match event {
                    Event::WorkTreeChanged { .. } | Event::IndexChanged => wt = true,
                    Event::RefsChanged { .. } => refs = true,
                    _ => {}
                },
                Ok(_) => {}
                Err(_) => break,
            }
        }
        if wt {
            b.call(Request::Status);
        }
        if refs {
            b.call(Request::Log {
                offset: 0,
                limit: 200,
                compact: true,
            });
            b.call(Request::Refs);
        }
    }
    let s1 = b.stat();
    let list: Vec<String> = samples.iter().map(|(t, mb)| format!("{t}s:{mb}")).collect();
    println!(
        "{:<34} {edits} edits, {commits} commits; cpu {} ms (+{} ms git); rss MB {}; peak {} MB",
        format!("live:{}s", dur.as_secs()),
        s1.cpu_ms - s0.cpu_ms,
        s1.child_ms - s0.child_ms,
        list.join(" "),
        s1.hwm_kb / 1024
    );
}
