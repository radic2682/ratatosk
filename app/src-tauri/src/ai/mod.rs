//! Commit messages written by a language model. Opt-in: nothing here touches the network until
//! the user picks a provider in 설정 → AI and presses 메시지 만들기 (and agreed once to what is
//! sent where). Never automatic.
//!
//! Providers: Anthropic's Messages API (raw HTTP, `anthropic-version: 2026-10-21`) and any
//! OpenAI-compatible `/chat/completions` endpoint, local ones included (Ollama, LM Studio, vLLM),
//! so closed networks can use a model on their own LAN.
//!
//! The UI builds the prompt (staged diff, file list, recent commit summaries; see
//! `app/src/ai/prompt.ts`); this module only checks its size, sends it to the configured
//! endpoint and streams the answer back as `ratatosk://ai` events. The API key lives only in the
//! OS credential store (service `ratatosk-ai`), bound to the provider and the endpoint's origin, so
//! changing the endpoint asks for the key again and a key never goes to a host it wasn't entered
//! for. Keys are never logged, never sent to the webview and scrubbed from error text.
//!
//! Bridge commands: `ai_settings`, `ai_save`, `ai_set_key`, `ai_acknowledge`, `ai_test`,
//! `ai_generate`, `ai_cancel` (see docs/spec.md, AI commit messages).

pub mod sse;

use crate::forge::store::{LegacyFallback, SecretStore, ServiceKeyring};
use crate::forge::{lock, plain_http_allowed};
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Credential store service for provider keys.
pub const KEYRING_SERVICE: &str = "ratatosk-ai";
/// The service name before the app was renamed from Strata; keys there move on first use.
pub const LEGACY_KEYRING_SERVICE: &str = "strata-ai";
/// Settings file in the app config folder (no key inside).
pub const CONFIG_FILE: &str = "ai.json";
/// The Anthropic API version this client speaks.
pub const ANTHROPIC_VERSION: &str = "2026-10-21";
pub const ANTHROPIC_BASE: &str = "https://api.anthropic.com";
/// Fast and cheap; the user can pick another in 설정 → AI.
pub const DEFAULT_ANTHROPIC_MODEL: &str = "claude-haiku-5-5";
/// Models offered for Anthropic, fastest first.
pub const ANTHROPIC_MODELS: [&str; 3] =
    ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];
/// Prompt size limits (the UI caps the diff at about 60 KB).
const MAX_SYSTEM: usize = 8 * 1024;
const MAX_PROMPT: usize = 100 * 1024;
/// An answer longer than this is cut (a commit message is far shorter).
const MAX_ANSWER: usize = 16 * 1024;
/// Error bodies read at most.
const MAX_ERROR_BODY: usize = 64 * 1024;
/// No byte from the server for this long ends the request (local models can be slow to start).
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
/// A whole request, connect to last token.
const TOTAL_TIMEOUT: Duration = Duration::from_secs(240);
/// Server-side refusal fallback for the models that support it (see the claude-api skill).
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";

// ───────────── types ─────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    /// Off (the default): no request is ever made.
    #[default]
    None,
    Anthropic,
    /// Any OpenAI-compatible `/chat/completions` endpoint (OpenAI, Ollama, LM Studio, vLLM…).
    Openai,
}

impl Provider {
    fn id(self) -> &'static str {
        match self {
            Provider::None => "none",
            Provider::Anthropic => "anthropic",
            Provider::Openai => "openai",
        }
    }
}

/// Saved to `ai.json`. Holds no secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    #[serde(default)]
    pub provider: Provider,
    #[serde(default)]
    pub model: String,
    /// What the user typed; empty = the provider's default (Anthropic only).
    #[serde(default)]
    pub base_url: String,
    /// Ask before every request. The first request to an endpoint always asks.
    #[serde(default)]
    pub confirm: bool,
    /// `provider endpoint` the user agreed to send staged changes to.
    #[serde(default)]
    pub acknowledged: Option<String>,
}

