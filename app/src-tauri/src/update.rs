//! App updates, only when the UI asks (on start and from the menu).
//!
//! The endpoints and public key live in the updater config, which the release
//! script fills in; with no endpoints configured (dev builds) checks quietly
//! report "no update".

use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_updater::UpdaterExt;

pub const EV_UPDATE_PROGRESS: &str = "ratatosk://update-progress";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

impl UpdateInfo {
    fn none() -> Self {
        UpdateInfo {
            available: false,
            version: None,
            notes: None,
        }
    }
}

/// Payload of `ratatosk://update-progress`. `total` is unknown when the server
/// sends no length; `done` is set once, after the download finished.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    pub done: bool,
}

fn check_failed(e: impl std::fmt::Display) -> String {
    crate::session::with_details(
        tr!(
            "업데이트를 확인하지 못했습니다. 네트워크를 확인하세요.",
            "Couldn't check for updates. Check your network."
        ),
        &e.to_string(),
    )
}

/// Hook run right before the installer takes over. On Windows the updater
/// launches the installer and exits the process from inside
/// `download_and_install`, so nothing after it runs: this is the only place
/// to close sessions and save window state.
pub type BeforeExit = std::sync::Arc<dyn Fn() + Send + Sync>;

async fn find<R: Runtime>(
    app: &AppHandle<R>,
    before_exit: Option<BeforeExit>,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let mut builder = app.updater_builder();
    if let Some(hook) = before_exit {
        let handle = app.clone();
        builder = builder.on_before_exit(move || {
            hook();
            // What the plugin's default hook does.
            handle.cleanup_before_exit();
        });
    }
    let updater = match builder.build() {
        Ok(u) => u,
        // Not configured (dev builds): nothing to check.
        Err(tauri_plugin_updater::Error::EmptyEndpoints) => return Ok(None),
        Err(e) => {
            log::warn!("updater unavailable: {e}");
            return Ok(None);
        }
    };
    updater.check().await.map_err(|e| {
        log::warn!("update check failed: {e}");
        check_failed(e)
    })
}

pub async fn check<R: Runtime>(app: &AppHandle<R>) -> Result<UpdateInfo, String> {
    Ok(match find(app, None).await? {
        Some(u) => {
            log::info!("update available: {}", u.version);
            UpdateInfo {
                available: true,
                version: Some(u.version.clone()),
                notes: u.body.clone(),
            }
        }
        None => UpdateInfo::none(),
    })
}

/// Downloads and installs the update. On Windows the process exits inside
/// (after `before_exit`); elsewhere it returns and the caller restarts.
/// Ok(false) when there is nothing to install.
pub async fn install<R: Runtime>(
    app: &AppHandle<R>,
    before_exit: BeforeExit,
) -> Result<bool, String> {
    let Some(update) = find(app, Some(before_exit)).await? else {
        return Ok(false);
    };
    log::info!("installing update {}", update.version);
    let downloaded = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let (dl_chunk, dl_done) = (downloaded.clone(), downloaded);
    let progress_app = app.clone();
    let done_app = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                let so_far = dl_chunk.fetch_add(chunk as u64, std::sync::atomic::Ordering::Relaxed)
                    + chunk as u64;
                let _ = progress_app.emit(
                    EV_UPDATE_PROGRESS,
                    UpdateProgress {
                        downloaded: so_far,
                        total,
                        done: false,
                    },
                );
            },
            move || {
                let so_far = dl_done.load(std::sync::atomic::Ordering::Relaxed);
                let _ = done_app.emit(
                    EV_UPDATE_PROGRESS,
                    UpdateProgress {
                        downloaded: so_far,
                        total: None,
                        done: true,
                    },
                );
            },
        )
        .await
        .map_err(|e| {
            log::warn!("update install failed: {e}");
            crate::session::with_details(
                tr!(
                    "업데이트를 설치하지 못했습니다. 잠시 뒤 다시 시도하세요.",
                    "Couldn't install the update. Try again later."
                ),
                &e.to_string(),
            )
        })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_shapes() {
        assert_eq!(
            serde_json::to_value(UpdateInfo::none()).unwrap(),
            serde_json::json!({"available": false})
        );
        let p = UpdateProgress {
            downloaded: 10,
            total: Some(20),
            done: false,
        };
        assert_eq!(
            serde_json::to_value(p).unwrap(),
            serde_json::json!({"downloaded": 10, "total": 20, "done": false})
        );
    }
}
