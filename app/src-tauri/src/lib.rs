//! Ratatosk desktop backend: ssh sessions, askpass relay and the Tauri bridge.
//!
//! Bridge contract: see "Bridge" in docs/spec.md.

#[macro_use]
pub mod i18n;
pub mod agentless;
pub mod ai;
pub mod askpass;
pub mod diagnostics;
pub mod forge;
pub mod hosts;
pub mod legacy;
pub mod local;
pub mod locale;
pub mod patch_file;
pub mod platform;
pub mod session;
pub mod terminal;
pub mod update;
pub mod vscode;
pub mod workspace;

use askpass::Askpass;
use hosts::HostEntry;
use ratatosk_protocol::{ErrorCode, Event, Request, Response, RpcError, ServerMsg};
use serde::Serialize;
use session::{Attempt, ConnState, ConnectOptions, ConnectionEvent, Session, SessionSink};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub const EV_REPO: &str = "ratatosk://repo-event";
pub const EV_PROGRESS: &str = "ratatosk://progress";
pub const EV_PROMPT: &str = "ratatosk://prompt";
pub const EV_PROMPT_CLOSED: &str = "ratatosk://prompt-closed";
pub const EV_CONNECTION: &str = "ratatosk://connection";

/// Log file name (in the app log dir) without extension.
pub const LOG_FILE: &str = "ratatosk";

type SessionMap = Mutex<HashMap<String, Arc<Session>>>;

/// Knobs for embedding the backend (tests use them to point at a fake server).
#[derive(Debug, Clone, Default)]
pub struct BackendOptions {
    /// Searched before the bundled resources for `<arch>/ratatosk`.
    pub extra_server_dirs: Vec<PathBuf>,
    /// Overrides the server version directory (default: app version).
    pub server_version: Option<String>,
    /// Extra ssh arguments for every connection.
    pub extra_ssh_args: Vec<String>,
    /// The updater plugin is registered (the real app; not the mock runtime in tests).
    pub updater: bool,
}

struct AppState {
    sessions: Arc<SessionMap>,
    /// Connect attempts still bootstrapping, so `disconnect` can cancel them.
    attempts: Arc<Mutex<HashMap<String, Arc<Attempt>>>>,
    /// Loopback askpass listener, started on the first connect (retried if it failed).
    askpass: Mutex<Option<Arc<Askpass>>>,
    opts: BackendOptions,
}

impl AppState {
    fn askpass<R: Runtime>(&self, app: &AppHandle<R>) -> Option<Arc<Askpass>> {
        let mut slot = lock(&self.askpass);
        if slot.is_none() {
            let handle = app.clone();
            match Askpass::start(move |ev| match ev {
                askpass::AskpassEvent::Prompt(p) => {
                    let _ = handle.emit(EV_PROMPT, p);
                }
                askpass::AskpassEvent::Closed(c) => {
                    let _ = handle.emit(EV_PROMPT_CLOSED, c);
                }
            }) {
                Ok(a) => *slot = Some(a),
                // Key-based logins still work; prompts then fail with ssh's own
                // error. The next connect tries again.
                Err(e) => log::error!("askpass listener failed: {e}"),
            }
        }
        slot.clone()
    }