/// What the UI sees.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    pub provider: Provider,
    pub model: String,
    pub base_url: String,
    pub confirm: bool,
    /// The endpoint requests go to (normalized), or empty when not usable yet.
    pub endpoint: String,
    pub has_key: bool,
    /// A request would ask first (never agreed, endpoint changed, or `confirm`).
    pub needs_ack: bool,
    /// Ready to send: provider, endpoint, model and (for Anthropic) a key.
    pub ready: bool,
    pub default_model: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrCode {
    NotConfigured,
    Consent,
    Auth,
    Forbidden,
    NotFound,
    RateLimited,
    Overloaded,
    Network,
    Timeout,
    Invalid,
    TooLarge,
    Refused,
    Server,
    Storage,
    Cancelled,
}

/// What an AI command rejects with: a short sentence for the UI, the server's own text under
/// 자세히 (key scrubbed), and seconds to wait when rate limited.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiError {
    pub code: ErrCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<u64>,
}

impl std::fmt::Display for AiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl AiError {
    pub fn new(code: ErrCode, detail: impl Into<String>) -> AiError {
        let message = match code {
            ErrCode::NotConfigured => tr!(
                "AI 제공자가 설정되지 않았습니다. 설정의 AI에서 고르세요.",
                "No AI provider is set up. Pick one in Settings, AI."
            ),
            ErrCode::Consent => tr!("보내기 전에 확인이 필요합니다.", "Confirm before sending."),
            ErrCode::Auth => tr!(
                "API 키가 맞지 않습니다. 설정의 AI에서 키를 확인하세요.",
                "The API key was refused. Check it in Settings, AI."
            ),
            ErrCode::Forbidden => tr!(
                "이 키로는 쓸 수 없습니다. 키의 권한을 확인하세요.",
                "This key isn't allowed to do that. Check its permissions."
            ),
            ErrCode::NotFound => tr!(
                "주소나 모델을 찾지 못했습니다. 엔드포인트와 모델 이름을 확인하세요.",
                "The endpoint or model wasn't found. Check both in Settings, AI."
            ),
            ErrCode::RateLimited => tr!(
                "요청이 너무 많아 잠시 막혔습니다. 잠시 뒤에 다시 시도하세요.",
                "Rate limited. Try again in a moment."
            ),
            ErrCode::Overloaded => tr!(
                "AI 서버가 바쁩니다. 잠시 뒤에 다시 시도하세요.",
                "The AI server is busy. Try again in a moment."
            ),
            ErrCode::Network => tr!(
                "AI 서버에 연결하지 못했습니다. 주소와 네트워크를 확인하세요.",
                "Couldn't reach the AI server. Check the address and the network."
            ),
            ErrCode::Timeout => tr!(
                "AI 서버가 제때 답하지 않았습니다. 다시 시도하세요.",
                "The AI server didn't answer in time. Try again."
            ),
            ErrCode::Invalid => tr!(
                "AI 서버가 요청을 거절했습니다. 자세히를 열어 이유를 확인하세요.",
                "The AI server refused the request. Open Details to see why."
            ),
            ErrCode::TooLarge => tr!(
                "보낼 내용이 너무 큽니다. 스테이징한 파일을 줄이세요.",
                "Too much to send. Stage fewer files."
            ),
            ErrCode::Refused => tr!(
                "모델이 이 요청에 답하지 않았습니다. 직접 메시지를 쓰세요.",
                "The model declined this request. Write the message yourself."
            ),
            ErrCode::Server => tr!(
                "AI 서버에서 오류가 났습니다. 잠시 뒤에 다시 시도하세요.",
                "The AI server had an error. Try again later."
            ),
            ErrCode::Storage => tr!(
                "운영체제의 자격 증명 저장소를 쓰지 못했습니다. 키는 파일에 저장하지 않습니다.",
                "Couldn't use the system credential store. Keys are never saved to a file."
            ),
            ErrCode::Cancelled => tr!("멈췄습니다.", "Stopped."),
        };
        let detail = detail.into();
        AiError {
            code,
            message: message.into(),
            detail: (!detail.is_empty()).then_some(detail),
            retry_after: None,
        }
    }
    fn with_message(mut self, m: &str) -> AiError {
        self.message = m.into();
        self
    }
    fn invalid_url() -> AiError {
        AiError::new(ErrCode::Invalid, "").with_message(tr!(
            "엔드포인트 주소가 올바르지 않습니다. https://로 시작하는 주소를 넣으세요. 내부망 서버라면 http://도 됩니다.",
            "The endpoint isn't valid. Enter an https:// address (http:// works for local and private-network servers)."
        ))
    }
    fn storage(e: impl std::fmt::Display) -> AiError {
        AiError::new(ErrCode::Storage, e.to_string())
    }
    /// From an HTTP status and the server's error text (already scrubbed).
    pub fn from_status(status: u16, detail: Option<String>, retry_after: Option<u64>) -> AiError {
        let code = match status {
            401 => ErrCode::Auth,
            403 => ErrCode::Forbidden,
            404 => ErrCode::NotFound,
            413 => ErrCode::TooLarge,
            429 => ErrCode::RateLimited,
            503 | 529 => ErrCode::Overloaded,
            300..=499 => ErrCode::Invalid,
            _ => ErrCode::Server,
        };
        let detail = match detail {
            Some(d) => format!("HTTP {status}: {d}"),
            None => format!("HTTP {status}"),
        };
        let mut e = AiError::new(code, detail);
        if code == ErrCode::RateLimited {
            e.retry_after = Some(retry_after.unwrap_or(30));
        }
        e
    }
}

