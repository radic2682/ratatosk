//! Client side of the loop's wire format (see `script.rs`): building requests
//! with safely encoded arguments, and reading length-framed replies.

use std::io::{self, BufRead, Read};

/// Longest header line accepted from the loop.
const MAX_HEADER: u64 = 256;
/// Largest single output accepted (stdout or stderr of one op).
pub const MAX_OUTPUT: usize = 512 * 1024 * 1024;

/// Encodes one argument as a line the loop decodes without interpreting it:
/// `=text` when every byte is printable ASCII other than `\`, else `%` plus
/// `printf %b` escapes (`\\` for a backslash, `\0ooo` for anything else).
/// NUL cannot be passed (a shell variable cannot hold it).
pub fn encode_arg(arg: &[u8]) -> Result<Vec<u8>, &'static str> {
    if arg.contains(&0) {
        return Err("argument contains a NUL byte");
    }
    let plain = |b: u8| (0x20..0x7f).contains(&b) && b != b'\\';
    if arg.iter().all(|&b| plain(b)) {
        let mut out = Vec::with_capacity(arg.len() + 1);
        out.push(b'=');
        out.extend_from_slice(arg);
        return Ok(out);
    }
    let mut out = Vec::with_capacity(arg.len() * 2 + 1);
    out.push(b'%');
    for &b in arg {
        match b {
            b'\\' => out.extend_from_slice(b"\\\\"),
            b if plain(b) => out.push(b),
            b => out.extend_from_slice(format!("\\0{b:03o}").as_bytes()),
        }
    }
    Ok(out)
}

/// Decodes what [`encode_arg`] produced, the way the loop's `printf %b` does.
/// Only used by tests, to check the encoding round-trips.
#[cfg(test)]
pub fn decode_arg(line: &[u8]) -> Option<Vec<u8>> {
    match line.first()? {
        b'=' => Some(line[1..].to_vec()),
        b'%' => {
            let s = &line[1..];
            let mut out = Vec::new();
            let mut i = 0;
            while i < s.len() {
                if s[i] == b'\\' {
                    match s.get(i + 1)? {
                        b'\\' => {
                            out.push(b'\\');
                            i += 2;
                        }
                        b'0' => {
                            let mut v: u32 = 0;
                            let mut j = i + 2;
                            while j < s.len() && j < i + 5 && (b'0'..=b'7').contains(&s[j]) {
                                v = v * 8 + (s[j] - b'0') as u32;
                                j += 1;
                            }
                            out.push(v as u8);
                            i = j;
                        }
                        _ => return None,
                    }
                } else {
                    out.push(s[i]);
                    i += 1;
                }
            }
            Some(out)
        }
        _ => None,
    }
}

/// One complete request, ready to be written to the loop's stdin.
pub fn request(op: &str, args: &[&[u8]], payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    if op.is_empty() || !op.bytes().all(|b| b.is_ascii_lowercase()) {
        return Err("bad opcode");
    }
    let mut out = format!("Q {op} {} {}\n", args.len(), payload.len()).into_bytes();
    for a in args {
        out.extend_from_slice(&encode_arg(a)?);
        out.push(b'\n');
    }
    out.extend_from_slice(payload);
    Ok(out)
}

/// What one op printed, and how it exited.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reply {
    pub rc: i32,
    pub out: Vec<u8>,
    pub err: Vec<u8>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        self.rc == 0
    }

    /// stderr, or stdout when stderr is empty, trimmed.
    pub fn message(&self) -> String {
        let pick = if self.err.iter().any(|b| !b.is_ascii_whitespace()) {
            &self.err
        } else {
            &self.out
        };
        String::from_utf8_lossy(pick).trim().to_string()
    }

    /// The `<rc> <len>` records of a multi-part op.
    pub fn parts(&self) -> Vec<Part> {
        parse_parts(&self.out)
    }
}

/// One record of a multi-part output.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Part {
    pub rc: i32,
    pub data: Vec<u8>,
}

impl Part {
    pub fn ok(&self) -> bool {
        self.rc == 0
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.data).trim().to_string()
    }
}

