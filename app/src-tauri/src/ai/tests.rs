//! AI client tests against local mock HTTP servers in the Anthropic and OpenAI shapes. Nothing
//! here talks to a real service.

use super::*;
use crate::forge::store::MemoryStore;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone)]
struct Req {
    path: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Req {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

struct Resp {
    status: u16,
    content_type: &'static str,
    body: String,
    headers: Vec<(String, String)>,
}

fn sse(status: u16, body: &str) -> Resp {
    Resp {
        status,
        content_type: "text/event-stream",
        body: body.into(),
        headers: vec![],
    }
}

fn json(status: u16, v: serde_json::Value) -> Resp {
    Resp {
        status,
        content_type: "application/json",
        body: v.to_string(),
        headers: vec![],
    }
}

struct Mock {
    base: String,
    log: Arc<Mutex<Vec<Req>>>,
}

impl Mock {
    fn start(handler: impl Fn(&Req) -> Resp + Send + 'static) -> Mock {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log2 = log.clone();
        std::thread::spawn(move || {
            for mut rq in server.incoming_requests() {
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                let req = Req {
                    path: rq.url().to_string(),
                    headers: rq
                        .headers()
                        .iter()
                        .map(|h| (h.field.as_str().to_string(), h.value.as_str().to_string()))
                        .collect(),
                    body,
                };
                lock(&log2).push(req.clone());
                let r = handler(&req);
                let mut resp = tiny_http::Response::from_string(r.body).with_status_code(r.status);
                resp.add_header(
                    tiny_http::Header::from_bytes("Content-Type", r.content_type).unwrap(),
                );
                for (k, v) in r.headers {
                    resp.add_header(tiny_http::Header::from_bytes(k, v).unwrap());
                }
                let _ = rq.respond(resp);
            }
        });
        Mock {
            base: format!("http://127.0.0.1:{port}"),
            log,
        }
    }
    fn requests(&self) -> Vec<Req> {
        lock(&self.log).clone()
    }
}

const KEY: &str = "sk-test-secret-0123456789";

fn prompt() -> Prompt {
    Prompt {
        system: "Write a commit message.".into(),
        prompt: "Staged files:\nM src/a.rs".into(),
    }
}

fn target(provider: Provider, base: &str, model: &str) -> Target {
    Target {
        provider,
        endpoint: base.into(),
        model: model.into(),
        key: Some(KEY.into()),
    }
}

async fn run(t: &Target) -> (Result<String, AiError>, Vec<String>) {
    let mut deltas = Vec::new();
    let r = generate(t, &prompt(), &mut |d| deltas.push(d.to_string())).await;
    (r, deltas)
}

const ANTHROPIC_STREAM: &str = concat!(
    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[]}}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\"}}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
    "event: ping\ndata: {\"type\":\"ping\"}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Fix graph \"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"scroll jump\\n\\nKeep the anchor row.\"}}\n\n",
    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
    "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n",
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
);

#[tokio::test(flavor = "multi_thread")]
async fn anthropic_streams_text() {
    let m = Mock::start(|r| {
        assert_eq!(r.path, "/v1/messages");
        sse(200, ANTHROPIC_STREAM)
    });
    let (r, deltas) = run(&target(Provider::Anthropic, &m.base, "claude-haiku-5-5")).await;
    assert_eq!(r.unwrap(), "Fix graph scroll jump\n\nKeep the anchor row.");
    assert_eq!(
        deltas,
        ["Fix graph ", "scroll jump\n\nKeep the anchor row."]
    );
    let req = &m.requests()[0];
    assert_eq!(req.header("x-api-key"), Some(KEY));
    assert_eq!(req.header("anthropic-version"), Some("2026-10-21"));
    assert!(req.header("authorization").is_none());
    // Not Anthropic's own endpoint: no fallback beta.
    assert!(req.header("anthropic-beta").is_none());
    let body = req.json();
    assert_eq!(body["model"], "claude-haiku-5-5");
    assert_eq!(body["stream"], true);
    assert_eq!(body["max_tokens"], 4096);
    assert_eq!(body["system"], "Write a commit message.");
    assert_eq!(body["messages"][0]["role"], "user");
    assert_eq!(body["output_config"]["effort"], "low");
    assert!(body.get("thinking").is_none());
    assert!(body.get("temperature").is_none());
}