/// Never let a key reach the UI or the log, even if a server echoes it.
pub fn scrub(s: &str, key: &str) -> String {
    if key.len() >= 4 {
        s.replace(key, "***")
    } else {
        s.to_string()
    }
}

// ───────────── endpoints ─────────────

/// The base the requests go to, from what the user typed. https only, except plain http for
/// loopback and private-LAN hosts (the forge rule): local model servers rarely have
/// certificates, and a key never crosses the internet in clear text.
pub fn normalize_endpoint(provider: Provider, input: &str) -> Result<String, AiError> {
    let mut s = input.trim().trim_end_matches('/').to_string();
    if s.is_empty() {
        return match provider {
            Provider::Anthropic => Ok(ANTHROPIC_BASE.into()),
            _ => Err(AiError::invalid_url()),
        };
    }
    if !s.contains("://") {
        s = format!("https://{s}");
    }
    let url = Url::parse(&s).map_err(|_| AiError::invalid_url())?;
    let host = url
        .host_str()
        .ok_or_else(AiError::invalid_url)?
        .to_ascii_lowercase();
    match url.scheme() {
        "https" => {}
        "http" if plain_http_allowed(&host) => {}
        _ => return Err(AiError::invalid_url()),
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(AiError::invalid_url());
    }
    let mut out = format!("{}://{}", url.scheme(), url.host_str().unwrap_or(&host));
    if let Some(p) = url.port() {
        out.push_str(&format!(":{p}"));
    }
    let path = url.path().trim_matches('/');
    // People paste the full request URL; keep the base.
    let path = match provider {
        Provider::Anthropic => path
            .strip_suffix("v1/messages")
            .or_else(|| path.strip_suffix("v1"))
            .unwrap_or(path),
        _ => path.strip_suffix("chat/completions").unwrap_or(path),
    }
    .trim_matches('/');
    if !path.is_empty() {
        out.push('/');
        out.push_str(path);
    }
    Ok(out)
}

/// Origin of an endpoint, for binding keys and consent to it.
fn origin(endpoint: &str) -> String {
    Url::parse(endpoint)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_else(|_| endpoint.to_string())
}

/// Credential store user name: provider + origin. A key entered for one server is never used
/// for another.
pub fn key_id(provider: Provider, endpoint: &str) -> String {
    format!("{}@{}", provider.id(), origin(endpoint))
}

/// What consent covers: provider and full endpoint.
fn ack_id(provider: Provider, endpoint: &str) -> String {
    format!("{} {}", provider.id(), endpoint)
}

// ───────────── HTTP ─────────────

/// One client for AI requests: rustls with the OS trust store (company CAs work), system proxy,
/// no redirects (a key never follows one), connect timeout; overall time is bounded per request.
fn client() -> Result<reqwest::Client, AiError> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let c = reqwest::Client::builder()
        .user_agent(concat!("Ratatosk/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AiError::new(ErrCode::Network, e.to_string()))?;
    Ok(CLIENT.get_or_init(|| c).clone())
}

/// What to send. The UI writes both texts; see `app/src/ai/prompt.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub system: String,
    pub prompt: String,
}

