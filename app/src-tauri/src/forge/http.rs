//! HTTP to a forge's REST API: auth headers, timeouts, size cap, pagination over `Link`
//! headers, rate limits and one retry for passing gateway errors. Requests run in Rust, never in
//! the webview, and the token stays here.

use super::{ErrCode, ForgeError, ForgeKind};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION};
use reqwest::{Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::sync::OnceLock;
use std::time::Duration;

/// Bodies larger than this are refused (a PR list page is far smaller).
const MAX_BODY: usize = 8 * 1024 * 1024;
/// Items per page and the most pages a list reads.
pub const PER_PAGE: usize = 50;
pub const MAX_PAGES: usize = 4;
/// A rate limit that resets within this many seconds is waited out once.
const SHORT_WAIT: u64 = 2;

/// One shared client: rustls with the OS trust store (company CAs work), system proxy,
/// timeouts, and redirects only within the same origin (a token never follows a redirect to
/// another host).
pub fn client() -> Result<reqwest::Client, ForgeError> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // Fails only when another thread installed one first, which is fine.
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let c = reqwest::Client::builder()
        .user_agent(concat!("Ratatosk/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let first = attempt.previous().first().cloned();
            if attempt.previous().len() >= 5 {
                attempt.stop()
            } else if first.is_some_and(|f| same_origin(&f, attempt.url())) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|e| ForgeError::new(ErrCode::Network, e.to_string()))?;
    Ok(CLIENT.get_or_init(|| c).clone())
}

pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// The REST root for a forge account's web address.
pub fn api_base(kind: ForgeKind, base_url: &str) -> Result<Url, ForgeError> {
    let base = base_url.trim_end_matches('/');
    let s = match kind {
        ForgeKind::Github => {
            if super::remote::base_host(base).as_deref() == Some("github.com") {
                "https://api.github.com".to_string()
            } else {
                format!("{base}/api/v3")
            }
        }
        ForgeKind::Gitlab => format!("{base}/api/v4"),
        ForgeKind::Gitea => format!("{base}/api/v1"),
    };
    Url::parse(&s).map_err(|_| ForgeError::invalid_url())
}

pub struct Api {
    pub kind: ForgeKind,
    base: Url,
    token: String,
    client: reqwest::Client,
}

/// A JSON page plus the next page's URL from `Link`.
struct Page<T> {
    body: T,
    next: Option<Url>,
}

impl Api {
    pub fn new(kind: ForgeKind, base_url: &str, token: String) -> Result<Api, ForgeError> {
        Ok(Api {
            kind,
            base: api_base(kind, base_url)?,
            token,
            client: client()?,
        })
    }

    /// `path` starts with `/` and is appended to the API root (`/repos/o/r/pulls`).
    fn url(&self, path: &str, query: &[(&str, String)]) -> Result<Url, ForgeError> {
        let root = self.base.as_str().trim_end_matches('/');
        let mut url =
            Url::parse(&format!("{root}{path}")).map_err(|_| ForgeError::invalid_url())?;
        if !query.is_empty() {
            let mut q = url.query_pairs_mut();
            for (k, v) in query {
                q.append_pair(k, v);
            }
        }
        Ok(url)
    }

    fn headers(&self) -> HeaderMap {
        let mut h = HeaderMap::new();
        let secret = |s: String| {
            let mut v = HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static(""));
            v.set_sensitive(true);
            v
        };
        match self.kind {
            ForgeKind::Github => {
                h.insert(AUTHORIZATION, secret(format!("Bearer {}", self.token)));
                h.insert(
                    ACCEPT,
                    HeaderValue::from_static("application/vnd.github+json"),
                );
                h.insert(
                    HeaderName::from_static("x-github-api-version"),
                    HeaderValue::from_static("2022-11-28"),
                );
            }
            ForgeKind::Gitlab => {
                h.insert(
                    HeaderName::from_static("private-token"),
                    secret(self.token.clone()),
                );
                h.insert(ACCEPT, HeaderValue::from_static("application/json"));
            }
            ForgeKind::Gitea => {
                h.insert(AUTHORIZATION, secret(format!("token {}", self.token)));
                h.insert(ACCEPT, HeaderValue::from_static("application/json"));
            }
        }
        h
    }

    async fn send<B: Serialize>(
        &self,
        method: Method,
        url: Url,
        body: Option<&B>,
    ) -> Result<(StatusCode, HeaderMap, Vec<u8>), ForgeError> {
        let mut waited = false;
        let mut retried = false;
        loop {
            let mut req = self
                .client
                .request(method.clone(), url.clone())
                .headers(self.headers());
            if let Some(b) = body {
                req = req.json(b);
            }
            let resp = req.send().await.map_err(|e| self.net_error(e))?;
            let status = resp.status();
            let headers = resp.headers().clone();
            log::debug!("forge {:?} {} -> {}", self.kind, method, status.as_u16());
            if let Some(wait) = rate_limit_wait(status, &headers) {
                if wait <= SHORT_WAIT && !waited {
                    waited = true;
                    tokio::time::sleep(Duration::from_secs(wait.max(1))).await;
                    continue;
                }
                return Err(ForgeError::rate_limited(wait));
            }
            if method == Method::GET && !retried && matches!(status.as_u16(), 502..=504) {
                retried = true;
                tokio::time::sleep(Duration::from_millis(400)).await;
                continue;
            }
            let bytes = read_capped(resp).await.map_err(|e| self.net_error(e))?;
            return Ok((status, headers, bytes));
        }
    }

    fn net_error(&self, e: reqwest::Error) -> ForgeError {
        if e.is_timeout() {
            ForgeError::timeout()
        } else {
            // reqwest errors carry the URL (no token: it lives in a header), keep it as detail.
            ForgeError::network(scrub(&e.to_string(), &self.token))
        }
    }

    async fn request<T: DeserializeOwned, B: Serialize>(
        &self,
        method: Method,
        url: Url,
        body: Option<&B>,
    ) -> Result<Page<T>, ForgeError> {
        let (status, headers, bytes) = self.send(method, url, body).await?;
        if !status.is_success() {
            let detail = error_detail(&bytes).map(|d| scrub(&d, &self.token));
            return Err(ForgeError::from_status(status.as_u16(), detail));
        }
        let body: T = serde_json::from_slice(&bytes).map_err(|e| {
            ForgeError::new(ErrCode::Server, e.to_string()).with_message(tr!(
                "서버 응답을 읽지 못했습니다. 서버 주소가 맞는지 확인하세요.",
                "Couldn't read the server's answer. Check the server address."
            ))
        })?;
        let next = next_link(&headers).filter(|n| same_origin(n, &self.base));
        Ok(Page { body, next })
    }

    pub async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<T, ForgeError> {
        let url = self.url(path, query)?;
        Ok(self.request::<T, ()>(Method::GET, url, None).await?.body)
    }

    /// A plain-text answer (a `.diff`), and whether it was cut at the size cap.
    pub async fn get_text(&self, path: &str) -> Result<(String, bool), ForgeError> {
        let url = self.url(path, &[])?;
        let (status, _, bytes) = self.send::<()>(Method::GET, url, None).await?;
        if !status.is_success() {
            let detail = error_detail(&bytes).map(|d| scrub(&d, &self.token));
            return Err(ForgeError::from_status(status.as_u16(), detail));
        }
        // `read_capped` stops before the chunk that would cross the cap.
        let cut = bytes.len() > MAX_BODY - 64 * 1024;
        Ok((String::from_utf8_lossy(&bytes).into_owned(), cut))
    }

    pub async fn post<T: DeserializeOwned, B: Serialize>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, ForgeError> {
        let url = self.url(path, &[])?;
        Ok(self.request(Method::POST, url, Some(body)).await?.body)
    }

    /// Downloads an image (a profile photo). The token goes along only when `with_token` (the
    /// caller decides by origin); redirects follow the client's same-origin rule. `Ok(None)` when
    /// the body is larger than `max`; the rest is read no further.
    pub async fn get_image(
        &self,
        url: Url,
        with_token: bool,
        max: usize,
    ) -> Result<Option<Vec<u8>>, ForgeError> {
        let mut headers = if with_token {
            self.headers()
        } else {
            HeaderMap::new()
        };
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("image/png,image/jpeg,image/gif,image/webp"),
        );
        let mut resp = self
            .client
            .get(url)
            .headers(headers)
            .send()
            .await
            .map_err(|e| self.net_error(e))?;
        let status = resp.status();
        if let Some(wait) = rate_limit_wait(status, resp.headers()) {
            return Err(ForgeError::rate_limited(wait));
        }
        if !status.is_success() {
            return Err(ForgeError::from_status(status.as_u16(), None));
        }
        if resp.content_length().is_some_and(|n| n > max as u64) {
            return Ok(None);
        }
        let mut out = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| self.net_error(e))? {
            if out.len() + chunk.len() > max {
                return Ok(None);
            }
            out.extend_from_slice(&chunk);
        }
        Ok(Some(out))
    }

    /// Reads up to `MAX_PAGES` pages, following `Link: <…>; rel="next"` on the same origin.
    /// Returns the items and whether more were left.
    pub async fn get_pages<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<(Vec<T>, bool), ForgeError> {
        self.get_pages_max(path, query, MAX_PAGES).await
    }

    /// Like `get_pages` with a page limit of the caller's choice (long lists such as a user's
    /// repositories).
    pub async fn get_pages_max<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
        max_pages: usize,
    ) -> Result<(Vec<T>, bool), ForgeError> {
        let mut url = self.url(path, query)?;
        let mut out = Vec::new();
        for _ in 0..max_pages {
            let page = self.request::<Vec<T>, ()>(Method::GET, url, None).await?;
            out.extend(page.body);
            match page.next {
                Some(n) => url = n,
                None => return Ok((out, false)),
            }
        }
        Ok((out, true))
    }
}