#[test]
fn fallback_only_on_anthropics_endpoint_for_opus_and_sonnet() {
    let p = prompt();
    let (url, h, body) = request_parts(
        &target(Provider::Anthropic, ANTHROPIC_BASE, "claude-sonnet-5-5"),
        &p,
    );
    assert_eq!(url, "https://api.anthropic.com/v1/messages");
    assert_eq!(h.get("anthropic-beta").unwrap(), FALLBACK_BETA);
    assert_eq!(body["fallbacks"], "default");
    let (_, h, body) = request_parts(
        &target(Provider::Anthropic, ANTHROPIC_BASE, "claude-haiku-5-5"),
        &p,
    );
    assert!(h.get("anthropic-beta").is_none());
    assert!(body.get("fallbacks").is_none());
    // An older model the user typed gets no effort setting (it would be refused).
    let (_, _, body) = request_parts(
        &target(Provider::Anthropic, ANTHROPIC_BASE, "claude-haiku-4-5"),
        &p,
    );
    assert!(body.get("output_config").is_none());
    // The key header is marked sensitive (kept out of debug output).
    let (_, h, _) = request_parts(
        &target(Provider::Anthropic, ANTHROPIC_BASE, "claude-haiku-5-5"),
        &p,
    );
    assert!(h.get("x-api-key").unwrap().is_sensitive());
}

#[tokio::test(flavor = "multi_thread")]
async fn openai_streams_text_and_stops_at_done() {
    let m = Mock::start(|r| {
        assert_eq!(r.path, "/v1/chat/completions");
        sse(
            200,
            concat!(
                "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\n",
                "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Add \"}}]}\n\n",
                "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"retry\"}}]}\n\n",
                "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"ignored\"}}]}\n\n",
            ),
        )
    });
    let (r, deltas) = run(&target(
        Provider::Openai,
        &format!("{}/v1", m.base),
        "llama3.2",
    ))
    .await;
    assert_eq!(r.unwrap(), "Add retry");
    assert_eq!(deltas, ["Add ", "retry"]);
    let req = &m.requests()[0];
    assert_eq!(req.header("authorization"), Some(&*format!("Bearer {KEY}")));
    let body = req.json();
    assert_eq!(body["model"], "llama3.2");
    assert_eq!(body["stream"], true);
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][1]["role"], "user");
}