/// A resolved request target.
#[derive(Debug, Clone)]
pub struct Target {
    pub provider: Provider,
    pub endpoint: String,
    pub model: String,
    pub key: Option<String>,
}

fn secret_header(v: &str) -> HeaderValue {
    let mut h = HeaderValue::from_str(v).unwrap_or_else(|_| HeaderValue::from_static(""));
    h.set_sensitive(true);
    h
}

fn model_is_current_anthropic(model: &str) -> bool {
    ANTHROPIC_MODELS.contains(&model)
}

fn request_parts(t: &Target, p: &Prompt) -> (String, HeaderMap, serde_json::Value) {
    let mut h = HeaderMap::new();
    h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    match t.provider {
        Provider::Anthropic => {
            if let Some(k) = &t.key {
                h.insert("x-api-key", secret_header(k));
            }
            h.insert(
                "anthropic-version",
                HeaderValue::from_static(ANTHROPIC_VERSION),
            );
            let mut body = serde_json::json!({
                "model": t.model,
                "max_tokens": 4096,
                "stream": true,
                "system": p.system,
                "messages": [{ "role": "user", "content": p.prompt }],
            });
            if model_is_current_anthropic(&t.model) {
                // A commit message is a small job: low effort keeps it fast and cheap.
                body["output_config"] = serde_json::json!({ "effort": "low" });
            }
            // Opus and Sonnet can decline on safety grounds; let the API retry on a fallback
            // model instead of failing (only on Anthropic's own endpoint).
            if (t.model == "claude-opus-5-5" || t.model == "claude-sonnet-5-5")
                && t.endpoint == ANTHROPIC_BASE
            {
                h.insert("anthropic-beta", HeaderValue::from_static(FALLBACK_BETA));
                body["fallbacks"] = serde_json::json!("default");
            }
            (format!("{}/v1/messages", t.endpoint), h, body)
        }
        _ => {
            if let Some(k) = t.key.as_deref().filter(|k| !k.is_empty()) {
                h.insert(AUTHORIZATION, secret_header(&format!("Bearer {k}")));
            }
            let body = serde_json::json!({
                "model": t.model,
                "stream": true,
                "messages": [
                    { "role": "system", "content": p.system },
                    { "role": "user", "content": p.prompt },
                ],
            });
            (format!("{}/chat/completions", t.endpoint), h, body)
        }
    }
}

/// The server's error text from an error body (`error.message`, `message`, `error`).
fn error_detail(bytes: &[u8]) -> Option<String> {
    let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let msg = v["error"]["message"]
        .as_str()
        .or_else(|| v["message"].as_str())
        .or_else(|| v["error"].as_str())
        .or_else(|| v["detail"].as_str())?;
    Some(msg.chars().take(500).collect())
}

fn retry_after(h: &HeaderMap) -> Option<u64> {
    h.get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|s| s.ceil().max(1.0) as u64)
}

async fn next_chunk(resp: &mut reqwest::Response, key: &str) -> Result<Option<Vec<u8>>, AiError> {
    match tokio::time::timeout(IDLE_TIMEOUT, resp.chunk()).await {
        Err(_) => Err(AiError::new(ErrCode::Timeout, "")),
        Ok(Err(e)) => Err(net_error(e, key)),
        Ok(Ok(c)) => Ok(c.map(|b| b.to_vec())),
    }
}

fn net_error(e: reqwest::Error, key: &str) -> AiError {
    if e.is_timeout() {
        AiError::new(ErrCode::Timeout, "")
    } else {
        AiError::new(ErrCode::Network, scrub(&e.to_string(), key))
    }
}

/// Folds stream events into text. `on_delta` gets each new piece.
struct Collector<'a> {
    text: String,
    on_delta: &'a mut (dyn FnMut(&str) + Send),
    done: bool,
}

impl Collector<'_> {
    fn add(&mut self, s: &str) {
        if s.is_empty() || self.done {
            return;
        }
        let room = MAX_ANSWER.saturating_sub(self.text.len());
        let piece: String = if s.len() > room {
            self.done = true;
            let mut end = room;
            while end > 0 && !s.is_char_boundary(end) {
                end -= 1;
            }
            s[..end].to_string()
        } else {
            s.to_string()
        };
        if !piece.is_empty() {
            self.text.push_str(&piece);
            (self.on_delta)(&piece);
        }
    }
}

