//! Server-sent events, read incrementally. Chunks may split lines, events and UTF-8 sequences
//! anywhere; an event is decoded only once its blank-line terminator has arrived.

/// One event: its `event:` name (if any) and the `data:` lines joined with `\n`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub name: Option<String>,
    pub data: String,
}

#[derive(Default)]
pub struct Parser {
    buf: Vec<u8>,
    /// The previous byte was CR (its LF partner, if it comes, is dropped).
    last_cr: bool,
}

/// Events larger than this are dropped (a token delta is tiny).
const MAX_EVENT: usize = 1024 * 1024;

impl Parser {
    /// Feeds bytes; returns the events they completed.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Event> {
        // CR LF, lone CR and LF all end a line; keep only LF.
        for &b in bytes {
            match b {
                b'\r' => self.buf.push(b'\n'),
                b'\n' if self.last_cr => {}
                _ => self.buf.push(b),
            }
            self.last_cr = b == b'\r';
        }
        let mut out = Vec::new();
        while let Some(end) = self.buf.windows(2).position(|w| w == b"\n\n") {
            let raw: Vec<u8> = self.buf.drain(..end + 2).collect();
            if raw.len() <= MAX_EVENT {
                if let Some(ev) = parse(&raw) {
                    out.push(ev);
                }
            }
        }
        if self.buf.len() > MAX_EVENT {
            self.buf.clear();
        }
        out
    }
}

fn parse(raw: &[u8]) -> Option<Event> {
    let text = String::from_utf8_lossy(raw);
    let mut name = None;
    let mut data: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => name = Some(value.to_string()),
            "data" => data.push(value),
            _ => {}
        }
    }
    if data.is_empty() {
        return None;
    }
    Some(Event {
        name,
        data: data.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_anywhere() {
        let stream = "event: a\ndata: {\"x\":\"가나\"}\n\n: comment\n\ndata: one\ndata: two\n\nevent: b\r\ndata: z\r\n\r\n";
        let bytes = stream.as_bytes();
        // Every split point gives the same events, UTF-8 cut in the middle included.
        for cut in 0..bytes.len() {
            let mut p = Parser::default();
            let mut evs = p.push(&bytes[..cut]);
            evs.extend(p.push(&bytes[cut..]));
            assert_eq!(evs.len(), 3, "cut {cut}");
            assert_eq!(evs[0].name.as_deref(), Some("a"));
            assert_eq!(evs[0].data, "{\"x\":\"가나\"}");
            assert_eq!(evs[1].data, "one\ntwo");
            assert_eq!(evs[2].name.as_deref(), Some("b"));
            assert_eq!(evs[2].data, "z");
        }
        // Byte by byte.
        let mut p = Parser::default();
        let n: usize = bytes.iter().map(|b| p.push(&[*b]).len()).sum();
        assert_eq!(n, 3);
    }

    #[test]
    fn waits_for_the_blank_line() {
        let mut p = Parser::default();
        assert!(p.push(b"data: half").is_empty());
        assert!(p.push(b"\n").is_empty());
        assert_eq!(p.push(b"\n")[0].data, "half");
    }
}
