//! Patch files: the native save / open dialogs for "패치로 저장" and "패치 적용". The dialogs run
//! from Rust, so the webview has no dialog or file-system permission. Content crosses as base64,
//! because a patch need not be UTF-8.

use base64::{engine::general_purpose::STANDARD, Engine};
use ratatosk_protocol::MAX_PATCH;
use serde::Serialize;
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

fn err(ko: &'static str, en: &'static str, detail: impl std::fmt::Display) -> String {
    let d = detail.to_string();
    let head = tr!(ko, en);
    if d.is_empty() {
        head.into()
    } else {
        format!("{head}\n\n{d}")
    }
}

/// A file name without path separators or control characters, ending in `.patch`.
pub fn safe_patch_name(name: &str) -> String {
    let base: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "\\/:*?\"<>|".contains(c) {
                '-'
            } else {
                c
            }
        })
        .collect();
    let base = base.trim().trim_matches('.').trim();
    let stem = base.strip_suffix(".patch").unwrap_or(base);
    let stem: String = stem.chars().take(80).collect();
    let stem = if stem.is_empty() { "changes" } else { &stem };
    format!("{stem}.patch")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedPatch {
    name: String,
    data: String,
    too_large: bool,
}

/// Asks where to save the patch and writes it there. `None` when the user cancelled.
#[tauri::command]
pub async fn patch_save_file<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    data: String,
) -> Result<Option<String>, String> {
    let bytes = STANDARD
        .decode(data)
        .ok()
        .filter(|b| b.len() <= MAX_PATCH)
        .ok_or_else(|| {
            err(
                "패치를 저장하지 못했습니다.",
                "Couldn't save the patch.",
                "",
            )
        })?;
    let file = safe_patch_name(&name);
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("Patch", &["patch", "diff"])
            .set_file_name(file)
            .blocking_save_file()
    })
    .await
    .map_err(|e| {
        err(
            "저장 창을 열지 못했습니다.",
            "Couldn't open the save dialog.",
            e,
        )
    })?;
    let Some(path) = picked else { return Ok(None) };
    let path = path.into_path().map_err(|e| {
        err(
            "이 위치에는 저장할 수 없습니다.",
            "Can't save to that location.",
            e,
        )
    })?;
    std::fs::write(&path, bytes)
        .map_err(|e| err("파일을 저장하지 못했습니다.", "Couldn't save the file.", e))?;
    Ok(Some(path.display().to_string()))
}

/// Asks for a patch file and reads it. `None` when the user cancelled.
#[tauri::command]
pub async fn patch_open_file<R: Runtime>(app: AppHandle<R>) -> Result<Option<OpenedPatch>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("Patch", &["patch", "diff", "mbox", "eml", "txt"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| {
        err(
            "열기 창을 열지 못했습니다.",
            "Couldn't open the file dialog.",
            e,
        )
    })?;
    let Some(path) = picked else { return Ok(None) };
    let path = path
        .into_path()
        .map_err(|e| err("이 파일은 열 수 없습니다.", "Can't open that file.", e))?;
    read_patch(&path).map(Some)
}

fn read_patch(path: &std::path::Path) -> Result<OpenedPatch, String> {
    let failed = |e| err("파일을 읽지 못했습니다.", "Couldn't read the file.", e);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if std::fs::metadata(path).map_err(failed)?.len() > MAX_PATCH as u64 {
        return Ok(OpenedPatch {
            name,
            data: String::new(),
            too_large: true,
        });
    }
    Ok(OpenedPatch {
        name,
        data: STANDARD.encode(std::fs::read(path).map_err(failed)?),
        too_large: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe() {
        assert_eq!(safe_patch_name("0001-fix.patch"), "0001-fix.patch");
        assert_eq!(safe_patch_name("../a/b:c"), "-a-b-c.patch");
        assert_eq!(safe_patch_name("..."), "changes.patch");
    }
}