pub fn parse_parts(mut data: &[u8]) -> Vec<Part> {
    let mut out = Vec::new();
    while !data.is_empty() {
        let Some(nl) = data.iter().position(|&b| b == b'\n') else {
            break;
        };
        let head = String::from_utf8_lossy(&data[..nl]);
        let mut f = head.split_whitespace();
        let (Some(rc), Some(len)) = (
            f.next().and_then(|s| s.parse::<i32>().ok()),
            f.next().and_then(|s| s.parse::<usize>().ok()),
        ) else {
            break;
        };
        let body = &data[nl + 1..];
        let take = len.min(body.len());
        out.push(Part {
            rc,
            data: body[..take].to_vec(),
        });
        data = &body[take..];
    }
    out
}

/// A header line the loop sent.
#[derive(Debug, PartialEq, Eq)]
pub enum Header {
    /// `R`/`E <rc> <out> <err>`.
    Done { rc: i32, out: usize, err: usize },
    /// `P <n>`: a progress chunk follows.
    Chunk(usize),
    /// `D`: the streaming command has finished; send `J`.
    Finished,
}

fn bad(what: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what.into())
}

pub fn read_header(r: &mut dyn BufRead) -> io::Result<Header> {
    let mut line = Vec::new();
    let n = r.take(MAX_HEADER).read_until(b'\n', &mut line)?;
    if n == 0 {
        return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
    }
    if line.last() != Some(&b'\n') {
        return Err(bad("loop header too long or cut off"));
    }
    let s = String::from_utf8_lossy(&line);
    let f: Vec<&str> = s.split_whitespace().collect();
    let num = |i: usize| -> io::Result<usize> {
        f.get(i)
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&v| v <= MAX_OUTPUT)
            .ok_or_else(|| bad(format!("bad loop header: {}", s.trim())))
    };
    match f.first().copied() {
        Some("R" | "E") if f.len() == 4 => Ok(Header::Done {
            rc: f[1]
                .parse()
                .map_err(|_| bad(format!("bad loop header: {}", s.trim())))?,
            out: num(2)?,
            err: num(3)?,
        }),
        Some("P") if f.len() == 2 => Ok(Header::Chunk(num(1)?)),
        Some("D") if f.len() == 1 => Ok(Header::Finished),
        _ => Err(bad(format!("unexpected loop output: {}", s.trim()))),
    }
}

pub fn read_exact_vec(r: &mut dyn BufRead, n: usize) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

/// The body of a `Done` header.
pub fn read_done(r: &mut dyn BufRead, rc: i32, out: usize, err: usize) -> io::Result<Reply> {
    Ok(Reply {
        rc,
        out: read_exact_vec(r, out)?,
        err: read_exact_vec(r, err)?,
    })
}

/// Turns progress bytes into display lines: git redraws meters with `\r`,
/// so only the last state of each line is kept.
#[derive(Default)]
pub struct Lines {
    pending: Vec<u8>,
}

impl Lines {
    pub fn feed(&mut self, data: &[u8], out: &mut Vec<String>) {
        self.pending.extend_from_slice(data);
        while let Some(i) = self.pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=i).collect();
            push_last_state(&line[..line.len() - 1], out);
        }
        // a meter mid-redraw: show where it is now, keep it for the next chunk
        if let Some(i) = self.pending.iter().rposition(|&b| b == b'\r') {
            let state: Vec<u8> = self.pending[..i].to_vec();
            self.pending.drain(..=i);
            push_last_state(&state, out);
        }
    }

    pub fn finish(&mut self, out: &mut Vec<String>) {
        let rest = std::mem::take(&mut self.pending);
        push_last_state(&rest, out);
    }
}

