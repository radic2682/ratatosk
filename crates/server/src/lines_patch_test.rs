// Included in the tests of `diff.rs` and of its agentless mirror (`agentless/parse.rs`).

/// The text left after applying the selection straight to the lines of a hunk
/// that covers the whole file: what `git apply` must produce from the patch.
fn apply_selection(h: &Hunk, selected: &[u32], keep: Keep) -> String {
    let forward = keep == Keep::Forward;
    let row_kind = if forward {
        LineKind::Remove
    } else {
        LineKind::Add
    };
    let picked = |i: usize| selected.contains(&(i as u32));
    let eol = |i: usize| {
        let next = h.lines.get(i + 1);
        next.is_none_or(|l| l.kind != LineKind::NoNewline)
    };
    // run, part of the run, row, line
    type Place = (usize, usize, usize, usize);
    // where, text, ends in a newline
    let mut left: Vec<(Place, &str, bool)> = Vec::new();
    let mut i = 0;
    let mut run = 0;
    while i < h.lines.len() {
        let mut rows = Vec::new();
        let mut other = Vec::new();
        run += 1;
        while i < h.lines.len() && h.lines[i].kind != LineKind::Context {
            if h.lines[i].kind == row_kind {
                rows.push(i);
            } else if h.lines[i].kind != LineKind::NoNewline {
                other.push(i);
            }
            i += 1;
        }
        // a last line that only gained or lost its newline divides the run
        let (mut row_split, mut other_split) = (usize::MAX, usize::MAX);
        'found: for (r, &l) in rows.iter().enumerate() {
            for (o, &m) in other.iter().enumerate() {
                if h.lines[l].text == h.lines[m].text && eol(l) != eol(m) {
                    (row_split, other_split) = (r, o);
                    break 'found;
                }
            }
        }
        let part = |i: usize, split: usize| (i >= split) as usize + (i > split) as usize;
        for (r, &l) in rows.iter().enumerate() {
            if !picked(l) {
                let at = (run, part(r, row_split), r + 1, 0);
                left.push((at, &h.lines[l].text, eol(l)));
            }
        }
        for (o, &l) in other.iter().enumerate().filter(|(_, &l)| picked(l)) {
            let p = part(o, other_split);
            let gone: Vec<usize> = (0..rows.len())
                .filter(|&r| picked(rows[r]) && part(r, row_split) == p)
                .collect();
            // rows and lines count from the start of their part
            let skip = |i: usize, split: usize| match p {
                0 => i,
                1 => 0,
                _ => i - split - 1,
            };
            let depth = skip(o, other_split);
            let above = gone.iter().filter(|&&r| skip(r, row_split) <= depth);
            let row = match above.max().or(gone.first()) {
                Some(r) => r + 1,
                None if forward => usize::MAX,
                None => 0,
            };
            left.push(((run, p, row, o), &h.lines[l].text, eol(l)));
        }
        if i < h.lines.len() {
            run += 1;
            left.push(((run, 0, 0, 0), &h.lines[i].text, eol(i)));
            i += 1;
            if h.lines
                .get(i)
                .is_some_and(|l| l.kind == LineKind::NoNewline)
            {
                i += 1;
            }
        }
    }
    left.sort();
    let mut text: String = left.iter().map(|(_, t, _)| format!("{t}\n")).collect();
    if left.last().is_some_and(|&(_, _, eol)| !eol) {
        text.pop();
    }
    text
}