/// One Anthropic stream event. Returns `true` when the message ended.
fn anthropic_event(ev: &sse::Event, c: &mut Collector<'_>, key: &str) -> Result<bool, AiError> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&ev.data) else {
        return Ok(false);
    };
    let kind = v["type"].as_str().or(ev.name.as_deref()).unwrap_or("");
    match kind {
        "content_block_delta" if v["delta"]["type"] == "text_delta" => {
            c.add(v["delta"]["text"].as_str().unwrap_or(""));
        }
        "message_delta" => {
            if v["delta"]["stop_reason"] == "refusal" {
                let why = v["delta"]["stop_details"]["explanation"]
                    .as_str()
                    .or_else(|| v["stop_details"]["explanation"].as_str())
                    .unwrap_or("");
                return Err(AiError::new(ErrCode::Refused, scrub(why, key)));
            }
        }
        "message_stop" => return Ok(true),
        "error" => {
            let t = v["error"]["type"].as_str().unwrap_or("");
            let msg = scrub(v["error"]["message"].as_str().unwrap_or(t), key);
            let code = match t {
                "overloaded_error" => ErrCode::Overloaded,
                "rate_limit_error" => ErrCode::RateLimited,
                "authentication_error" => ErrCode::Auth,
                "permission_error" => ErrCode::Forbidden,
                "not_found_error" => ErrCode::NotFound,
                "request_too_large" => ErrCode::TooLarge,
                "invalid_request_error" => ErrCode::Invalid,
                _ => ErrCode::Server,
            };
            let mut e = AiError::new(code, msg);
            if code == ErrCode::RateLimited {
                e.retry_after = Some(30);
            }
            return Err(e);
        }
        _ => {}
    }
    Ok(false)
}

/// One OpenAI-compatible stream event. Returns `true` at `[DONE]`.
fn openai_event(ev: &sse::Event, c: &mut Collector<'_>, key: &str) -> Result<bool, AiError> {
    let data = ev.data.trim();
    if data == "[DONE]" {
        return Ok(true);
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(data) else {
        return Ok(false);
    };
    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
        let msg = err["message"].as_str().or(err.as_str()).unwrap_or("error");
        return Err(AiError::new(ErrCode::Server, scrub(msg, key)));
    }
    if let Some(s) = v["choices"][0]["delta"]["content"].as_str() {
        c.add(s);
    }
    if v["choices"][0]["finish_reason"] == "content_filter" {
        return Err(AiError::new(ErrCode::Refused, ""));
    }
    Ok(false)
}

/// A non-streaming answer (servers that ignore `stream`).
fn whole_answer(provider: Provider, bytes: &[u8], c: &mut Collector<'_>) -> Result<(), AiError> {
    let v: serde_json::Value = serde_json::from_slice(bytes).map_err(|e| {
        AiError::new(ErrCode::Server, e.to_string()).with_message(tr!(
            "AI 서버의 답을 읽지 못했습니다. 엔드포인트가 맞는지 확인하세요.",
            "Couldn't read the AI server's answer. Check the endpoint."
        ))
    })?;
    match provider {
        Provider::Anthropic => {
            if v["stop_reason"] == "refusal" {
                return Err(AiError::new(ErrCode::Refused, ""));
            }
            for b in v["content"].as_array().into_iter().flatten() {
                if b["type"] == "text" {
                    c.add(b["text"].as_str().unwrap_or(""));
                }
            }
        }
        _ => c.add(v["choices"][0]["message"]["content"].as_str().unwrap_or("")),
    }
    Ok(())
}

