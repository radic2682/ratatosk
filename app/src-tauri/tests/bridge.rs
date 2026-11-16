//! Bridge contract tests through Tauri's mock runtime: command names, argument
//! names (camelCase) and the JSON shapes the UI receives.
//!
//! The `live_*` test needs the WSL test server and a server binary:
//!   RATATOSK_TEST_SERVER_DIR=<dir with x86_64/ratatosk> RATATOSK_TEST_SERVER_VERSION=<v> \
//!   cargo test -p ratatosk-app --test bridge -- --ignored

use ratatosk_app_lib::{configure, BackendOptions};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::test::{
    get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY,
};
use tauri::webview::InvokeRequest;
use tauri::{Listener, WebviewWindow};

fn app(opts: BackendOptions) -> (tauri::App<MockRuntime>, WebviewWindow<MockRuntime>) {
    let app = configure(mock_builder(), opts)
        .build(mock_context(noop_assets()))
        .expect("build app");
    let w = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("window");
    (app, w)
}

fn invoke(w: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    let req = InvokeRequest {
        cmd: cmd.into(),
        callback: tauri::ipc::CallbackFn(0),
        error: tauri::ipc::CallbackFn(1),
        url: if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap(),
        body: tauri::ipc::InvokeBody::Json(args),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    get_ipc_response(w, req).map(|b| b.deserialize::<Value>().unwrap())
}

#[test]
fn commands_and_shapes_offline() {
    let (_app, w) = app(BackendOptions::default());
    // Pin the message language for the assertions below.
    assert_eq!(
        invoke(&w, "set_language", json!({"lang": "ko"})).unwrap(),
        Value::Null
    );

    let hosts = invoke(&w, "list_hosts", json!({})).expect("list_hosts");
    assert!(hosts.is_array());

    // rpc on an unknown session rejects with RpcError JSON.
    let err = invoke(
        &w,
        "rpc",
        json!({"sessionId": "nope", "req": {"type": "ping"}}),
    )
    .unwrap_err();
    assert_eq!(
        err,
        json!({"code": "disconnected", "message": "서버에 연결되어 있지 않습니다. 다시 연결하세요."})
    );

    // A malformed request is rejected by Tauri before reaching us.
    assert!(invoke(
        &w,
        "rpc",
        json!({"sessionId": "nope", "req": {"type": "bogus"}})
    )
    .is_err());

    // Idempotent no-ops.
    assert_eq!(
        invoke(&w, "disconnect", json!({"sessionId": "nope"})).unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(&w, "cancel", json!({"sessionId": "nope", "requestId": 3})).unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(&w, "cancel", json!({"sessionId": "nope", "clientId": "c1"})).unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(
            &w,
            "answer_prompt",
            json!({"promptId": "x", "answer": null})
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(
            &w,
            "answer_prompt",
            json!({"promptId": "x", "answer": "yes"})
        )
        .unwrap(),
        Value::Null
    );

    // connect validates the target before spawning anything.
    let err = invoke(&w, "connect", json!({"target": "-oProxyCommand=calc"})).unwrap_err();
    assert_eq!(
        err,
        json!("서버 주소가 올바르지 않습니다. user@host:port 형식으로 입력하세요.\n\n-oProxyCommand=calc")
    );
    let err = invoke(&w, "connect", json!({"target": "host:99999"})).unwrap_err();
    assert!(err
        .as_str()
        .unwrap()
        .starts_with("포트 번호가 올바르지 않습니다."));

    // English, then back to following the OS.
    invoke(&w, "set_language", json!({"lang": "en"})).unwrap();
    let err = invoke(
        &w,
        "rpc",
        json!({"sessionId": "nope", "req": {"type": "ping"}}),
    )
    .unwrap_err();
    assert_eq!(
        err["message"],
        "Not connected to the server. Connect again."
    );
    invoke(&w, "set_language", json!({"lang": null})).unwrap();

    // diagnostics
    let diag = invoke(&w, "diagnostics", json!({})).unwrap();
    assert!(diag.as_str().unwrap().starts_with("Ratatosk "));
    assert_eq!(
        invoke(&w, "check_update", json!({})).unwrap(),
        json!({"available": false})
    );
    assert_eq!(
        invoke(&w, "install_update", json!({})).unwrap(),
        Value::Null
    );

    // window_control
    assert!(invoke(&w, "window_control", json!({"action": "minimize"})).is_ok());
    assert!(invoke(&w, "window_control", json!({"action": "toggleMaximize"})).is_ok());
    assert!(invoke(&w, "window_control", json!({"action": "spin"})).is_err());
}

#[test]
#[ignore = "needs the WSL ssh test server and RATATOSK_TEST_SERVER_DIR"]
fn live_connect_rpc_events_disconnect() {
    let Some(dir) = std::env::var_os("RATATOSK_TEST_SERVER_DIR") else {
        panic!("set RATATOSK_TEST_SERVER_DIR");
    };
    let target =
        std::env::var("RATATOSK_TEST_TARGET").unwrap_or_else(|_| "dev@localhost:2222".into());
    let (app, w) = app(BackendOptions {
        extra_server_dirs: vec![dir.into()],
        server_version: std::env::var("RATATOSK_TEST_SERVER_VERSION").ok(),
        ..Default::default()
    });
    let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
    for name in [
        "ratatosk://connection",
        "ratatosk://repo-event",
        "ratatosk://progress",
        "ratatosk://prompt",
    ] {
        let ev = events.clone();
        app.listen_any(name, move |e| {
            ev.lock()
                .unwrap()
                .push((name.to_string(), serde_json::from_str(e.payload()).unwrap()));
        });
    }

    let res = invoke(&w, "connect", json!({ "target": target })).expect("connect");
    let sid = res["sessionId"].as_str().unwrap().to_string();
    assert_eq!(res["hello"]["type"], "hello");
    assert_eq!(res["hello"]["protocol"], 1);

    let diag = invoke(&w, "diagnostics", json!({})).unwrap();
    assert!(diag.as_str().unwrap().contains("server "), "{diag}");
    let pong = invoke(
        &w,
        "rpc",
        json!({"sessionId": sid, "req": {"type": "ping"}}),
    )
    .unwrap();
    assert_eq!(pong, json!({"type": "pong"}));
    let home = invoke(
        &w,
        "rpc",
        json!({"sessionId": sid, "req": {"type": "home"}}),
    )
    .unwrap();
    assert_eq!(home["type"], "home");
    let dir = invoke(
        &w,
        "rpc",
        json!({"sessionId": sid, "req": {"type": "listDir", "path": "~"}}),
    )
    .unwrap();
    assert_eq!(dir["type"], "dir");
    let err = invoke(
        &w,
        "rpc",
        json!({"sessionId": sid, "req": {"type": "openRepo", "path": "/nonexistent"}}),
    )
    .unwrap_err();
    assert!(
        err["code"].is_string() && err["message"].is_string(),
        "{err}"
    );

    // Streaming request tagged with a clientId, cancelled by that id. The fake
    // server streams progress for Fetch; the real one answers noRepo here.
    let fetch = {
        let w = w.clone();
        let sid = sid.clone();
        std::thread::spawn(move || {
            invoke(
                &w,
                "rpc",
                json!({"sessionId": sid, "req": {"type": "fetch", "remote": null}, "clientId": "f1"}),
            )
        })
    };
    std::thread::sleep(Duration::from_millis(500));
    invoke(&w, "cancel", json!({"sessionId": sid, "clientId": "f1"})).unwrap();
    let fetched = fetch.join().unwrap();
    println!("fetch with clientId: {fetched:?}");
    for (_, v) in events
        .lock()
        .unwrap()
        .iter()
        .filter(|(n, _)| n == "ratatosk://progress")
    {
        assert_eq!(v["clientId"], "f1");
        assert_eq!(v["sessionId"], sid.as_str());
        assert!(v["requestId"].is_u64());
    }

    invoke(&w, "disconnect", json!({"sessionId": sid})).unwrap();
    std::thread::sleep(Duration::from_millis(1500));
    let err = invoke(
        &w,
        "rpc",
        json!({"sessionId": sid, "req": {"type": "ping"}}),
    )
    .unwrap_err();
    assert_eq!(err["code"], "disconnected");

    let evs = events.lock().unwrap();
    let states: Vec<&str> = evs
        .iter()
        .filter(|(n, _)| n == "ratatosk://connection")
        .map(|(_, v)| v["state"].as_str().unwrap())
        .collect();
    assert_eq!(states.first(), Some(&"connecting"));
    assert!(states.contains(&"ready"));
    assert_eq!(states.last(), Some(&"closed"));
    let ready = evs
        .iter()
        .find(|(n, v)| n == "ratatosk://connection" && v["state"] == "ready")
        .unwrap();
    assert_eq!(ready.1["sessionId"], sid.as_str());
    assert!(ready.1["latencyMs"].is_u64());
    println!("events: {evs:#?}");
}