fn test_git(dir: &Path, args: &[&str]) -> std::process::Output {
    let out = std::process::Command::new("git")
        .args(["-c", "core.autocrlf=false", "-c", "core.safecrlf=false"])
        .args(args)
        .current_dir(dir)
        .env("LC_ALL", "C")
        .env("GIT_DIR", dir.join("no-repository"))
        .output()
        .unwrap();
    assert!(
        out.status.code().is_some_and(|c| c <= 1),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out
}

/// Every selection of lines in small files that differ at random, staged
/// (forward) and unstaged or discarded (reverse), applied by git itself.
#[test]
fn lines_patch_matches_the_selection_applied_to_the_text() {
    let dir = std::env::temp_dir().join(format!(
        "ratatosk-lines-{}-{}",
        module_path!().replace("::", "-"),
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    for d in ["old", "new", "w"] {
        std::fs::create_dir_all(dir.join(d)).unwrap();
    }
    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut rnd = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed >> 20) % n
    };
    let mut texts: Vec<(String, String)> = [
        ("a\nb\n", "A\nB\n"),
        ("a", "a\nb\n"),
        ("a", "a\nb"),
        ("a\nb", "a\n"),
        ("a\nb\n", "a"),
        ("x\na", "X\na\nb\n"),
        ("a\nb\n", "A\nB"),
        ("a\nb\nc\n", "A1\nA2\nB\nC\n"),
    ]
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .into();
    while texts.len() < 70 {
        let mut side = |letters: &[&str]| {
            let n = 1 + rnd(4) as usize;
            let mut t = (0..n)
                .map(|_| letters[rnd(letters.len() as u64) as usize])
                .collect::<Vec<_>>()
                .join("\n");
            if rnd(2) == 0 {
                t.push('\n');
            }
            t
        };
        let (old, new) = (side(&["a", "b", "c"]), side(&["a", "b", "X", "Y"]));
        if old != new {
            texts.push((old, new));
        }
    }

    for (i, (old, new)) in texts.iter().enumerate() {
        std::fs::write(dir.join(format!("old/{i}")), old).unwrap();
        std::fs::write(dir.join(format!("new/{i}")), new).unwrap();
    }
    // one git run diffs them all, one applies every patch
    let out = test_git(
        &dir,
        &["diff", "--no-index", "--no-prefix", "-U3", "old", "new"],
    );
    let all = String::from_utf8(out.stdout).unwrap();
    let mut patches: Vec<u8> = Vec::new();
    let mut expected: Vec<(String, String, String)> = Vec::new();
    for section in all
        .split_inclusive("diff --git ")
        .filter(|s| s.contains("@@"))
    {
        let section = section.strip_suffix("diff --git ").unwrap_or(section);
        let case = section.lines().next().unwrap().rsplit('/').next().unwrap();
        let (old, new) = &texts[case.parse::<usize>().unwrap()];
        let p = parse(format!("diff --git {section}").as_bytes(), None);
        assert_eq!(p.hunks.len(), 1, "{section}");
        let changed: Vec<u32> = (0..p.hunks[0].lines.len() as u32)
            .filter(|&l| {
                matches!(
                    p.hunks[0].lines[l as usize].kind,
                    LineKind::Add | LineKind::Remove
                )
            })
            .collect();
        for mask in 1u32..1 << changed.len() {
            let selected: Vec<u32> = (0..changed.len())
                .filter(|b| mask >> b & 1 == 1)
                .map(|b| changed[b])
                .collect();
            for keep in [Keep::Forward, Keep::Reverse] {
                let dirn = if keep == Keep::Forward { "f" } else { "r" };
                let name = format!("{case}-{mask}-{dirn}");
                let q = Parsed {
                    header: plain_header(&name),
                    ..parse(format!("diff --git {section}").as_bytes(), None)
                };
                let patch = lines_patch(&q, &name, 0, &selected, keep).unwrap();
                let from = if keep == Keep::Forward { old } else { new };
                std::fs::write(dir.join("w").join(&name), from).unwrap();
                let want = apply_selection(&p.hunks[0], &selected, keep);
                if mask + 1 == 1 << changed.len() {
                    let whole = if keep == Keep::Forward { new } else { old };
                    assert_eq!(&want, whole, "{name}: everything selected");
                }
                let about = String::from_utf8(patch.clone()).unwrap();
                expected.push((name, want, about));
                if keep == Keep::Reverse {
                    // applied with -R in the same run as the forward ones: swap the sides
                    patches.extend(swap_sides(&patch));
                } else {
                    patches.extend(patch);
                }
            }
        }
    }
    assert!(expected.len() > 2000, "{} selections", expected.len());
    std::fs::write(dir.join("all.patch"), &patches).unwrap();
    let out = test_git(
        &dir.join("w"),
        &["apply", "--recount", "--whitespace=nowarn", "../all.patch"],
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    for (name, want, patch) in &expected {
        let got = std::fs::read_to_string(dir.join("w").join(name)).unwrap();
        assert_eq!(&got, want, "{name}\n{patch}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The same patch with old and new exchanged (what `git apply -R` does).
fn swap_sides(patch: &[u8]) -> Vec<u8> {
    let text = String::from_utf8(patch.to_vec()).unwrap();
    let mut out = String::new();
    let mut body = false;
    for line in text.split_inclusive('\n') {
        if let Some(ranges) = line.strip_prefix("@@ -") {
            let (old, new) = ranges.trim_end_matches(" @@\n").split_once(" +").unwrap();
            out.push_str(&format!("@@ -{new} +{old} @@\n"));
            body = true;
        } else if body && line.starts_with('+') {
            out.push_str(&line.replacen('+', "-", 1));
        } else if body && line.starts_with('-') {
            out.push_str(&line.replacen('-', "+", 1));
        } else {
            out.push_str(line);
        }
    }
    out.into_bytes()
}