    fn server_dirs<R: Runtime>(&self, app: &AppHandle<R>) -> Vec<PathBuf> {
        let mut dirs = self.opts.extra_server_dirs.clone();
        dirs.extend(session::default_server_dirs(
            app.path().resource_dir().ok().as_deref(),
        ));
        dirs
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RepoEventPayload<'a> {
    session_id: &'a str,
    event: Event,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload<'a> {
    session_id: &'a str,
    request_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_id: Option<&'a str>,
    line: String,
}

struct TauriSink<R: Runtime> {
    app: AppHandle<R>,
    sessions: Weak<SessionMap>,
}

impl<R: Runtime> SessionSink for TauriSink<R> {
    fn connection(&self, ev: ConnectionEvent) {
        match ev.state {
            ConnState::Ready => {
                log::debug!("session {}: ready, {:?} ms", ev.session_id, ev.latency_ms)
            }
            ConnState::Closed => log::info!(
                "session {}: closed{}",
                ev.session_id,
                ev.detail
                    .as_deref()
                    .map(|d| format!(": {}", d.replace('\n', " | ")))
                    .unwrap_or_default()
            ),
            _ => log::info!(
                "session {}: {:?} {}",
                ev.session_id,
                ev.state,
                ev.detail.as_deref().unwrap_or("")
            ),
        }
        let _ = self.app.emit(EV_CONNECTION, ev);
    }
    fn repo_event(&self, session_id: &str, event: Event) {
        let _ = self
            .app
            .emit(EV_REPO, RepoEventPayload { session_id, event });
    }
    fn progress(&self, session_id: &str, request_id: u64, client_id: Option<&str>, line: String) {
        let _ = self.app.emit(
            EV_PROGRESS,
            ProgressPayload {
                session_id,
                request_id,
                client_id,
                line,
            },
        );
    }
    fn closed(&self, session_id: &str) {
        if let Some(s) = self.sessions.upgrade() {
            lock(&s).remove(session_id);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectResult {
    session_id: String,
    hello: ServerMsg,
}

#[tauri::command]
async fn list_hosts() -> Result<Vec<HostEntry>, String> {
    tauri::async_runtime::spawn_blocking(hosts::list_hosts)
        .await
        .map_err(|e| e.to_string())
}

fn generic_connect_error(e: impl std::fmt::Display) -> String {
    session::with_details(
        tr!(
            "서버에 연결하지 못했습니다. 다시 시도하세요.",
            "Couldn't connect to the server. Try again."
        ),
        &e.to_string(),
    )
}

/// Rejects with a string: a short headline (what happened, what to do), then
/// optionally a blank line and ssh's own output for a details toggle.
/// `disconnect` with the id from the `connecting` event cancels it.
#[tauri::command]
async fn connect<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    forge_state: State<'_, forge::ForgeState>,
    target: String,
    mode: Option<String>,
    view_account: Option<String>,
    session_id: Option<String>,
) -> Result<ConnectResult, String> {
    // "agent" | "agentless" | "auto" (default); anything else is refused
    let mode = match mode.as_deref() {
        None => agentless::ConnectMode::default(),
        Some(m) => agentless::ConnectMode::parse(m)
            .ok_or_else(|| generic_connect_error(format!("unknown connect mode {m:?}")))?,
    };
    // Also for this computer: git runs ssh there too (a remote of the repository), and its
    // prompts (host key, passphrase, password) need somewhere to be answered.
    let askpass = state.askpass(&app);
    let askpass_env = match &askpass {
        Some(a) => Some(a.env().map_err(generic_connect_error)?),
        None => None,
    };
    // A read-only view on this computer: git may need the account's token to fetch file contents.
    let local_env = match view_account.filter(|_| local::is_local_target(&target)) {
        Some(account) => forge_state
            .view_env(&app, &account)
            .map_err(|e| generic_connect_error(&e.message))?,
        None => Vec::new(),
    };
    // The UI may choose the id so it can cancel the attempt (and tell which tab an event is for)
    // before connect returns; an unusable or taken id falls back to a fresh one.
    let session_id = session_id
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                && !lock(&state.attempts).contains_key(s)
                && !lock(&state.sessions).contains_key(s)
        })
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let attempt = Arc::new(Attempt::default());
    lock(&state.attempts).insert(session_id.clone(), attempt.clone());

    let mut opts = ConnectOptions::new(target.clone());
    opts.server_dirs = state.server_dirs(&app);
    opts.askpass = askpass_env;
    opts.askpass_server = askpass;
    opts.extra_ssh_args = state.opts.extra_ssh_args.clone();
    opts.attempt = Some(attempt);
    opts.mode = mode;
    opts.local_env = local_env;
    if let Some(v) = &state.opts.server_version {
        opts.version = v.clone();
    }
    let sink: Arc<dyn SessionSink> = Arc::new(TauriSink {
        app,
        sessions: Arc::downgrade(&state.sessions),
    });

