//! The few Windows calls setup needs: registry, language and theme, the desktop folder, file change
//! times for progress, child processes that outlive setup, and detached cleanup.

use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, FILETIME, SYSTEMTIME, WAIT_TIMEOUT,
};
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
use windows_sys::Win32::Storage::FileSystem::{
    FileBasicInfo, FileStandardInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO,
    FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STANDARD_INFO,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Registry::{
    RegDeleteTreeW, RegGetValueW, RegSetKeyValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
    REG_SZ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
};
use windows_sys::Win32::System::SystemInformation::{GetLocalTime, GetSystemTimeAsFileTime};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, CREATE_BREAKAWAY_FROM_JOB,
    CREATE_NO_WINDOW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};
use windows_sys::Win32::UI::Shell::{FOLDERID_Desktop, SHGetKnownFolderPath};

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

// ---------- language and theme ----------

pub fn windows_is_korean() -> bool {
    // SAFETY: no arguments.
    let lang = unsafe { GetUserDefaultUILanguage() };
    lang & 0x3ff == 0x12
}

pub fn light_theme() -> bool {
    hkcu_dword(
        r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        "AppsUseLightTheme",
    )
    .is_none_or(|v| v != 0)
}

// ---------- registry ----------

fn reg_string(root: HKEY, key: &str, value: &str) -> Option<String> {
    let key_w = wide(key);
    let value_w = wide(value);
    let mut bytes: u32 = 0;
    // SAFETY: size query with null buffer; strings are NUL-terminated.
    let rc = unsafe {
        RegGetValueW(
            root,
            key_w.as_ptr(),
            value_w.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut bytes,
        )
    };
    if rc != ERROR_SUCCESS || bytes < 2 {
        return None;
    }
    let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
    // SAFETY: buffer holds `bytes` bytes.
    let rc = unsafe {
        RegGetValueW(
            root,
            key_w.as_ptr(),
            value_w.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast::<c_void>(),
            &mut bytes,
        )
    };
    if rc != ERROR_SUCCESS {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..len]))
}

fn hkcu_dword(key: &str, value: &str) -> Option<u32> {
    let key_w = wide(key);
    let value_w = wide(value);
    let mut data: u32 = 0;
    let mut bytes: u32 = 4;
    // SAFETY: 4-byte buffer for a DWORD.
    let rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key_w.as_ptr(),
            value_w.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast::<c_void>(),
            &mut bytes,
        )
    };
    (rc == ERROR_SUCCESS).then_some(data)
}

pub fn hkcu_string(key: &str, value: &str) -> Option<String> {
    reg_string(HKEY_CURRENT_USER, key, value)
}

pub fn set_hkcu_string(key: &str, value: &str, data: &str) -> std::io::Result<()> {
    let key_w = wide(key);
    let value_w = wide(value);
    let data_w = wide(data);
    // SAFETY: REG_SZ data including the terminating NUL.
    let rc = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            key_w.as_ptr(),
            value_w.as_ptr(),
            REG_SZ,
            data_w.as_ptr().cast::<c_void>(),
            (data_w.len() * 2) as u32,
        )
    };
    if rc == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(std::io::Error::from_raw_os_error(rc as i32))
    }
}

pub fn delete_hkcu_tree(key: &str) {
    let key_w = wide(key);
    // SAFETY: NUL-terminated string.
    unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, key_w.as_ptr()) };
}

/// WebView2 Runtime registration, the same places Tauri's NSIS script checks.
pub fn webview2_installed() -> bool {
    const GUID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let keys = [
        (
            HKEY_LOCAL_MACHINE,
            format!(r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{GUID}"),
        ),
        (
            HKEY_LOCAL_MACHINE,
            format!(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{GUID}"),
        ),
        (
            HKEY_CURRENT_USER,
            format!(r"Software\Microsoft\EdgeUpdate\Clients\{GUID}"),
        ),
    ];
    keys.iter().any(|(root, key)| {
        reg_string(*root, key, "pv").is_some_and(|v| !v.is_empty() && v != "0.0.0.0")
    })
}

// ---------- folders and files ----------

pub fn desktop_dir() -> Option<PathBuf> {
    let mut path: windows_sys::core::PWSTR = std::ptr::null_mut();
    // SAFETY: the shell allocates `path`; freed below.
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_Desktop, 0, std::ptr::null_mut(), &mut path) };
    if hr < 0 || path.is_null() {
        return None;
    }
    // SAFETY: NUL-terminated string from the shell.
    let len = (0..).take_while(|&i| unsafe { *path.add(i) } != 0).count();
    let slice = unsafe { std::slice::from_raw_parts(path, len) };
    let out = PathBuf::from(std::ffi::OsString::from_wide(slice));
    unsafe { CoTaskMemFree(path as *const c_void) };
    Some(out)
}