/// Sends the prompt and streams the answer. `on_delta` gets text as it arrives; the result is
/// the whole text. Time-bounded; cancel by dropping (aborting) the future.
pub async fn generate(
    t: &Target,
    p: &Prompt,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<String, AiError> {
    match tokio::time::timeout(TOTAL_TIMEOUT, generate_inner(t, p, on_delta)).await {
        Ok(r) => r,
        Err(_) => Err(AiError::new(ErrCode::Timeout, "")),
    }
}

async fn generate_inner(
    t: &Target,
    p: &Prompt,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<String, AiError> {
    if p.system.len() > MAX_SYSTEM || p.prompt.len() > MAX_PROMPT {
        return Err(AiError::new(ErrCode::TooLarge, ""));
    }
    let key = t.key.clone().unwrap_or_default();
    let (url, headers, body) = request_parts(t, p);
    let url = Url::parse(&url).map_err(|_| AiError::invalid_url())?;
    let mut resp = client()?
        .post(url)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| net_error(e, &key))?;
    let status = resp.status();
    log::info!("ai: {} request -> {}", t.provider.id(), status.as_u16());
    if !status.is_success() {
        let wait = retry_after(resp.headers());
        let mut bytes = Vec::new();
        while let Some(c) = next_chunk(&mut resp, &key).await? {
            bytes.extend_from_slice(&c);
            if bytes.len() > MAX_ERROR_BODY {
                break;
            }
        }
        let detail = error_detail(&bytes).map(|d| scrub(&d, &key));
        return Err(AiError::from_status(status.as_u16(), detail, wait));
    }
    let streaming = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream"));
    let mut collector = Collector {
        text: String::new(),
        on_delta,
        done: false,
    };
    if !streaming {
        let mut bytes = Vec::new();
        while let Some(c) = next_chunk(&mut resp, &key).await? {
            bytes.extend_from_slice(&c);
            if bytes.len() > MAX_PROMPT * 4 {
                break;
            }
        }
        whole_answer(t.provider, &bytes, &mut collector)?;
        return Ok(collector.text);
    }
    let mut parser = sse::Parser::default();
    'read: while let Some(chunk) = next_chunk(&mut resp, &key).await? {
        for ev in parser.push(&chunk) {
            let end = match t.provider {
                Provider::Anthropic => anthropic_event(&ev, &mut collector, &key)?,
                _ => openai_event(&ev, &mut collector, &key)?,
            };
            if end || collector.done {
                break 'read;
            }
        }
    }
    Ok(collector.text)
}

// ───────────── core (no Tauri; tests drive it directly) ─────────────

pub struct AiCore {
    path: Option<PathBuf>,
    config: Mutex<Option<AiConfig>>,
    secrets: Arc<dyn SecretStore>,
}

fn load_config(path: &Path) -> AiConfig {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log::warn!("ai settings file unreadable, ignoring it: {e}");
            AiConfig::default()
        }),
        Err(_) => AiConfig::default(),
    }
}

fn save_config(path: &Path, c: &AiConfig) -> Result<(), AiError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(AiError::storage)?;
    }
    let body = serde_json::to_vec_pretty(c).map_err(AiError::storage)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body).map_err(AiError::storage)?;
    std::fs::rename(&tmp, path).map_err(AiError::storage)
}

/// Input to `save`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    pub provider: Provider,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub confirm: bool,
}

impl AiCore {
    pub fn new(path: Option<PathBuf>, secrets: Arc<dyn SecretStore>) -> AiCore {
        AiCore {
            path,
            config: Mutex::new(None),
            secrets,
        }
    }

    pub fn config(&self) -> AiConfig {
        lock(&self.config)
            .get_or_insert_with(|| self.path.as_deref().map(load_config).unwrap_or_default())
            .clone()
    }

    fn store(&self, c: AiConfig) -> Result<(), AiError> {
        if let Some(p) = &self.path {
            save_config(p, &c)?;
        }
        *lock(&self.config) = Some(c);
        Ok(())
    }

    fn endpoint_of(c: &AiConfig) -> Option<String> {
        if c.provider == Provider::None {
            return None;
        }
        normalize_endpoint(c.provider, &c.base_url).ok()
    }

    fn key_for(&self, c: &AiConfig) -> Result<Option<String>, AiError> {
        let Some(ep) = Self::endpoint_of(c) else {
            return Ok(None);
        };
        self.secrets
            .get(&key_id(c.provider, &ep))
            .map_err(|e| AiError::storage(e.detail.unwrap_or(e.message)))
    }