    let id = session_id.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || session::connect_with_id(id, opts, sink))
            .await
            .map_err(generic_connect_error);
    lock(&state.attempts).remove(&session_id);
    let connected =
        result?.inspect_err(|e| log::warn!("connect {target}: {}", e.replace('\n', " | ")))?;

    let session = connected.session;
    lock(&state.sessions).insert(session.id.clone(), session.clone());
    if session.is_closed() {
        // Died between Hello and registration: its closed event went out before
        // the UI knew this id, so report the reason here instead.
        lock(&state.sessions).remove(&session.id);
        return Err(session.close_message());
    }
    Ok(ConnectResult {
        session_id: session.id.clone(),
        hello: connected.hello,
    })
}

/// Idempotent: unknown or already closed sessions are fine. Also cancels a
/// connect attempt still in progress (id from its `connecting` event).
#[tauri::command]
async fn disconnect(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let attempt = lock(&state.attempts).get(&session_id).cloned();
    if let Some(a) = attempt {
        log::info!("session {session_id}: connect cancelled");
        a.cancel();
    }
    let s = lock(&state.sessions).get(&session_id).cloned();
    if let Some(s) = s {
        log::info!("session {session_id}: disconnect");
        s.disconnect();
    }
    Ok(())
}

fn not_connected() -> RpcError {
    RpcError {
        code: ErrorCode::Disconnected,
        message: tr!(
            "서버에 연결되어 있지 않습니다. 다시 연결하세요.",
            "Not connected to the server. Connect again."
        )
        .into(),
    }
}

#[tauri::command]
async fn rpc(
    state: State<'_, AppState>,
    session_id: String,
    req: Request,
    client_id: Option<String>,
) -> Result<Response, RpcError> {
    let s = lock(&state.sessions)
        .get(&session_id)
        .cloned()
        .ok_or_else(not_connected)?;
    s.rpc_tagged(req, client_id).await
}

/// Best effort, by `clientId` (the id given to `rpc`) or by `requestId` (from
/// a progress event). Unknown sessions/requests are ignored.
#[tauri::command]
async fn cancel(
    state: State<'_, AppState>,
    session_id: String,
    request_id: Option<u64>,
    client_id: Option<String>,
) -> Result<(), String> {
    let s = lock(&state.sessions).get(&session_id).cloned();
    if let Some(s) = s {
        if let Some(c) = client_id {
            let _ = s.cancel_client(&c);
        }
        if let Some(id) = request_id {
            let _ = s.cancel(id);
        }
    }
    Ok(())
}

