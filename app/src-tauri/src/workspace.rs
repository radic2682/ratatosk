//! Workspace files: named sets of repositories (ssh target + path) the user shares with a team
//! as JSON. The UI builds and checks the content (`app/src/core/workspaces.ts`; it never holds
//! a secret); these commands only show the native save/open dialog and write or read the file.
//! The dialogs run from Rust, so the webview has no dialog or file-system permission.

use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

/// Workspace files are small; anything bigger is not one.
pub const MAX_FILE: u64 = 1024 * 1024;

fn err(ko: &'static str, en: &'static str, detail: impl std::fmt::Display) -> String {
    let d = detail.to_string();
    let head = tr!(ko, en);
    if d.is_empty() {
        head.into()
    } else {
        format!("{head}\n\n{d}")
    }
}

/// A file name without path separators or control characters, ending in `.json`.
pub fn safe_file_name(name: &str) -> String {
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
    let base = if base.is_empty() { "workspace" } else { base };
    let base: String = base.chars().take(80).collect();
    if base.to_ascii_lowercase().ends_with(".json") {
        base
    } else {
        format!("{base}.json")
    }
}

/// Asks where to save and writes `content` there. `None` when the user cancelled.
#[tauri::command]
pub async fn workspace_save_file<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    content: String,
) -> Result<Option<String>, String> {
    if content.len() as u64 > MAX_FILE {
        return Err(err(
            "작업 공간 파일이 너무 큽니다.",
            "The workspace file is too large.",
            "",
        ));
    }
    let file = safe_file_name(&name);
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("JSON", &["json"])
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
    std::fs::write(&path, content.as_bytes())
        .map_err(|e| err("파일을 저장하지 못했습니다.", "Couldn't save the file.", e))?;
    log::info!("workspace file saved");
    Ok(Some(path.display().to_string()))
}

/// Asks for a workspace file and returns its text. `None` when the user cancelled.
#[tauri::command]
pub async fn workspace_open_file<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("JSON", &["json"])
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
    read_limited(&path).map(Some)
}

pub fn read_limited(path: &std::path::Path) -> Result<String, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| err("파일을 읽지 못했습니다.", "Couldn't read the file.", e))?;
    if meta.len() > MAX_FILE {
        return Err(err(
            "작업 공간 파일이 아닙니다. 1 MB보다 큽니다.",
            "Not a workspace file: it is larger than 1 MB.",
            "",
        ));
    }
    let bytes = std::fs::read(path)
        .map_err(|e| err("파일을 읽지 못했습니다.", "Couldn't read the file.", e))?;
    String::from_utf8(bytes).map_err(|_| {
        err(
            "작업 공간 파일이 아닙니다. 텍스트 파일이 아닙니다.",
            "Not a workspace file: it isn't text.",
            "",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names() {
        assert_eq!(safe_file_name("Team A"), "Team A.json");
        assert_eq!(safe_file_name("../../etc/passwd"), "-..-etc-passwd.json");
        assert_eq!(safe_file_name("a/b\\c:d"), "a-b-c-d.json");
        assert_eq!(safe_file_name("  "), "workspace.json");
        assert_eq!(safe_file_name("x.JSON"), "x.JSON");
        assert_eq!(safe_file_name("new\nline"), "new-line.json");
    }

    #[test]
    fn reads_small_text_files_only() {
        let dir = std::env::temp_dir().join(format!("ratatosk-ws-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ok = dir.join("w.json");
        std::fs::write(&ok, "{\"ratatoskWorkspace\":1}").unwrap();
        assert_eq!(read_limited(&ok).unwrap(), "{\"ratatoskWorkspace\":1}");
        let bin = dir.join("b.json");
        std::fs::write(&bin, [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_limited(&bin).is_err());
        let big = dir.join("big.json");
        std::fs::write(&big, vec![b' '; (MAX_FILE + 1) as usize]).unwrap();
        assert!(read_limited(&big).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