fn push_last_state(line: &[u8], out: &mut Vec<String>) {
    let last = line
        .split(|&b| b == b'\r')
        .rfind(|s| s.iter().any(|b| !b.is_ascii_whitespace()));
    if let Some(s) = last {
        out.push(String::from_utf8_lossy(s).trim_end().to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_args_stay_readable() {
        assert_eq!(encode_arg(b"main").unwrap(), b"=main");
        assert_eq!(encode_arg(b"a b/c.txt").unwrap(), b"=a b/c.txt");
        assert_eq!(encode_arg(b"").unwrap(), b"=");
    }

    #[test]
    fn everything_else_is_escaped_and_round_trips() {
        let nasty: &[&[u8]] = &[
            b"$(rm -rf ~)",
            b"`id`",
            b"a\nb",
            b"line\n",
            b"\n\n",
            b"tab\there",
            b"back\\slash",
            b"\\0101",
            b"\\c stop",
            b"%b",
            b"=lead",
            b"-rf",
            b"--upload-pack=touch /tmp/x",
            b"'single' \"double\"",
            b"\r\n",
            "한글 파일.txt".as_bytes(),
            b"\xff\xfe broken utf8",
            b"; ls; # ",
            b"$HOME ${IFS} $((1+1))",
            b"*?[a-z]",
        ];
        for a in nasty {
            let enc = encode_arg(a).unwrap();
            assert!(!enc.contains(&b'\n'), "{a:?}");
            assert!(!enc.contains(&b'\r'), "{a:?}");
            assert!(enc.iter().all(|&b| (0x20..0x7f).contains(&b)), "{a:?}");
            assert_eq!(decode_arg(&enc).unwrap(), *a, "{a:?}");
        }
        assert!(encode_arg(b"a\0b").is_err());
    }

    #[test]
    fn random_bytes_round_trip() {
        let mut x: u64 = 0x2545_f491_4f6c_dd1d;
        for _ in 0..2000 {
            let len = (x % 40) as usize;
            let mut a = Vec::with_capacity(len);
            for _ in 0..len {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                let b = (x % 255) as u8 + 1; // never NUL
                a.push(b);
            }
            x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let enc = encode_arg(&a).unwrap();
            assert!(!enc.contains(&b'\n'));
            assert_eq!(decode_arg(&enc).unwrap(), a);
        }
    }

    #[test]
    fn requests_have_a_fixed_header() {
        let r = request("add", &[b"/r", b":(literal)a\nb"], b"").unwrap();
        assert_eq!(r, b"Q add 2 0\n=/r\n%:(literal)a\\0012b\n".to_vec());
        let r = request("apply", &[], b"patch\n").unwrap();
        assert_eq!(r, b"Q apply 0 6\npatch\n".to_vec());
        assert!(request("rm -rf", &[], b"").is_err());
        assert!(request("Add", &[], b"").is_err());
        assert!(request("", &[], b"").is_err());
    }

    #[test]
    fn replies_and_parts_parse() {
        let mut r: &[u8] = b"R 0 5 3\nhelloerrP 4\nabcdD\nE 1 0 0\n";
        let h = read_header(&mut r).unwrap();
        assert_eq!(
            h,
            Header::Done {
                rc: 0,
                out: 5,
                err: 3
            }
        );
        let rep = read_done(&mut r, 0, 5, 3).unwrap();
        assert_eq!(rep.out, b"hello");
        assert_eq!(rep.message(), "err");
        assert_eq!(read_header(&mut r).unwrap(), Header::Chunk(4));
        assert_eq!(read_exact_vec(&mut r, 4).unwrap(), b"abcd");
        assert_eq!(read_header(&mut r).unwrap(), Header::Finished);
        assert!(matches!(
            read_header(&mut r).unwrap(),
            Header::Done { rc: 1, .. }
        ));
        assert!(read_header(&mut r).is_err());
        let mut junk: &[u8] = b"hello there\n";
        assert!(read_header(&mut junk).is_err());
        let mut huge: &[u8] = b"R 0 99999999999 0\n";
        assert!(read_header(&mut huge).is_err());

        // padded wc output (BSD) and a body that contains newlines and headers
        let parts = parse_parts(b"0 6\nR 0 1\n128      0\n1 2\nok");
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0].data, b"R 0 1\n");
        assert_eq!(parts[1].rc, 128);
        assert!(parts[1].data.is_empty());
        assert_eq!(parts[2].text(), "ok");
    }

    #[test]
    fn progress_keeps_the_last_meter_state() {
        let mut l = Lines::default();
        let mut out = Vec::new();
        l.feed(b"Counting: 1%\rCounting: 50%\r", &mut out);
        assert_eq!(out, vec!["Counting: 50%"]);
        out.clear();
        l.feed(b"Counting: 100%, done.\nTotal 3\n", &mut out);
        assert_eq!(out, vec!["Counting: 100%, done.", "Total 3"]);
        out.clear();
        l.feed(b"tail", &mut out);
        assert!(out.is_empty());
        l.finish(&mut out);
        assert_eq!(out, vec!["tail"]);
    }
}