/// Unknown (already answered or abandoned) prompt ids are ignored.
#[tauri::command]
async fn answer_prompt(
    state: State<'_, AppState>,
    terminals: State<'_, terminal::Terminals>,
    prompt_id: String,
    answer: Option<String>,
) -> Result<(), String> {
    let a = lock(&state.askpass).clone();
    if let Some(a) = a {
        let stop = if answer.is_none() {
            a.attempt_to_cancel(&prompt_id)
        } else {
            None
        };
        a.answer(&prompt_id, answer);
        // Cancel means "stop connecting", not "ask me again".
        if let Some(session) = stop {
            let attempt = lock(&state.attempts).get(&session).cloned();
            if let Some(at) = attempt {
                log::info!("session {session}: prompt cancelled, stopping the connect");
                at.cancel();
            } else {
                terminals.close_for_cancelled_prompt(&session);
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn window_control<R: Runtime>(window: tauri::Window<R>, action: String) -> Result<(), String> {
    let r = match action.as_str() {
        "minimize" => window.minimize(),
        "toggleMaximize" => match window.is_maximized() {
            Ok(true) => window.unmaximize(),
            Ok(false) => window.maximize(),
            Err(e) => Err(e),
        },
        "close" => window.close(),
        other => return Err(format!("unknown window action: {other}")),
    };
    r.map_err(|e| e.to_string())
}

/// Language for backend messages: "ko", "en", or null to follow the OS.
#[tauri::command]
fn set_language(lang: Option<String>) {
    i18n::set_language(lang.as_deref().and_then(i18n::parse_lang));
}

/// Text for "copy diagnostics": versions, ssh, sessions and the (scrubbed) log tail.
#[tauri::command]
async fn diagnostics<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let log_path = app
        .path()
        .app_log_dir()
        .ok()
        .map(|d| d.join(format!("{LOG_FILE}.log")));
    let (sessions, local_only) = {
        let map = lock(&state.sessions);
        let all_local = !map.is_empty() && map.values().all(|s| s.local);
        (
            map.values().map(|s| s.summary()).collect::<Vec<String>>(),
            all_local,
        )
    };
    tauri::async_runtime::spawn_blocking(move || {
        diagnostics::report(log_path.as_deref(), &sessions, local_only)
    })
    .await
    .map_err(|e| e.to_string())
}

/// `{available, version?, notes?}`; quietly "none" when updates aren't configured.
#[tauri::command]
async fn check_update<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<update::UpdateInfo, String> {
    if !state.opts.updater {
        return Ok(update::UpdateInfo {
            available: false,
            version: None,
            notes: None,
        });
    }
    update::check(&app).await
}

/// Downloads (progress on `ratatosk://update-progress`), installs, closes all
/// sessions and relaunches. Resolves without restarting when there is nothing to install.
#[tauri::command]
async fn install_update<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if !state.opts.updater {
        return Ok(());
    }
    let before_exit: update::BeforeExit = {
        let app = app.clone();
        Arc::new(move || prepare_exit(&app))
    };
    if update::install(&app, before_exit).await? {
        // Not Windows: the installer returned; finish the job ourselves.
        prepare_exit(&app);
        log::info!("restarting after update");
        app.restart();
    }
    Ok(())
}

/// Closes sessions and connect attempts, and saves the window state. Safe to
/// call more than once.
fn prepare_exit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<AppState>() {
        let attempts: Vec<Arc<Attempt>> = lock(&state.attempts).drain().map(|(_, a)| a).collect();
        for a in attempts {
            a.cancel();
        }
        shutdown_sessions(&state.sessions);
    }
    if let Some(t) = app.try_state::<terminal::Terminals>() {
        t.close_all();
    }
    if app.try_state::<WindowStatePlugin>().is_some() {
        use tauri_plugin_window_state::{AppHandleExt, StateFlags};
        if let Err(e) =
            app.save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
        {
            log::warn!("could not save the window state: {e}");
        }
    }
    log::logger().flush();
}

/// Present when the window-state plugin is registered (not in tests).
struct WindowStatePlugin;

/// Opens a folder on the server in VS Code (Remote - SSH):
/// `code --remote ssh-remote+<target> <path>`. No shell is involved.
#[tauri::command]
async fn open_in_vscode(target: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vscode::open(&target, &path))
        .await
        .map_err(|e| e.to_string())?
}

/// Closes every session (stdin EOF, then kill) and waits briefly. Children
/// that survive anyway die with the app's job object.
fn shutdown_sessions(sessions: &SessionMap) {
    let all: Vec<Arc<Session>> = lock(sessions).drain().map(|(_, s)| s).collect();
    let threads: Vec<_> = all
        .into_iter()
        .map(|s| std::thread::spawn(move || s.disconnect_blocking(Duration::from_millis(1500))))
        .collect();
    for t in threads {
        let _ = t.join();
    }
}

/// Only app pages may load in the webview; everything else is blocked
/// (external links go through the opener plugin after the UI confirms).
pub fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            // Exact origins only: `tauri.localhost` with any explicit port would
            // be served by whatever listens there, not by the app.
            (host == "tauri.localhost" && url.port().is_none())
                || (cfg!(debug_assertions)
                    && (host == "localhost" || host == "127.0.0.1")
                    && url.port() == Some(1420))
        }
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