    pub fn settings(&self) -> AiSettings {
        let c = self.config();
        let endpoint = Self::endpoint_of(&c).unwrap_or_default();
        let has_key = self
            .key_for(&c)
            .ok()
            .flatten()
            .is_some_and(|k| !k.is_empty());
        let model = if c.model.is_empty() && c.provider == Provider::Anthropic {
            DEFAULT_ANTHROPIC_MODEL.to_string()
        } else {
            c.model.clone()
        };
        let ready = !endpoint.is_empty()
            && !model.trim().is_empty()
            && (has_key || c.provider == Provider::Openai);
        let needs_ack =
            c.confirm || c.acknowledged.as_deref() != Some(&ack_id(c.provider, &endpoint));
        AiSettings {
            provider: c.provider,
            model,
            base_url: c.base_url.clone(),
            confirm: c.confirm,
            endpoint,
            has_key,
            needs_ack,
            ready,
            default_model: match c.provider {
                Provider::Anthropic => DEFAULT_ANTHROPIC_MODEL.into(),
                _ => String::new(),
            },
            models: match c.provider {
                Provider::Anthropic => ANTHROPIC_MODELS.iter().map(|s| s.to_string()).collect(),
                _ => Vec::new(),
            },
        }
    }

    pub fn save(&self, input: SaveInput) -> Result<AiSettings, AiError> {
        let mut c = self.config();
        // An empty endpoint is fine to store (the provider was just picked); it is not ready.
        if input.provider != Provider::None && !input.base_url.trim().is_empty() {
            normalize_endpoint(input.provider, &input.base_url)?;
        }
        let model = input.model.trim();
        if model.len() > 200
            || model
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
        {
            return Err(AiError::new(ErrCode::Invalid, "").with_message(tr!(
                "모델 이름이 올바르지 않습니다.",
                "The model name isn't valid."
            )));
        }
        c.provider = input.provider;
        c.model = model.to_string();
        c.base_url = input.base_url.trim().to_string();
        c.confirm = input.confirm;
        self.store(c)?;
        Ok(self.settings())
    }

    /// Stores (or with an empty key, deletes) the key for the current provider and endpoint.
    pub fn set_key(&self, key: &str) -> Result<AiSettings, AiError> {
        let c = self.config();
        let ep = Self::endpoint_of(&c).ok_or_else(|| AiError::new(ErrCode::NotConfigured, ""))?;
        let id = key_id(c.provider, &ep);
        let key = key.trim();
        if key.len() > 4096 || key.chars().any(|ch| ch.is_control()) {
            return Err(AiError::new(ErrCode::Invalid, "")
                .with_message(tr!("키가 올바르지 않습니다.", "The key isn't valid.")));
        }
        let r = if key.is_empty() {
            self.secrets.delete(&id)
        } else {
            self.secrets.set(&id, key)
        };
        r.map_err(|e| AiError::storage(e.detail.unwrap_or(e.message)))?;
        Ok(self.settings())
    }

    /// The user agreed to send staged changes to the current endpoint.
    pub fn acknowledge(&self) -> Result<AiSettings, AiError> {
        let mut c = self.config();
        let ep = Self::endpoint_of(&c).ok_or_else(|| AiError::new(ErrCode::NotConfigured, ""))?;
        c.acknowledged = Some(ack_id(c.provider, &ep));
        self.store(c)?;
        Ok(self.settings())
    }

    /// Where a request would go, refusing when it isn't set up or agreed to. `test` skips the
    /// consent check (the test sends no repository data).
    pub fn target(&self, test: bool) -> Result<Target, AiError> {
        let c = self.config();
        let s = self.settings();
        if c.provider == Provider::None || s.endpoint.is_empty() {
            return Err(AiError::new(ErrCode::NotConfigured, ""));
        }
        let key = self.key_for(&c)?;
        if c.provider == Provider::Anthropic && key.as_deref().is_none_or(str::is_empty) {
            return Err(AiError::new(ErrCode::NotConfigured, "").with_message(tr!(
                "API 키가 없습니다. 설정의 AI에서 키를 넣으세요.",
                "No API key. Enter one in Settings, AI."
            )));
        }
        if s.model.trim().is_empty() {
            return Err(AiError::new(ErrCode::NotConfigured, "")
                .with_message(tr!("모델 이름을 넣으세요.", "Enter a model name.")));
        }
        if !test && c.acknowledged.as_deref() != Some(&ack_id(c.provider, &s.endpoint)) {
            return Err(AiError::new(ErrCode::Consent, ""));
        }
        Ok(Target {
            provider: c.provider,
            endpoint: s.endpoint,
            model: s.model,
            key,
        })
    }
}