async fn read_capped(mut resp: reqwest::Response) -> Result<Vec<u8>, reqwest::Error> {
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if out.len() + chunk.len() > MAX_BODY {
            break;
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Seconds until the limit resets when the response says "rate limited".
fn rate_limit_wait(status: StatusCode, h: &HeaderMap) -> Option<u64> {
    let num = |name: &str| {
        h.get(name)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok())
    };
    let remaining_zero = h
        .get("x-ratelimit-remaining")
        .or_else(|| h.get("ratelimit-remaining"))
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.trim() == "0");
    let limited = status == StatusCode::TOO_MANY_REQUESTS
        || (status == StatusCode::FORBIDDEN && (remaining_zero || h.contains_key("retry-after")));
    if !limited {
        return None;
    }
    if let Some(s) = num("retry-after") {
        return Some(s);
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Some(reset) = num("x-ratelimit-reset").or_else(|| num("ratelimit-reset")) {
        // An epoch time (GitHub, GitLab) or, from some proxies, seconds.
        return Some(if reset > 1_000_000_000 {
            reset.saturating_sub(now)
        } else {
            reset
        });
    }
    Some(60)
}

/// `Link: <https://…&page=2>; rel="next", <…>; rel="last"`
fn next_link(h: &HeaderMap) -> Option<Url> {
    let link = h.get("link")?.to_str().ok()?;
    for part in link.split(',') {
        let mut bits = part.split(';');
        let target = bits.next()?.trim();
        let is_next = bits.any(|b| {
            let b = b.trim().replace(' ', "");
            b == "rel=\"next\"" || b == "rel=next"
        });
        if is_next {
            let u = target.strip_prefix('<')?.strip_suffix('>')?;
            return Url::parse(u).ok();
        }
    }
    None
}

/// The server's own error text (`message` / `error` / GitLab's `message` object), shortened.
fn error_detail(bytes: &[u8]) -> Option<String> {
    let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let msg = match (&v["message"], &v["error"]) {
        (serde_json::Value::String(s), _) => s.clone(),
        (serde_json::Value::Null, serde_json::Value::String(s)) => s.clone(),
        (m @ (serde_json::Value::Object(_) | serde_json::Value::Array(_)), _) => m.to_string(),
        _ => return None,
    };
    let mut msg = msg;
    if let Some(errors) = v.get("errors").filter(|e| e.is_array()) {
        msg.push_str(&format!(" {errors}"));
    }
    Some(msg.chars().take(500).collect())
}

/// Never let a token reach the UI or the log, even if a server echoes it.
pub fn scrub(s: &str, token: &str) -> String {
    if token.len() >= 4 {
        s.replace(token, "***")
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_roots() {
        let a = |k, b| api_base(k, b).unwrap().to_string();
        assert_eq!(
            a(ForgeKind::Github, "https://github.com"),
            "https://api.github.com/"
        );
        assert_eq!(
            a(ForgeKind::Github, "https://ghe.example.com/"),
            "https://ghe.example.com/api/v3"
        );
        assert_eq!(
            a(ForgeKind::Gitlab, "https://git.example.com/gitlab"),
            "https://git.example.com/gitlab/api/v4"
        );
        assert_eq!(
            a(ForgeKind::Gitea, "https://forge.example.org"),
            "https://forge.example.org/api/v1"
        );
    }

    #[test]
    fn parses_link_header() {
        let mut h = HeaderMap::new();
        h.insert(
            "link",
            HeaderValue::from_static(
                "<https://api.example.com/x?page=1>; rel=\"prev\", <https://api.example.com/x?page=3>; rel=\"next\"",
            ),
        );
        assert_eq!(
            next_link(&h).unwrap().as_str(),
            "https://api.example.com/x?page=3"
        );
        assert!(next_link(&HeaderMap::new()).is_none());
    }

    #[test]
    fn rate_limits() {
        let mut h = HeaderMap::new();
        h.insert("retry-after", HeaderValue::from_static("7"));
        assert_eq!(rate_limit_wait(StatusCode::TOO_MANY_REQUESTS, &h), Some(7));
        let mut h = HeaderMap::new();
        h.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        h.insert("x-ratelimit-reset", HeaderValue::from_static("30"));
        assert_eq!(rate_limit_wait(StatusCode::FORBIDDEN, &h), Some(30));
        assert_eq!(
            rate_limit_wait(StatusCode::FORBIDDEN, &HeaderMap::new()),
            None
        );
        assert_eq!(rate_limit_wait(StatusCode::OK, &h), None);
    }

    #[test]
    fn scrubs_tokens() {
        assert_eq!(scrub("bad token abcd1234", "abcd1234"), "bad token ***");
        assert_eq!(
            error_detail(br#"{"message":"Validation Failed","errors":[{"code":"custom"}]}"#)
                .unwrap(),
            "Validation Failed [{\"code\":\"custom\"}]"
        );
        assert_eq!(
            error_detail(br#"{"error":"insufficient_scope"}"#).unwrap(),
            "insufficient_scope"
        );
        assert_eq!(
            error_detail(br#"{"message":{"base":["is invalid"]}}"#).unwrap(),
            "{\"base\":[\"is invalid\"]}"
        );
    }
}