fn navigation_guard<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("ratatosk-navigation-guard")
        .on_navigation(|_webview, url| {
            let ok = is_app_url(url);
            if !ok {
                // Origin only: query strings may carry tokens.
                log::warn!(
                    "blocked navigation to {}",
                    url.origin().ascii_serialization()
                );
            }
            ok
        })
        .on_page_load(|webview, payload| {
            // A (re)loaded page knows no session ids, so sessions and connect attempts
            // from the previous page would live on (and keep `ratatosk serve` running on
            // the server) until the app quits. Close them when the main page starts loading.
            if payload.event() == tauri::webview::PageLoadEvent::Started
                && webview.label() == "main"
            {
                let stale = StaleSet::take(
                    webview.try_state::<AppState>().as_deref(),
                    webview.try_state::<terminal::Terminals>().as_deref(),
                );
                if !stale.is_empty() {
                    // Never block the webview thread: killing children and waiting for them can
                    // take seconds (or hang) and would freeze the whole window.
                    stale.close_in_background();
                }
            }
        })
        .build()
}

/// Everything the previous page left running. Taking the set is quick (it only drains maps, so
/// the new page's own sessions are never in it); closing it can be slow and runs off-thread.
#[derive(Default)]
struct StaleSet {
    attempts: Vec<Arc<Attempt>>,
    sessions: Vec<Arc<Session>>,
    terminals: Vec<Arc<terminal::Terminal>>,
}

impl StaleSet {
    fn take(state: Option<&AppState>, terminals: Option<&terminal::Terminals>) -> StaleSet {
        let mut set = StaleSet::default();
        if let Some(state) = state {
            set.attempts = lock(&state.attempts).drain().map(|(_, a)| a).collect();
            set.sessions = lock(&state.sessions).drain().map(|(_, s)| s).collect();
        }
        if let Some(t) = terminals {
            set.terminals = t.take_all();
        }
        set
    }

    fn is_empty(&self) -> bool {
        self.attempts.is_empty() && self.sessions.is_empty() && self.terminals.is_empty()
    }

    /// Cancels attempts, disconnects sessions, kills terminals. No lock is held meanwhile.
    fn close(self) -> usize {
        let n = self.attempts.len() + self.sessions.len() + self.terminals.len();
        for a in &self.attempts {
            a.cancel();
        }
        for s in &self.sessions {
            s.disconnect();
        }
        for t in &self.terminals {
            t.close();
        }
        n
    }

    fn close_in_background(self) {
        let spawned = std::thread::Builder::new()
            .name("page-load-cleanup".into())
            .spawn(move || {
                let n = self.close();
                log::info!("page load: closed {n} leftover session(s), attempt(s) and terminal(s)");
            });
        if let Err(e) = spawned {
            log::warn!("page load: could not start the cleanup thread: {e}");
        }
    }
}

