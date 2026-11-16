//! Modes, the window and the commands the page calls.

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use std::os::windows::process::CommandExt;

use serde::Serialize;
use tauri::window::Color;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;

use crate::args::{Args, Mode};
use crate::flow::{self, InstallRequest, Lang, Log};
use crate::payload::Payload;
use crate::win;

struct Ctx {
    exe: PathBuf,
    payload: Option<Payload>,
    temp: PathBuf,
    log: Log,
    args: Args,
    mode: Mode,
}

struct UiState {
    ctx: Arc<Ctx>,
    lang: Mutex<Lang>,
    version: String,
    /// Install target, or the folder being uninstalled.
    dir: Mutex<PathBuf>,
    dir_changed: AtomicBool,
    busy: AtomicBool,
    installed: Mutex<Option<PathBuf>>,
}

pub fn run(args: Args) -> i32 {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return 1,
    };
    let payload = Payload::read(&exe);
    let mut mode = args.mode();
    if payload.is_none() {
        // The stub alone is uninstall-ui.exe; there is nothing to install.
        mode = Mode::Uninstall;
    }
    if mode == Mode::Uninstall && !args.temp_copy {
        if let Some(code) = hop_to_temp_copy(&exe, &args) {
            return code;
        }
    }

    let log = Log::create();
    log.line(format!(
        "Ratatosk setup {} ({mode:?}), args {:?}",
        env!("CARGO_PKG_VERSION"),
        std::env::args().skip(1).collect::<Vec<_>>()
    ));
    let temp = if args.temp_copy {
        exe.parent()
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
    } else {
        match flow::make_temp_dir() {
            Ok(t) => t,
            Err(e) => {
                log.line(format!("no temp folder: {e}"));
                return 1;
            }
        }
    };
    let ctx = Arc::new(Ctx {
        exe,
        payload,
        temp,
        log,
        args,
        mode,
    });

    if mode == Mode::Silent || !win::webview2_installed() {
        if mode != Mode::Silent {
            ctx.log
                .line("WebView2 is missing: letting NSIS show its own window and install it");
        }
        let code = run_without_window(&ctx, mode != Mode::Silent);
        cleanup(&ctx);
        return code;
    }
    run_window(ctx)
}

/// The uninstall window must not run from the folder it removes: copy it to %TEMP% and start the
/// copy. None when the copy failed (then it runs in place and leaves its own exe behind).
fn hop_to_temp_copy(exe: &std::path::Path, args: &Args) -> Option<i32> {
    // The folder this exe sits in when it is the installed uninstall-ui.exe, else the registered one.
    let beside = exe
        .parent()
        .filter(|d| d.join("uninstall.exe").exists())
        .map(PathBuf::from);
    let instdir = args
        .instdir
        .clone()
        .map(PathBuf::from)
        .or(beside)
        .or_else(flow::existing_install_dir)?;
    let temp = flow::make_temp_dir().ok()?;
    let copy = temp.join("Ratatosk-uninstall.exe");
    std::fs::copy(exe, &copy).ok()?;
    let mut cmd = Command::new(&copy);
    cmd.args(["--uninstall", "--temp-copy", "--instdir"])
        .arg(&instdir);
    win::spawn_free(&mut cmd, false).ok().map(|_| 0)
}

fn starting_lang(ctx: &Ctx) -> Lang {
    let dir = match ctx.mode {
        Mode::Uninstall => ctx.args.instdir.clone().map(PathBuf::from),
        _ => flow::existing_install_dir(),
    };
    match ctx.mode {
        Mode::Install => Lang::windows(),
        _ => dir
            .as_deref()
            .and_then(flow::read_lang_file)
            .unwrap_or_else(Lang::windows),
    }
}

fn run_without_window(ctx: &Ctx, nsis_window: bool) -> i32 {
    if ctx.mode == Mode::Uninstall {
        let dir = ctx
            .args
            .instdir
            .clone()
            .map(PathBuf::from)
            .or_else(flow::existing_install_dir);
        return match dir {
            Some(d) => flow::uninstall(&d, &ctx.log).map_or_else(|f| f.exit_code(), |()| 0),
            None => 1,
        };
    }
    let Some(payload) = ctx.payload.as_ref() else {
        return 1;
    };
    let req = InstallRequest {
        update: ctx.args.update,
        dir: ctx.args.install_dir.clone().map(PathBuf::from),
        lang: starting_lang(ctx),
        passive_window: nsis_window,
        no_shortcuts: ctx.args.no_shortcuts,
    };
    match flow::install(&ctx.exe, payload, &ctx.temp, &ctx.log, &req, |_| {}) {
        Ok(dir) => {
            if ctx.args.restart {
                flow::launch_app(
                    &dir,
                    &payload.manifest.main_binary,
                    &ctx.args.app_args,
                    &ctx.log,
                );
            }
            0
        }
        Err(f) => f.exit_code(),
    }
}

