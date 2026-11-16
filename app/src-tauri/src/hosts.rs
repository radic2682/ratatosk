//! `~/.ssh/config` host list and free-form target parsing.

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct HostEntry {
    pub alias: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
}

/// The user's profile dir: `%USERPROFILE%` on Windows, `$HOME` on macOS/Linux
/// (what ssh itself uses), else the OS's answer (`dirs`).
pub fn home_dir() -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
}

pub fn ssh_dir() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".ssh"))
}

/// Reads `~/.ssh/config` (and its Includes). Missing file → empty list.
pub fn list_hosts() -> Vec<HostEntry> {
    let Some(dir) = ssh_dir() else {
        return Vec::new();
    };
    let mut parser = Parser {
        ssh_dir: dir.clone(),
        hosts: Vec::new(),
        seen_files: HashSet::new(),
    };
    parser.parse_file(&dir.join("config"), 0);
    parser.finish()
}

/// Parses config text as if it were `~/.ssh/config` living in `ssh_dir`.
pub fn parse_config(text: &str, ssh_dir: &Path) -> Vec<HostEntry> {
    let mut parser = Parser {
        ssh_dir: ssh_dir.to_path_buf(),
        hosts: Vec::new(),
        seen_files: HashSet::new(),
    };
    parser.parse_text(text, 0);
    parser.finish()
}

struct Parser {
    ssh_dir: PathBuf,
    /// Every concrete alias in file order (duplicates merged in `finish`).
    hosts: Vec<HostEntry>,
    seen_files: HashSet<PathBuf>,
}

const MAX_INCLUDE_DEPTH: u32 = 16;

impl Parser {
    fn parse_file(&mut self, path: &Path, depth: u32) {
        if depth > MAX_INCLUDE_DEPTH {
            return;
        }
        let key = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        if !self.seen_files.insert(key) {
            return;
        }
        if let Ok(bytes) = std::fs::read(path) {
            let text = String::from_utf8_lossy(&bytes);
            self.parse_text(&text, depth);
        }
    }

    fn parse_text(&mut self, text: &str, depth: u32) {
        // Indexes into `self.hosts` that the current Host block applies to.
        let mut current: Vec<usize> = Vec::new();
        for raw in text.lines() {
            let line = raw.trim().trim_start_matches('\u{feff}');
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (key, rest) = split_keyword(line);
            let args = split_args(rest);
            match key.to_ascii_lowercase().as_str() {
                "host" => {
                    current.clear();
                    for pat in &args {
                        if is_concrete(pat) {
                            self.hosts.push(HostEntry {
                                alias: pat.clone(),
                                ..Default::default()
                            });
                            current.push(self.hosts.len() - 1);
                        }
                    }
                }
                "match" => current.clear(),
                "include" => {
                    for pat in &args {
                        for file in self.expand_include(pat) {
                            self.parse_file(&file, depth + 1);
                        }
                    }
                }
                "hostname" => self.set(&current, &args, |h, v| set_first(&mut h.hostname, v)),
                "user" => self.set(&current, &args, |h, v| set_first(&mut h.user, v)),
                "port" => self.set(&current, &args, |h, v| {
                    if h.port.is_none() {
                        h.port = v.parse().ok();
                    }
                }),
                "proxyjump" => {
                    let joined = args.join(",");
                    self.set(&current, &[joined], |h, v| set_first(&mut h.proxy_jump, v))
                }
                _ => {}
            }
        }
    }

    fn set(&mut self, current: &[usize], args: &[String], f: impl Fn(&mut HostEntry, &str)) {
        let Some(v) = args.first() else { return };
        if v.is_empty() {
            return;
        }
        for &i in current {
            f(&mut self.hosts[i], v);
        }
    }

    fn expand_include(&self, pat: &str) -> Vec<PathBuf> {
        let expanded = expand_tilde(pat);
        let path = PathBuf::from(&expanded);
        let path = if path.is_absolute() {
            path
        } else {
            self.ssh_dir.join(path)
        };
        let Some(name) = path.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            return Vec::new();
        };
        if !name.contains('*') && !name.contains('?') {
            return vec![path];
        }
        // Wildcards are supported in the last path component only.
        let Some(parent) = path.parent() else {
            return Vec::new();
        };
        let mut files: Vec<PathBuf> = std::fs::read_dir(parent)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .filter(|e| glob_match(&name, &e.file_name().to_string_lossy()))
            .map(|e| e.path())
            .collect();
        files.sort();
        files
    }

    fn finish(self) -> Vec<HostEntry> {
        // ssh uses the first value seen for each option; merge duplicate aliases the same way.
        let mut out: Vec<HostEntry> = Vec::new();
        for h in self.hosts {
            if let Some(existing) = out.iter_mut().find(|e| e.alias == h.alias) {
                if existing.hostname.is_none() {
                    existing.hostname = h.hostname;
                }
                if existing.user.is_none() {
                    existing.user = h.user;
                }
                if existing.port.is_none() {
                    existing.port = h.port;
                }
                if existing.proxy_jump.is_none() {
                    existing.proxy_jump = h.proxy_jump;
                }
            } else {
                out.push(h);
            }
        }
        out
    }
}