/// Installs state, the navigation guard and all bridge commands.
pub fn configure<R: Runtime>(
    builder: tauri::Builder<R>,
    opts: BackendOptions,
) -> tauri::Builder<R> {
    builder
        .plugin(navigation_guard())
        .manage(AppState {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            attempts: Arc::new(Mutex::new(HashMap::new())),
            askpass: Mutex::new(None),
            opts,
        })
        .manage(terminal::Terminals::default())
        // PR/MR and issue integration: opt-in, idle until an account is connected.
        .manage(forge::ForgeState::default())
        // AI commit messages: opt-in, idle until a provider is set in 설정 → AI.
        .manage(ai::AiState::default())
        .invoke_handler(tauri::generate_handler![
            locale::installer_language,
            list_hosts,
            connect,
            disconnect,
            rpc,
            cancel,
            answer_prompt,
            window_control,
            set_language,
            diagnostics,
            check_update,
            install_update,
            open_in_vscode,
            platform::platform,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            forge::forge_accounts,
            forge::forge_add_account,
            forge::forge_remove_account,
            forge::forge_set_account_hosts,
            forge::forge_detect,
            forge::forge_list_prs,
            forge::forge_pr_detail,
            forge::forge_create_pr,
            forge::forge_list_issues,
            forge::forge_checkout_pr,
            // Launchpad (forge aggregate), AI commit messages, workspace files.
            forge::forge_launchpad,
            forge::forge_avatar,
            forge::forge_list_repos,
            forge::forge_open_view,
            forge::forge_cancel_view,
            forge::review::forge_pr_comments,
            forge::review::forge_pr_files,
            forge::review::forge_add_pr_comment,
            forge::review::forge_submit_review,
            ai::ai_settings,
            ai::ai_save,
            ai::ai_set_key,
            ai::ai_acknowledge,
            ai::ai_test,
            ai::ai_generate,
            ai::ai_cancel,
            workspace::workspace_save_file,
            workspace::workspace_open_file,
            patch_file::patch_save_file,
            patch_file::patch_open_file
        ])
}

/// Run-loop hook: closes all sessions when the app exits.
pub fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: tauri::RunEvent) {
    if let tauri::RunEvent::Exit = event {
        prepare_exit(app);
    }
}

fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_default();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        log::error!("panic in thread {thread} at {location}: {msg}");
        log::logger().flush();
        default(info);
    }));
}

/// Release builds: WebView2's browser shortcuts (Ctrl+P print, F5/Ctrl+R
/// reload, Ctrl+F find, …) would act on the app page; turn them off.
#[cfg(windows)]
fn disable_browser_accelerators<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;
    let r = window.with_webview(|wv| {
        // SAFETY: COM calls on the live controller, on the webview's thread.
        let res = unsafe {
            wv.controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
                .and_then(|s| s.cast::<ICoreWebView2Settings3>())
                .and_then(|s3| s3.SetAreBrowserAcceleratorKeysEnabled(false))
        };
        if let Err(e) = res {
            log::warn!("could not disable browser accelerator keys: {e}");
        }
    });
    if let Err(e) = r {
        log::warn!("could not reach the webview: {e}");
    }
}