fn cleanup(ctx: &Ctx) {
    ctx.log.line("done");
    if std::fs::remove_dir_all(&ctx.temp).is_err() {
        win::delete_after_exit(&ctx.temp);
    }
}

fn title(mode: Mode, lang: Lang) -> &'static str {
    match (mode, lang) {
        (Mode::Uninstall, Lang::Ko) => "Ratatosk 지우기",
        (Mode::Uninstall, Lang::En) => "Uninstall Ratatosk",
        (_, Lang::Ko) => "Ratatosk 설치",
        (_, Lang::En) => "Ratatosk Setup",
    }
}

fn run_window(ctx: Arc<Ctx>) -> i32 {
    let lang = starting_lang(&ctx);
    let (version, dir) = match (&ctx.payload, ctx.mode) {
        (Some(p), m) if m != Mode::Uninstall => {
            (p.manifest.version.clone(), flow::target_dir(None))
        }
        _ => (
            flow::installed_version().unwrap_or_default(),
            ctx.args
                .instdir
                .clone()
                .map(PathBuf::from)
                .or_else(flow::existing_install_dir)
                .unwrap_or_else(|| flow::target_dir(None)),
        ),
    };
    let state = UiState {
        ctx: ctx.clone(),
        lang: Mutex::new(lang),
        version,
        dir: Mutex::new(dir),
        dir_changed: AtomicBool::new(false),
        busy: AtomicBool::new(false),
        installed: Mutex::new(None),
    };
    let window_ctx = ctx.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            init, ready, set_lang, choose_dir, start, open_app, show_log, close
        ])
        .setup(move |app| {
            let bg = if win::light_theme() {
                Color(0xff, 0xff, 0xff, 0xff)
            } else {
                Color(0x2e, 0x2e, 0x2f, 0xff)
            };
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title(title(window_ctx.mode, lang))
                    .inner_size(480.0, 320.0)
                    .resizable(false)
                    .maximizable(false)
                    .decorations(false)
                    .shadow(true)
                    .center()
                    .visible(false)
                    .background_color(bg)
                    .data_directory(window_ctx.temp.join("webview"))
                    .build()?;
            // The page shows the window once it has drawn; never stay invisible if it does not.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(3));
                let _ = window.show();
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<UiState>().busy.load(Ordering::SeqCst) {
                    api.prevent_close();
                }
            }
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(e) => {
            ctx.log
                .line(format!("window failed: {e}; installing without it"));
            let code = run_without_window(&ctx, true);
            cleanup(&ctx);
            return code;
        }
    };
    let exit_ctx = ctx.clone();
    app.run_return(move |_, event| {
        if let RunEvent::Exit = event {
            exit_ctx.log.line("window closed");
            win::delete_after_exit(&exit_ctx.temp);
        }
    })
}

// ---------- commands ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Init {
    mode: &'static str,
    lang: &'static str,
    version: String,
    dir: String,
    dir_changed: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Finished {
    ok: bool,
    code: &'static str,
    exit_code: i32,
}

#[tauri::command]
fn init(state: State<'_, UiState>) -> Init {
    Init {
        mode: match state.ctx.mode {
            Mode::Update => "update",
            Mode::Uninstall => "uninstall",
            _ => "install",
        },
        lang: state.lang.lock().map(|l| l.code()).unwrap_or("en"),
        version: state.version.clone(),
        dir: state
            .dir
            .lock()
            .map(|d| d.display().to_string())
            .unwrap_or_default(),
        dir_changed: state.dir_changed.load(Ordering::SeqCst),
    }
}

#[tauri::command]
fn ready(window: tauri::WebviewWindow) {
    let _ = window.show();
    let _ = window.set_focus();
}