fn set_first(slot: &mut Option<String>, v: &str) {
    if slot.is_none() {
        *slot = Some(v.to_string());
    }
}

/// A Host pattern that names one host ssh will actually accept as a
/// destination: no wildcards or negation, and none of the characters
/// OpenSSH rejects in a hostname ("hostname contains invalid characters"),
/// e.g. spaces in a quoted `Host "my box"`.
fn is_concrete(pat: &str) -> bool {
    !pat.is_empty()
        && !pat.starts_with('!')
        && !pat.starts_with('-')
        && !pat
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "*?'`\"$\\;&<>|(){}".contains(c))
}

/// Splits `Keyword args` or `Keyword=args` / `Keyword = args`.
fn split_keyword(line: &str) -> (&str, &str) {
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let key = &line[..end];
    let mut rest = line[end..].trim_start();
    if let Some(r) = rest.strip_prefix('=') {
        rest = r.trim_start();
    }
    (key, rest)
}

/// Whitespace-separated arguments; double quotes group, a trailing `#…` comment is dropped.
fn split_args(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut has_token = false;
    for c in s.chars() {
        match c {
            '"' => {
                in_quote = !in_quote;
                has_token = true;
            }
            '#' if !in_quote && !has_token => break,
            c if c.is_whitespace() && !in_quote => {
                if has_token {
                    out.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            c => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        out.push(cur);
    }
    out
}

fn expand_tilde(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        if let Some(h) = home_dir() {
            return h.join(rest).to_string_lossy().into_owned();
        }
    }
    p.to_string()
}

/// `*` and `?` glob on a single name (case-insensitive on Windows).
fn glob_match(pat: &str, name: &str) -> bool {
    let (p, n): (Vec<char>, Vec<char>) = if cfg!(windows) {
        (
            pat.to_lowercase().chars().collect(),
            name.to_lowercase().chars().collect(),
        )
    } else {
        (pat.chars().collect(), name.chars().collect())
    };
    let (mut pi, mut ni) = (0usize, 0usize);
    let (mut star, mut mark) = (None::<usize>, 0usize);
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ni;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ni = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// What to hand to ssh for a connect target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshTarget {
    /// `alias`, `host` or `user@host` — passed as ssh's destination.
    pub destination: String,
    /// From a free-form `user@host:port`.
    pub port: Option<u16>,
}

/// Accepts an ssh config alias, `host`, `user@host`, `user@host:port`,
/// `[v6addr]:port` or `user@[v6addr]:port`.
/// Aliases from `~/.ssh/config`, as `list_hosts` shows them.
pub fn alias_names() -> Vec<String> {
    list_hosts().into_iter().map(|h| h.alias).collect()
}

/// A target picked from the host list is passed to ssh untouched (aliases
/// may contain spaces or `:`); anything else is parsed as `user@host[:port]`.
pub fn resolve_target(target: &str, aliases: &[String]) -> Result<SshTarget, String> {
    let t = target.trim();
    if !t.is_empty()
        && !t.starts_with('-')
        && !t.chars().any(|c| c.is_control())
        && aliases.iter().any(|a| a == t)
    {
        return Ok(SshTarget {
            destination: t.to_string(),
            port: None,
        });
    }
    parse_target(t)
}

/// Characters a free-form target may contain. Keeps shell metacharacters
/// out, since a `ProxyCommand … %h` in the user's config may put the host
/// into a local shell command (CVE-2023-51385 territory).
fn allowed_target_char(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(c, '.' | '_' | '-' | '@' | ':' | '[' | ']' | '%')
        || (!c.is_ascii() && c.is_alphanumeric())
}

pub fn parse_target(target: &str) -> Result<SshTarget, String> {
    let t = target.trim();
    if t.is_empty() {
        return Err(tr!("서버 주소를 입력하세요.", "Enter a server address.").into());
    }
    if t.starts_with('-') || !t.chars().all(allowed_target_char) {
        return Err(bad_target(t));
    }
    let (user, hostport) = match t.rsplit_once('@') {
        Some((u, h)) => {
            if u.is_empty() || h.is_empty() {
                return Err(bad_target(t));
            }
            (Some(u), h)
        }
        None => (None, t),
    };
    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        // [v6]:port or [v6]
        let Some((addr, after)) = rest.split_once(']') else {
            return Err(bad_target(t));
        };
        let port = match after {
            "" => None,
            p => Some(parse_port(p.strip_prefix(':').unwrap_or("x"), t)?),
        };
        (addr.to_string(), port)
    } else if hostport.matches(':').count() == 1 {
        let (h, p) = hostport.split_once(':').unwrap_or((hostport, ""));
        (h.to_string(), Some(parse_port(p, t)?))
    } else {
        // No colon, or a bare IPv6 address without brackets.
        (hostport.to_string(), None)
    };
    if host.is_empty() {
        return Err(bad_target(t));
    }
    let destination = match user {
        Some(u) => format!("{u}@{host}"),
        None => host,
    };
    Ok(SshTarget { destination, port })
}

fn bad_target(t: &str) -> String {
    format!(
        "{}\n\n{t}",
        tr!(
            "서버 주소가 올바르지 않습니다. user@host:port 형식으로 입력하세요.",
            "The server address isn't valid. Use the form user@host:port."
        )
    )
}

fn parse_port(p: &str, whole: &str) -> Result<u16, String> {
    match p.parse::<u16>() {
        Ok(n) if n > 0 => Ok(n),
        _ => Err(format!(
            "{}

{whole}",
            tr!(
                "포트 번호가 올바르지 않습니다. 1부터 65535 사이의 숫자로 입력하세요.",
                "The port number isn't valid. Use a number from 1 to 65535."
            )
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("ratatosk-hosts-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn basic_hosts_and_wildcards() {
        let cfg = "\
# comment
Host gitbox
    HostName 10.0.0.5
    Port 2201
    User git

Host *.corp !bad web?
    User nobody

Host *
    ServerAliveInterval 30
";
        let hosts = parse_config(cfg, Path::new("."));
        assert_eq!(
            hosts,
            vec![HostEntry {
                alias: "gitbox".into(),
                hostname: Some("10.0.0.5".into()),
                user: Some("git".into()),
                port: Some(2201),
                proxy_jump: None,
            }]
        );
    }

    #[test]
    fn multiple_aliases_share_settings() {
        let cfg = "Host a b\n  HostName example.com\n  User me\nHost c\n  Port 22\n";
        let hosts = parse_config(cfg, Path::new("."));
        assert_eq!(hosts.len(), 3);
        assert_eq!(hosts[0].alias, "a");
        assert_eq!(hosts[1].alias, "b");
        assert_eq!(hosts[1].hostname.as_deref(), Some("example.com"));
        assert_eq!(hosts[1].user.as_deref(), Some("me"));
        assert_eq!(hosts[2].port, Some(22));
        assert_eq!(hosts[2].hostname, None);
    }

    #[test]
    fn quoted_values_equals_syntax_and_comments() {
        let cfg = "Host \"quoted\" \"two words\" plain git:2222 bad;name\nHostName=\"my host.local\"\nUser = bob # trailing\nProxyJump jump1,jump2\nPORT 2200\n";
        let hosts = parse_config(cfg, Path::new("."));
        // ssh refuses destinations with spaces or shell characters, so those are left out.
        let aliases: Vec<_> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, vec!["quoted", "plain", "git:2222"]);
        assert_eq!(hosts[0].hostname.as_deref(), Some("my host.local"));
        assert_eq!(hosts[0].user.as_deref(), Some("bob"));
        assert_eq!(hosts[0].proxy_jump.as_deref(), Some("jump1,jump2"));
        assert_eq!(hosts[2].port, Some(2200));
    }

    #[test]
    fn first_value_wins_and_match_ends_block() {
        let cfg = "Host x\n User first\n User second\nMatch host y\n User other\nHost x\n HostName later\n User third\n";
        let hosts = parse_config(cfg, Path::new("."));
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].user.as_deref(), Some("first"));
        assert_eq!(hosts[0].hostname.as_deref(), Some("later"));
    }

    #[test]
    fn include_relative_glob_and_cycles() {
        let dir = tmpdir("inc");
        std::fs::create_dir_all(dir.join("conf.d")).unwrap();
        std::fs::write(
            dir.join("conf.d").join("10-work.conf"),
            "Host work\n HostName w.example\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("conf.d").join("20-home.conf"),
            "Host home\n User me\n",
        )
        .unwrap();
        std::fs::write(dir.join("conf.d").join("ignored.txt"), "Host nope\n").unwrap();
        std::fs::write(dir.join("loop"), "Include loop\nHost looped\n").unwrap();
        let cfg = "Include conf.d/*.conf\nInclude loop\nInclude missing-file\nHost main\n";
        let hosts = parse_config(cfg, &dir);
        let aliases: Vec<_> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, vec!["work", "home", "looped", "main"]);
        assert_eq!(hosts[0].hostname.as_deref(), Some("w.example"));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn include_absolute_path() {
        let dir = tmpdir("abs");
        let f = dir.join("extra");
        std::fs::write(&f, "Host extra\n Port 2022\n").unwrap();
        let cfg = format!("Include \"{}\"\n", f.display());
        let hosts = parse_config(&cfg, Path::new("/nonexistent"));
        assert_eq!(hosts[0].alias, "extra");
        assert_eq!(hosts[0].port, Some(2022));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn host_entry_json_is_camel_case() {
        let h = HostEntry {
            alias: "a".into(),
            proxy_jump: Some("j".into()),
            ..Default::default()
        };
        let v = serde_json::to_value(&h).unwrap();
        assert_eq!(v, serde_json::json!({"alias": "a", "proxyJump": "j"}));
    }

    #[test]
    fn glob() {
        assert!(glob_match("*.conf", "a.conf"));
        assert!(glob_match("a?c*", "abcdef"));
        assert!(!glob_match("*.conf", "a.conf.bak"));
        assert!(glob_match("*", ""));
    }

    #[test]
    fn targets() {
        let t = |s: &str| parse_target(s).unwrap();
        assert_eq!(
            t("gitbox"),
            SshTarget {
                destination: "gitbox".into(),
                port: None
            }
        );
        assert_eq!(
            t("dev@localhost:2222"),
            SshTarget {
                destination: "dev@localhost".into(),
                port: Some(2222)
            }
        );
        assert_eq!(
            t("  host:22 "),
            SshTarget {
                destination: "host".into(),
                port: Some(22)
            }
        );
        assert_eq!(
            t("me@host"),
            SshTarget {
                destination: "me@host".into(),
                port: None
            }
        );
        assert_eq!(
            t("a@b@host:1"),
            SshTarget {
                destination: "a@b@host".into(),
                port: Some(1)
            }
        );
        assert_eq!(
            t("[::1]:2222"),
            SshTarget {
                destination: "::1".into(),
                port: Some(2222)
            }
        );
        assert_eq!(
            t("u@[fe80::1]"),
            SshTarget {
                destination: "u@fe80::1".into(),
                port: None
            }
        );
        assert_eq!(
            t("fe80::1"),
            SshTarget {
                destination: "fe80::1".into(),
                port: None
            }
        );
        for bad in [
            "",
            "  ",
            "-oProxyCommand=x",
            "host:",
            "host:0",
            "host:99999",
            "host:ab",
            "@host",
            "user@",
            "a b",
            "[::1",
            "[::1]x",
            ":22",
            "a;b",
            "h$(x)",
            "a|b",
            "a`b",
            "a'b",
            "a\"b",
            "a&b",
        ] {
            assert!(parse_target(bad).is_err(), "should reject {bad:?}");
        }
        // Non-ASCII host names are fine.
        assert!(parse_target("사용자@서버.예시").is_ok());
    }

    #[test]
    fn aliases_pass_through_untouched() {
        let aliases = vec![
            "my box".to_string(),
            "git:2222".to_string(),
            "plain".to_string(),
        ];
        let r = |t: &str| resolve_target(t, &aliases);
        assert_eq!(
            r("my box").unwrap(),
            SshTarget {
                destination: "my box".into(),
                port: None
            }
        );
        assert_eq!(
            r(" git:2222 ").unwrap(),
            SshTarget {
                destination: "git:2222".into(),
                port: None
            }
        );
        // Not an alias: parsed as before.
        assert_eq!(
            r("git:2200").unwrap(),
            SshTarget {
                destination: "git".into(),
                port: Some(2200)
            }
        );
        assert!(r("other box").is_err());
        // An alias never smuggles an option in.
        let evil = vec!["-oProxyCommand=x".to_string()];
        assert!(resolve_target("-oProxyCommand=x", &evil).is_err());
    }
}