/// Copies Strata's settings into Ratatosk's folders on the first start (see `legacy`).
fn legacy_settings_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("ratatosk-legacy-settings")
        .setup(|app, _api| {
            let path = app.path();
            if let (Ok(config), Ok(local)) = (path.app_config_dir(), path.app_local_data_dir()) {
                match legacy::migrate(&config, &local, &app.config().identifier) {
                    Ok(legacy::Outcome::Copied(n)) => {
                        log::info!("copied {n} settings files from Strata")
                    }
                    Ok(_) => {}
                    Err(e) => log::warn!("could not copy settings from Strata: {e}"),
                }
            }
            Ok(())
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
    use tauri_plugin_window_state::StateFlags;

    install_panic_hook();
    let mut log_targets = vec![Target::new(TargetKind::LogDir {
        file_name: Some(LOG_FILE.into()),
    })];
    if cfg!(debug_assertions) {
        log_targets.push(Target::new(TargetKind::Stderr));
    }

    let builder = tauri::Builder::default()
        // First: a second launch only focuses the running window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            log::info!("second launch: showing the running window");
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .clear_targets()
                .targets(log_targets)
                .level(log::LevelFilter::Info)
                .level_for(
                    "ratatosk_app_lib",
                    if cfg!(debug_assertions) {
                        log::LevelFilter::Debug
                    } else {
                        log::LevelFilter::Info
                    },
                )
                .max_file_size(1_000_000)
                .rotation_strategy(RotationStrategy::KeepOne)
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .build(),
        )
        // Before anything reads the config folder (window state) or the webview starts: carry
        // settings over from the app's former name once (see legacy.rs).
        .plugin(legacy_settings_plugin())
        // Registered before the window exists so its saved size/position apply at creation.
        // Close is not intercepted, so the plugin saves on CloseRequested by itself.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        // Native open/save dialogs for workspace files. Used only from Rust commands
        // (workspace_*); the webview gets no dialog permission.
        .plugin(tauri_plugin_dialog::init())
        // Checks only when the UI asks (check_update); never in the background.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(WindowStatePlugin)
        .setup(|app| {
            log::info!(
                "Ratatosk {} starting (protocol {})",
                env!("CARGO_PKG_VERSION"),
                ratatosk_protocol::PROTOCOL_VERSION
            );
            // The main window is declared with `create: false` and built here,
            // so it can refuse popups (window.open, target=_blank).
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned();
            if let Some(config) = config {
                tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                    // Installer language for the UI's first-run language (see locale.rs).
                    .initialization_script(locale::init_script())
                    .on_new_window(|url, _features| {
                        log::warn!(
                            "blocked a new window for {}",
                            url.origin().ascii_serialization()
                        );
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .build()?;
            }
            if let Some(w) = app.get_webview_window("main") {
                // Match the UI's dark chrome so the first paint doesn't flash light.
                if w.theme().ok() == Some(tauri::Theme::Dark) {
                    let _ =
                        w.set_background_color(Some(tauri::window::Color(0x2e, 0x2e, 0x2f, 0xff)));
                }
                #[cfg(windows)]
                if !cfg!(debug_assertions) {
                    disable_browser_accelerators(&w);
                }
            }
            Ok(())
        });

    configure(
        builder,
        BackendOptions {
            updater: true,
            ..Default::default()
        },
    )
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(on_run_event);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_allowlist() {
        let ok = |s: &str| is_app_url(&s.parse().unwrap());
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(ok("https://tauri.localhost/"));
        assert!(ok("tauri://localhost/"));
        assert!(ok("about:blank"));
        assert!(!ok("https://example.com/"));
        assert!(!ok("http://tauri.localhost.evil.com/"));
        assert!(!ok("file:///C:/Windows/"));
        assert!(!ok("javascript:alert(1)"));
        assert_eq!(ok("http://localhost:1420/"), cfg!(debug_assertions));
        assert!(!ok("http://localhost:8080/"));
        assert!(!ok("http://tauri.localhost:8080/"));
    }

    fn state() -> AppState {
        AppState {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            attempts: Arc::new(Mutex::new(HashMap::new())),
            askpass: Mutex::new(None),
            opts: BackendOptions::default(),
        }
    }

    #[test]
    fn stale_set_empties_the_maps_at_once_and_closes_off_thread() {
        let st = state();
        let attempts: Vec<Arc<Attempt>> = (0..20).map(|_| Arc::new(Attempt::default())).collect();
        for (i, a) in attempts.iter().enumerate() {
            lock(&st.attempts).insert(format!("a{i}"), a.clone());
        }
        let terminals = terminal::Terminals::default();
        let t0 = std::time::Instant::now();
        let stale = StaleSet::take(Some(&st), Some(&terminals));
        assert!(t0.elapsed() < Duration::from_millis(200));
        // Anything registered after the take (the new page's connect) is untouched.
        lock(&st.attempts).insert("new".into(), Arc::new(Attempt::default()));
        assert!(!stale.is_empty());
        assert_eq!(stale.close(), 20);
        assert!(attempts.iter().all(|a| a.is_cancelled()));
        let left = lock(&st.attempts);
        assert_eq!(left.len(), 1);
        assert!(!left["new"].is_cancelled());
        assert!(StaleSet::take(None, None).is_empty());
    }

    #[test]
    fn stale_set_survives_poisoned_locks() {
        let st = state();
        let a = st.attempts.clone();
        let _ = std::thread::spawn(move || {
            let _g = a.lock().unwrap();
            panic!("poison");
        })
        .join();
        lock(&st.attempts).insert("x".into(), Arc::new(Attempt::default()));
        assert_eq!(StaleSet::take(Some(&st), None).close(), 1);
    }
}
