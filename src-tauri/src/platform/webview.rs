//! Use the serviced system runtime whenever present. Offline Windows 10
//! images sometimes omit it. Expand the signed, unmodified Microsoft CAB
//! once, without installing a machine service or changing system settings.
use super::{bundle, hidden, root, system};
use std::{
    fs,
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    ptr,
    time::Duration,
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::RECT, Graphics::Gdi::*, Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
        UI::WindowsAndMessaging::*,
    },
};

const CAB: &str = "runtime/WebView2.cab";
const RUNTIME: &str = "Microsoft.WebView2.FixedVersionRuntime.159.0.4402.78.x64";
const BAD: &str = "无法准备 WebView2，请检查文件夹权限、剩余空间或重新解压完整安装包。";

pub fn error(reason: &str) {
    let text = reason.encode_utf16().chain([0]).collect::<Vec<_>>();
    // SAFETY: both strings are NUL terminated and alive until the call returns.
    unsafe {
        MessageBoxW(
            ptr::null_mut(),
            text.as_ptr(),
            w!("PaneTide"),
            MB_OK | MB_ICONERROR,
        );
    }
}

// There's no webview yet. Keep a small system window responsive during the
// one-time extraction. Never create a worker or a window on normal startup.
fn preparing(job: impl FnOnce() -> Result<(), String> + Send) -> Result<(), String> {
    std::thread::scope(|s| {
        let handle = s.spawn(job);
        // SAFETY: this window is owned by this thread. All messages and handles
        // are kept here and the font is released only after destroying the window.
        unsafe {
            let mut rect = RECT::default();
            SystemParametersInfoW(SPI_GETWORKAREA, 0, (&mut rect as *mut RECT).cast(), 0);
            let x = (rect.right + rect.left - 384) / 2;
            let y = (rect.top + rect.bottom - 80) / 2;
            let window = CreateWindowExW(
                WS_EX_APPWINDOW,
                w!("STATIC"),
                w!("PaneTide  ·  首次启动，正在准备显示组件…"),
                WS_POPUP | WS_BORDER | 0x201,
                x,
                y,
                384,
                80,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
            );
            let font = CreateFontW(-16, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, w!("Segoe UI"));
            if !window.is_null() {
                SendMessageW(window, WM_SETFONT, font as usize, 1);
                ShowWindow(window, SW_SHOWNORMAL);
                let mut msg = MSG::default();
                while !handle.is_finished() {
                    while PeekMessageW(&mut msg, window, 0, 0, PM_REMOVE) != 0 {
                        if msg.message != WM_CLOSE {
                            TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                    std::thread::sleep(Duration::from_millis(45));
                }
                DestroyWindow(window);
            }
            if !font.is_null() {
                DeleteObject(font);
            }
        }
        handle.join().map_err(|_| BAD)?
    })
}

fn directory(p: &Path) -> bool {
    p.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
}
fn extracted(target: &Path, hash: &str) -> bool {
    directory(target)
        && fs::read_to_string(target.join(".panetide-cab"))
            .as_deref()
            .ok()
            == Some(hash)
        && ["msedgewebview2.exe", "msedge.dll", "msedge_renderer.dll"]
            .iter()
            .all(|n| target.join(n).is_file())
}
fn execute(cmd: &mut Command) -> Result<(), String> {
    hidden(cmd);
    if cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
    {
        Ok(())
    } else {
        Err(BAD.into())
    }
}
fn fixed(base: &Path) -> Result<PathBuf, String> {
    let app = root();
    let doc = bundle::load(&app, env!("CARGO_PKG_VERSION"))?;
    let hash = doc
        .files
        .get(CAB)
        .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(BAD)?;
    let target = base.join(format!("webview2-{hash}"));
    if extracted(&target, hash) {
        return Ok(target);
    }
    fs::create_dir_all(base).map_err(|_| BAD)?;
    if !directory(base) {
        return Err(BAD.into());
    }
    let _lock = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .share_mode(0)
        .open(base.join("webview2.lock"))
        .map_err(|_| "显示组件正在准备中，请稍后重试。")?;
    if extracted(&target, hash) {
        return Ok(target);
    }
    preparing(|| {
        bundle::check_file(&app, &doc, CAB)?;
        let temp = base.join(format!(".webview2-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&temp).map_err(|_| BAD)?;
        let unpack = || -> Result<(), String> {
            execute(
                Command::new(system("expand.exe"))
                    .arg(app.join(CAB))
                    .arg("-F:*")
                    .arg(&temp),
            )?;
            let dir = temp.join(RUNTIME);
            if !directory(&dir) {
                return Err(BAD.into());
            }
            // Microsoft requires both read-only AppContainer grants for
            // unpackaged apps on Windows 10. They apply only to this runtime.
            execute(Command::new(system("icacls.exe")).arg(&dir).args([
                "/grant",
                "*S-1-15-2-1:(OI)(CI)(RX)",
                "*S-1-15-2-2:(OI)(CI)(RX)",
            ]))?;
            fs::write(dir.join(".panetide-cab"), hash).map_err(|_| BAD)?;
            if !extracted(&dir, hash) {
                return Err(BAD.into());
            }
            if directory(&target)
                && fs::read_to_string(target.join(".panetide-cab"))
                    .as_deref()
                    .ok()
                    == Some(hash)
            {
                fs::remove_dir_all(&target).map_err(|_| BAD)?;
            }
            fs::rename(&dir, &target).map_err(|_| BAD)?;
            Ok(())
        };
        let result = unpack();
        let _ = fs::remove_dir_all(temp);
        result
    })?;
    Ok(target)
}

pub fn initialize() -> Result<(), String> {
    let storage = crate::storage::location().ok_or(BAD)?;
    let base = storage.parent().ok_or(BAD)?;
    if base.exists() && !directory(base) {
        return Err(BAD.into());
    }
    let profile = base.join("webview");
    if profile.exists() && !directory(&profile) {
        return Err(BAD.into());
    }
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &profile);
    if !tauri::webview_version().is_ok_and(|v| !v.is_empty()) {
        std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", fixed(&profile)?);
    }
    Ok(())
}