// ───────────── Tauri commands ─────────────

/// Managed state: the core (built on first use) and running requests by id.
#[derive(Default)]
pub struct AiState {
    core: Mutex<Option<Arc<AiCore>>>,
    running: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
}

impl AiState {
    fn core<R: Runtime>(&self, app: &AppHandle<R>) -> Arc<AiCore> {
        lock(&self.core)
            .get_or_insert_with(|| {
                let path = app
                    .path()
                    .app_config_dir()
                    .ok()
                    .map(|d| d.join(CONFIG_FILE));
                Arc::new(AiCore::new(
                    path,
                    Arc::new(LegacyFallback {
                        current: ServiceKeyring(KEYRING_SERVICE),
                        legacy: ServiceKeyring(LEGACY_KEYRING_SERVICE),
                    }),
                ))
            })
            .clone()
    }
}

/// `ratatosk://ai`: a piece of the answer for a running request.
pub const EV_AI: &str = "ratatosk://ai";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AiDelta<'a> {
    request_id: &'a str,
    delta: &'a str,
}

type Res<T> = Result<T, AiError>;

#[tauri::command]
pub async fn ai_settings<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AiState>,
) -> Res<AiSettings> {
    let core = state.core(&app);
    tauri::async_runtime::spawn_blocking(move || core.settings())
        .await
        .map_err(AiError::storage)
}

#[tauri::command]
pub async fn ai_save<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AiState>,
    provider: Provider,
    model: String,
    base_url: String,
    confirm: bool,
) -> Res<AiSettings> {
    let core = state.core(&app);
    tauri::async_runtime::spawn_blocking(move || {
        core.save(SaveInput {
            provider,
            model,
            base_url,
            confirm,
        })
    })
    .await
    .map_err(AiError::storage)?
}

/// Stores the key in the OS credential store; an empty key deletes it.
#[tauri::command]
pub async fn ai_set_key<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AiState>,
    key: String,
) -> Res<AiSettings> {
    let core = state.core(&app);
    tauri::async_runtime::spawn_blocking(move || core.set_key(&key))
        .await
        .map_err(AiError::storage)?
}

#[tauri::command]
pub async fn ai_acknowledge<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AiState>,
) -> Res<AiSettings> {
    let core = state.core(&app);
    tauri::async_runtime::spawn_blocking(move || core.acknowledge())
        .await
        .map_err(AiError::storage)?
}

/// A tiny request with no repository data, to check endpoint, model and key.
#[tauri::command]
pub async fn ai_test<R: Runtime>(app: AppHandle<R>, state: State<'_, AiState>) -> Res<String> {
    let core = state.core(&app);
    let target = tauri::async_runtime::spawn_blocking(move || core.target(true))
        .await
        .map_err(AiError::storage)??;
    let p = Prompt {
        system: "You check that an API connection works.".into(),
        prompt: "Reply with the single word OK.".into(),
    };
    let text = generate(&target, &p, &mut |_| {}).await?;
    Ok(text.trim().chars().take(60).collect())
}

/// Sends the prompt; pieces arrive as `ratatosk://ai` events, the whole text is the result.
#[tauri::command]
pub async fn ai_generate<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AiState>,
    request_id: String,
    system: String,
    prompt: String,
) -> Res<String> {
    let core = state.core(&app);
    let target = tauri::async_runtime::spawn_blocking(move || core.target(false))
        .await
        .map_err(AiError::storage)??;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let id = request_id.clone();
    let emitter = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let p = Prompt { system, prompt };
        let mut on = |d: &str| {
            let _ = emitter.emit(
                EV_AI,
                AiDelta {
                    request_id: &id,
                    delta: d,
                },
            );
        };
        let r = generate(&target, &p, &mut on).await;
        let _ = tx.send(r);
    });
    lock(&state.running).insert(request_id.clone(), task);
    let out = rx
        .await
        .unwrap_or_else(|_| Err(AiError::new(ErrCode::Cancelled, "")));
    lock(&state.running).remove(&request_id);
    out
}

#[tauri::command]
pub async fn ai_cancel(state: State<'_, AiState>, request_id: String) -> Res<()> {
    if let Some(task) = lock(&state.running).remove(&request_id) {
        task.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests;