#[tauri::command]
fn set_lang(state: State<'_, UiState>, window: tauri::WebviewWindow, lang: String) {
    if let Some(l) = Lang::from_code(&lang) {
        if let Ok(mut current) = state.lang.lock() {
            *current = l;
        }
        let _ = window.set_title(title(state.ctx.mode, l));
    }
}

#[tauri::command]
async fn choose_dir(
    window: tauri::WebviewWindow,
    state: State<'_, UiState>,
) -> Result<Option<String>, ()> {
    if state.busy.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let lang = state.lang.lock().map(|l| *l).unwrap_or(Lang::En);
    let current = state.dir.lock().map(|d| d.clone()).unwrap_or_default();
    let mut dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(match lang {
            Lang::Ko => "설치할 폴더를 고르세요",
            Lang::En => "Choose where to install Ratatosk",
        });
    if let Some(parent) = current.parent().filter(|p| p.exists()) {
        dialog = dialog.set_directory(parent);
    }
    let Some(picked) = dialog
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
    else {
        return Ok(None);
    };
    let dir = flow::install_dir_for_pick(&picked);
    state
        .ctx
        .log
        .line(format!("location changed to {}", dir.display()));
    if let Ok(mut d) = state.dir.lock() {
        d.clone_from(&dir);
    }
    state.dir_changed.store(true, Ordering::SeqCst);
    Ok(Some(dir.display().to_string()))
}

#[tauri::command]
fn start(app: AppHandle, state: State<'_, UiState>) {
    if state.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let state = app.state::<UiState>();
        let ctx = state.ctx.clone();
        let dir = state.dir.lock().map(|d| d.clone()).unwrap_or_default();
        let result = match (ctx.mode, ctx.payload.as_ref()) {
            (Mode::Uninstall, _) | (_, None) => flow::uninstall(&dir, &ctx.log).map(|()| None),
            (mode, Some(payload)) => {
                let req = InstallRequest {
                    update: mode == Mode::Update,
                    dir: state
                        .dir_changed
                        .load(Ordering::SeqCst)
                        .then(|| dir.clone()),
                    lang: state.lang.lock().map(|l| *l).unwrap_or(Lang::En),
                    passive_window: false,
                    no_shortcuts: ctx.args.no_shortcuts,
                };
                flow::install(&ctx.exe, payload, &ctx.temp, &ctx.log, &req, |p| {
                    let _ = app.emit("progress", p);
                })
                .map(Some)
            }
        };
        let finished = match &result {
            Ok(installed) => {
                if let (Some(d), Ok(mut slot)) = (installed.clone(), state.installed.lock()) {
                    *slot = Some(d);
                }
                Finished {
                    ok: true,
                    code: "",
                    exit_code: 0,
                }
            }
            Err(f) => Finished {
                ok: false,
                code: f.code(),
                exit_code: f.exit_code(),
            },
        };
        state.busy.store(false, Ordering::SeqCst);
        let _ = app.emit("finished", finished.clone());
        if finished.ok && ctx.mode == Mode::Update {
            if let (Some(dir), Some(payload)) = (result.ok().flatten(), ctx.payload.as_ref()) {
                if ctx.args.restart {
                    flow::launch_app(
                        &dir,
                        &payload.manifest.main_binary,
                        &ctx.args.app_args,
                        &ctx.log,
                    );
                }
            }
            std::thread::sleep(Duration::from_millis(700));
            app.exit(0);
        }
    });
}

#[tauri::command]
fn open_app(app: AppHandle, state: State<'_, UiState>) {
    let dir = state
        .installed
        .lock()
        .ok()
        .and_then(|d| d.clone())
        .unwrap_or_else(|| flow::target_dir(None));
    let main = state
        .ctx
        .payload
        .as_ref()
        .map_or_else(flow::main_binary_name, |p| p.manifest.main_binary.clone());
    flow::launch_app(&dir, &main, &[], &state.ctx.log);
    app.exit(0);
}

#[tauri::command]
fn show_log(state: State<'_, UiState>) {
    let mut cmd = Command::new("explorer.exe");
    cmd.raw_arg(format!("/select,\"{}\"", state.ctx.log.path.display()));
    let _ = win::spawn_free(&mut cmd, false);
}

#[tauri::command]
fn close(app: AppHandle, state: State<'_, UiState>) {
    if !state.busy.load(Ordering::SeqCst) {
        app.exit(0);
    }
}
