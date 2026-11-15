//! One running request loop on the server: sends requests, reads replies,
//! streams progress and cancels streaming ops.

use super::wire::{self, Header, Lines, Reply};
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The loop's stdin, shared with whoever may cancel a streaming op.
#[derive(Clone)]
pub struct Control {
    w: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    /// The request id whose streaming op may still be cancelled.
    streaming: Arc<Mutex<Option<u64>>>,
}

impl Control {
    fn write(&self, bytes: &[u8]) -> io::Result<()> {
        let mut w = lock(&self.w);
        match w.as_mut() {
            Some(w) => {
                w.write_all(bytes)?;
                w.flush()
            }
            None => Err(io::Error::from(io::ErrorKind::BrokenPipe)),
        }
    }

    /// Stops the streaming op of request `id` if it is still running.
    pub fn cancel(&self, id: u64) -> bool {
        let s = lock(&self.streaming);
        if *s == Some(id) {
            // under the lock: the runner cannot send `J` in between
            return self.write(b"C\n").is_ok();
        }
        false
    }

    pub fn streaming_id(&self) -> Option<u64> {
        *lock(&self.streaming)
    }

    /// Closes the loop's stdin: the loop exits after the current op.
    pub fn close(&self) {
        drop(lock(&self.w).take());
    }
}

pub struct Loop {
    ctl: Control,
    r: Box<dyn BufRead + Send>,
}

fn invalid(e: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, e)
}

impl Loop {
    pub fn new(w: Box<dyn Write + Send>, r: Box<dyn BufRead + Send>) -> Loop {
        Loop {
            ctl: Control {
                w: Arc::new(Mutex::new(Some(w))),
                streaming: Arc::new(Mutex::new(None)),
            },
            r,
        }
    }

    pub fn control(&self) -> Control {
        self.ctl.clone()
    }

    /// Runs one op and returns what it printed. An `Err` means the loop is
    /// gone (or spoke nonsense): the session is over.
    pub fn call(&mut self, op: &str, args: &[&[u8]], payload: &[u8]) -> io::Result<Reply> {
        debug_assert!(super::script::OPS.contains(&op), "{op} is not a plain op");
        let req = wire::request(op, args, payload).map_err(invalid)?;
        self.ctl.write(&req)?;
        match wire::read_header(&mut *self.r)? {
            Header::Done { rc, out, err } => wire::read_done(&mut *self.r, rc, out, err),
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unexpected reply {other:?}"),
            )),
        }
    }

    /// Runs a streaming op for request `id`: `progress` gets display lines as
    /// they come; `timeout` cancels it like the user would.
    pub fn stream(
        &mut self,
        id: u64,
        op: &str,
        args: &[&[u8]],
        payload: &[u8],
        timeout: Option<Duration>,
        progress: &mut dyn FnMut(String),
    ) -> io::Result<(Reply, bool)> {
        debug_assert!(
            super::script::STREAM_OPS.contains(&op),
            "{op} is not streaming"
        );
        let req = wire::request(op, args, payload).map_err(invalid)?;
        {
            let mut s = lock(&self.ctl.streaming);
            self.ctl.write(&req)?;
            *s = Some(id);
        }
        let done = Arc::new(AtomicBool::new(false));
        let timed_out = Arc::new(AtomicBool::new(false));
        if let Some(t) = timeout {
            let (ctl, done, flag) = (self.ctl.clone(), done.clone(), timed_out.clone());
            let _ = std::thread::Builder::new()
                .name("agentless-timeout".into())
                .spawn(move || {
                    let start = Instant::now();
                    while !done.load(Ordering::SeqCst) {
                        if start.elapsed() > t {
                            flag.store(ctl.cancel(id), Ordering::SeqCst);
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(250));
                    }
                });
        }
        let mut lines = Lines::default();
        let mut buf = Vec::new();
        loop {
            match wire::read_header(&mut *self.r)? {
                Header::Chunk(n) => {
                    let data = wire::read_exact_vec(&mut *self.r, n)?;
                    buf.clear();
                    lines.feed(&data, &mut buf);
                    for l in buf.drain(..) {
                        progress(l);
                    }
                }
                Header::Finished => break,
                other => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("unexpected reply {other:?}"),
                    ))
                }
            }
        }
        buf.clear();
        lines.finish(&mut buf);
        for l in buf.drain(..) {
            progress(l);
        }
        {
            let mut s = lock(&self.ctl.streaming);
            *s = None;
        }
        done.store(true, Ordering::SeqCst);
        self.ctl.write(b"J\n")?;
        match wire::read_header(&mut *self.r)? {
            Header::Done { rc, out, err } => Ok((
                wire::read_done(&mut *self.r, rc, out, err)?,
                timed_out.load(Ordering::SeqCst),
            )),
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unexpected reply {other:?}"),
            )),
        }
    }
}