/// Current size and NTFS change time of a file, readable while another process writes it.
pub fn probe_file(path: &Path) -> Option<crate::progress::Probe> {
    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(path)
        .ok()?;
    let handle = file.as_raw_handle();
    let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    let mut standard: FILE_STANDARD_INFO = unsafe { std::mem::zeroed() };
    // SAFETY: buffers sized for the requested classes; handle is open for the call.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        ) != 0
            && GetFileInformationByHandleEx(
                handle,
                FileStandardInfo,
                (&mut standard as *mut FILE_STANDARD_INFO).cast(),
                std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
            ) != 0
    };
    ok.then(|| crate::progress::Probe {
        size: standard.EndOfFile.max(0) as u64,
        changed: basic.ChangeTime.max(0) as u64,
    })
}

/// Now, in FILETIME ticks (the unit of `probe_file`'s change time).
pub fn now_filetime() -> u64 {
    let mut ft = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    // SAFETY: writes the struct.
    unsafe { GetSystemTimeAsFileTime(&mut ft) };
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

/// Local time for log names and lines: (`20261116-011530`, `2026-11-16 01:15:30`).
pub fn local_time() -> (String, String) {
    let mut t: SYSTEMTIME = unsafe { std::mem::zeroed() };
    // SAFETY: writes the struct.
    unsafe { GetLocalTime(&mut t) };
    (
        format!(
            "{:04}{:02}{:02}-{:02}{:02}{:02}",
            t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
        ),
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
        ),
    )
}

/// True while the exe is running (Windows refuses write access to a mapped image).
pub fn exe_in_use(path: &Path) -> bool {
    match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(_) => false,
        Err(e) => e.raw_os_error() == Some(32), // ERROR_SHARING_VIOLATION
    }
}

// ---------- processes ----------

/// Image path of a process that is still running, or None (gone, or not ours to inspect).
/// Used to wait for an inner NSIS setup a killed earlier run left running.
pub fn running_process_image(pid: u32) -> Option<PathBuf> {
    // SAFETY: the handle is closed below; the buffer and its length match.
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if handle.is_null() {
        return None;
    }
    let alive = unsafe { WaitForSingleObject(handle, 0) } == WAIT_TIMEOUT;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    let named = unsafe {
        QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
    } != 0;
    unsafe { CloseHandle(handle) };
    (alive && named).then(|| PathBuf::from(std::ffi::OsString::from_wide(&buf[..len as usize])))
}

/// Starts a process that outlives us, outside any job we may be in when that is allowed.
/// The inner NSIS setup and uninstaller start this way on purpose: if setup is killed, NSIS
/// still finishes (stopping it mid-copy could leave a half-replaced install), and the next
/// setup run waits for it and redoes the steps after it.
pub fn spawn_free(cmd: &mut Command, no_window: bool) -> std::io::Result<Child> {
    let base = if no_window { CREATE_NO_WINDOW } else { 0 };
    cmd.creation_flags(base | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| cmd.creation_flags(base).spawn())
}

/// Removes `dir` a few seconds after this process exits (WebView2 keeps its data folder open
/// briefly, and a running exe cannot delete itself).
pub fn delete_after_exit(dir: &Path) {
    let script = format!(
        "ping -n 4 127.0.0.1 >nul & rmdir /s /q \"{0}\" & ping -n 6 127.0.0.1 >nul & rmdir /s /q \"{0}\"",
        dir.display()
    );
    let mut cmd = Command::new("cmd.exe");
    cmd.raw_arg("/d /c")
        .raw_arg(&script)
        .current_dir(std::env::temp_dir());
    let _ = spawn_free(&mut cmd, true);
}