#[tokio::test(flavor = "multi_thread")]
async fn openai_without_key_sends_no_auth_and_reads_whole_answers() {
    let m = Mock::start(|_| {
        json(
            200,
            serde_json::json!({"choices":[{"message":{"role":"assistant","content":"Update docs"}}]}),
        )
    });
    let mut t = target(Provider::Openai, &m.base, "qwen");
    t.key = None;
    let (r, deltas) = run(&t).await;
    assert_eq!(r.unwrap(), "Update docs");
    assert_eq!(deltas, ["Update docs"]);
    assert!(m.requests()[0].header("authorization").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn http_errors_map_to_codes_without_the_key() {
    let m = Mock::start(|r| {
        let model = r.json()["model"].as_str().unwrap().to_string();
        match model.as_str() {
            "auth" => json(
                401,
                serde_json::json!({"type":"error","error":{"type":"authentication_error","message":format!("invalid x-api-key {KEY}")}}),
            ),
            "limit" => Resp {
                headers: vec![("retry-after".into(), "7".into())],
                ..json(
                    429,
                    serde_json::json!({"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}),
                )
            },
            "busy" => json(
                529,
                serde_json::json!({"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}),
            ),
            "bad" => json(
                400,
                serde_json::json!({"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: too large"}}),
            ),
            "gone" => json(
                404,
                serde_json::json!({"error":{"message":"model 'gone' not found"}}),
            ),
            _ => json(500, serde_json::json!({"detail":"boom"})),
        }
    });
    let code = |r: Result<String, AiError>| r.unwrap_err();
    let e = code(run(&target(Provider::Anthropic, &m.base, "auth")).await.0);
    assert_eq!(e.code, ErrCode::Auth);
    let detail = e.detail.unwrap();
    assert!(detail.contains("***") && !detail.contains(KEY), "{detail}");
    let e = code(run(&target(Provider::Anthropic, &m.base, "limit")).await.0);
    assert_eq!((e.code, e.retry_after), (ErrCode::RateLimited, Some(7)));
    assert_eq!(
        code(run(&target(Provider::Anthropic, &m.base, "busy")).await.0).code,
        ErrCode::Overloaded
    );
    let e = code(run(&target(Provider::Anthropic, &m.base, "bad")).await.0);
    assert_eq!(e.code, ErrCode::Invalid);
    assert_eq!(e.detail.as_deref(), Some("HTTP 400: max_tokens: too large"));
    assert_eq!(
        code(run(&target(Provider::Openai, &m.base, "gone")).await.0).code,
        ErrCode::NotFound
    );
    let e = code(run(&target(Provider::Openai, &m.base, "other")).await.0);
    assert_eq!(
        (e.code, e.detail.as_deref()),
        (ErrCode::Server, Some("HTTP 500: boom"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_errors_and_refusals() {
    let m = Mock::start(|r| {
        match r.json()["model"].as_str().unwrap() {
        "overloaded" => sse(
            200,
            concat!(
                "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Par\"}}\n\n",
                "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
            ),
        ),
        "refusal" => sse(
            200,
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\",\"stop_details\":{\"type\":\"refusal\",\"category\":\"cyber\",\"explanation\":\"no\"}}}\n\n",
        ),
        _ => sse(200, "data: {\"error\":{\"message\":\"model crashed\"}}\n\n"),
    }
    });
    let (r, deltas) = run(&target(Provider::Anthropic, &m.base, "overloaded")).await;
    assert_eq!(r.unwrap_err().code, ErrCode::Overloaded);
    assert_eq!(deltas, ["Par"]);
    let e = run(&target(Provider::Anthropic, &m.base, "refusal"))
        .await
        .0
        .unwrap_err();
    assert_eq!(
        (e.code, e.detail.as_deref()),
        (ErrCode::Refused, Some("no"))
    );
    let e = run(&target(Provider::Openai, &m.base, "x"))
        .await
        .0
        .unwrap_err();
    assert_eq!(
        (e.code, e.detail.as_deref()),
        (ErrCode::Server, Some("model crashed"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn redirects_are_not_followed() {
    let other = Mock::start(|_| sse(200, ANTHROPIC_STREAM));
    let to = format!("{}/v1/messages", other.base);
    let m = Mock::start(move |_| Resp {
        status: 307,
        content_type: "text/plain",
        body: String::new(),
        headers: vec![("Location".into(), to.clone())],
    });
    let e = run(&target(Provider::Anthropic, &m.base, "claude-haiku-5-5"))
        .await
        .0
        .unwrap_err();
    assert_eq!(e.code, ErrCode::Invalid);
    assert!(other.requests().is_empty(), "the key followed a redirect");
}

#[tokio::test(flavor = "multi_thread")]
async fn oversized_prompts_are_refused_before_sending() {
    let m = Mock::start(|_| sse(200, ANTHROPIC_STREAM));
    let t = target(Provider::Anthropic, &m.base, "claude-haiku-5-5");
    let p = Prompt {
        system: "s".into(),
        prompt: "x".repeat(MAX_PROMPT + 1),
    };
    let e = generate(&t, &p, &mut |_| {}).await.unwrap_err();
    assert_eq!(e.code, ErrCode::TooLarge);
    assert!(m.requests().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn unreachable_servers_are_network_errors() {
    // A port nobody listens on.
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let e = run(&target(
        Provider::Openai,
        &format!("http://127.0.0.1:{port}"),
        "m",
    ))
    .await
    .0
    .unwrap_err();
    assert_eq!(e.code, ErrCode::Network);
    assert!(!e.detail.unwrap_or_default().contains(KEY));
}

#[tokio::test(flavor = "multi_thread")]
async fn aborting_a_request_stops_it() {
    // A server that accepts and never answers.
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let _keep: Vec<_> = l.incoming().take(1).collect();
        std::thread::sleep(Duration::from_secs(30));
    });
    let t = target(Provider::Openai, &format!("http://127.0.0.1:{port}"), "m");
    let task = tokio::spawn(async move { generate(&t, &prompt(), &mut |_| {}).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    task.abort();
    let r = task.await;
    assert!(r.unwrap_err().is_cancelled());
}

#[test]
fn endpoints() {
    let n = |p, s: &str| normalize_endpoint(p, s);
    assert_eq!(
        n(Provider::Anthropic, "").unwrap(),
        "https://api.anthropic.com"
    );
    assert_eq!(
        n(Provider::Anthropic, "https://api.anthropic.com/v1/messages").unwrap(),
        "https://api.anthropic.com"
    );
    assert_eq!(
        n(Provider::Anthropic, "gateway.example.com/anthropic/v1/").unwrap(),
        "https://gateway.example.com/anthropic"
    );
    assert!(n(Provider::Openai, "").is_err());
    assert_eq!(
        n(Provider::Openai, "http://localhost:11434/v1/").unwrap(),
        "http://localhost:11434/v1"
    );
    assert_eq!(
        n(
            Provider::Openai,
            "http://192.168.0.20:1234/v1/chat/completions"
        )
        .unwrap(),
        "http://192.168.0.20:1234/v1"
    );
    assert_eq!(
        n(Provider::Openai, "http://10.1.2.3:8000/v1").unwrap(),
        "http://10.1.2.3:8000/v1"
    );
    assert_eq!(
        n(Provider::Openai, "http://[::1]:8080/v1").unwrap(),
        "http://[::1]:8080/v1"
    );
    assert_eq!(
        n(Provider::Openai, "https://api.openai.com/v1").unwrap(),
        "https://api.openai.com/v1"
    );
    // Plain http to the internet, user info, queries: refused.
    assert!(n(Provider::Openai, "http://api.openai.com/v1").is_err());
    assert!(n(Provider::Openai, "http://8.8.8.8/v1").is_err());
    assert!(n(Provider::Openai, "https://user:pw@host/v1").is_err());
    assert!(n(Provider::Openai, "https://host/v1?key=1").is_err());
    assert!(n(Provider::Openai, "ftp://host/v1").is_err());
    assert_eq!(
        key_id(Provider::Openai, "http://localhost:11434/v1"),
        "openai@http://localhost:11434"
    );
    assert_eq!(
        key_id(Provider::Anthropic, "https://api.anthropic.com"),
        "anthropic@https://api.anthropic.com"
    );
}

fn core() -> (AiCore, Arc<MemoryStore>) {
    let secrets = Arc::new(MemoryStore::default());
    (AiCore::new(None, secrets.clone()), secrets)
}

#[test]
fn off_by_default_and_never_ready_without_setup() {
    let (c, _) = core();
    let s = c.settings();
    assert_eq!(s.provider, Provider::None);
    assert!(!s.ready);
    assert_eq!(c.target(false).unwrap_err().code, ErrCode::NotConfigured);
    assert_eq!(c.target(true).unwrap_err().code, ErrCode::NotConfigured);
}

#[test]
fn keys_and_consent_are_bound_to_the_endpoint() {
    let (c, secrets) = core();
    let save = |provider, base_url: &str, confirm| {
        c.save(SaveInput {
            provider,
            model: String::new(),
            base_url: base_url.into(),
            confirm,
        })
    };
    let s = save(Provider::Anthropic, "", false).unwrap();
    assert_eq!(
        (s.model.as_str(), s.endpoint.as_str()),
        ("claude-haiku-5-5", "https://api.anthropic.com")
    );
    assert!(!s.has_key && !s.ready && s.needs_ack);
    // Anthropic needs a key.
    assert_eq!(c.target(true).unwrap_err().code, ErrCode::NotConfigured);
    let s = c.set_key(" sk-ant-1 ").unwrap();
    assert!(s.has_key && s.ready);
    assert_eq!(
        lock(&secrets.0)
            .get("anthropic@https://api.anthropic.com")
            .map(String::as_str),
        Some("sk-ant-1")
    );
    // Ready, but nothing goes out before the user agreed (the test call needs no consent).
    assert_eq!(c.target(false).unwrap_err().code, ErrCode::Consent);
    assert!(c.target(true).is_ok());
    let s = c.acknowledge().unwrap();
    assert!(!s.needs_ack);
    let t = c.target(false).unwrap();
    assert_eq!(t.key.as_deref(), Some("sk-ant-1"));
    // "Always confirm" asks every time, but a send is still allowed once agreed.
    assert!(save(Provider::Anthropic, "", true).unwrap().needs_ack);
    assert!(c.target(false).is_ok());
    // Another endpoint: no key there, consent again.
    let s = save(Provider::Anthropic, "https://gateway.example.com", false).unwrap();
    assert!(!s.has_key && s.needs_ack);
    assert_eq!(c.target(false).unwrap_err().code, ErrCode::NotConfigured);
    // Picking the OpenAI-compatible provider first, endpoint later: stored, not ready.
    let s = save(Provider::Openai, "", false).unwrap();
    assert!(!s.ready && s.endpoint.is_empty());
    assert_eq!(c.target(true).unwrap_err().code, ErrCode::NotConfigured);
    // OpenAI-compatible local servers work without a key, once a model is named.
    let s = save(Provider::Openai, "http://localhost:11434/v1", false).unwrap();
    assert!(!s.ready);
    let s = c
        .save(SaveInput {
            provider: Provider::Openai,
            model: "llama3.2".into(),
            base_url: "http://localhost:11434/v1".into(),
            confirm: false,
        })
        .unwrap();
    assert!(s.ready && !s.has_key);
    c.acknowledge().unwrap();
    assert!(c.target(false).unwrap().key.is_none());
    // Clearing the key deletes it from the store.
    c.set_key("local-key").unwrap();
    assert!(c.settings().has_key);
    c.set_key("").unwrap();
    assert!(!c.settings().has_key);
    assert!(save(Provider::Openai, "http://example.com/v1", false).is_err());
    assert!(c
        .save(SaveInput {
            provider: Provider::Openai,
            model: "bad name".into(),
            base_url: "http://localhost/v1".into(),
            confirm: false
        })
        .is_err());
}

#[test]
fn settings_file_holds_no_key() {
    let dir = std::env::temp_dir().join(format!("ratatosk-ai-test-{}", uuid::Uuid::new_v4()));
    let path = dir.join(CONFIG_FILE);
    let secrets = Arc::new(MemoryStore::default());
    let c = AiCore::new(Some(path.clone()), secrets.clone());
    c.save(SaveInput {
        provider: Provider::Anthropic,
        model: "claude-sonnet-5-5".into(),
        base_url: String::new(),
        confirm: true,
    })
    .unwrap();
    c.set_key(KEY).unwrap();
    c.acknowledge().unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains(KEY));
    assert!(text.contains("claude-sonnet-5-5"));
    // A fresh core reads the same settings back.
    let again = AiCore::new(Some(path), secrets);
    let s = again.settings();
    assert_eq!(
        (s.model.as_str(), s.confirm, s.has_key),
        ("claude-sonnet-5-5", true, true)
    );
    let _ = std::fs::remove_dir_all(dir);
}
