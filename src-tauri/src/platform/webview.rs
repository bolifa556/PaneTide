//! Run the signed helper only on machines that need it. WebView2 must not
//! itself be required to install or repair the component.
use super::{
    bundle,
    display::{self, folder, PIN},
    root,
};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    ptr,
    sync::OnceLock,
};
use windows_sys::{
    core::w,
    Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
};

static ACTIVE: OnceLock<PathBuf> = OnceLock::new();
const HELPER: &str = "runtime/PaneTide.Display.exe";
const ERROR: &str = "无法准备显示组件，请检查文件夹权限或重新解压 PaneTide。";
const POINTER: &str = "display.json";

pub fn error(reason: &str) {
    let text = reason.encode_utf16().chain([0]).collect::<Vec<_>>();
    // SAFETY: both strings are NUL terminated for the duration of the dialog.
    unsafe {
        MessageBoxW(
            ptr::null_mut(),
            text.as_ptr(),
            w!("PaneTide"),
            MB_OK | MB_ICONERROR,
        );
    }
}
fn valid_path(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)))
        && path.is_absolute()
        && !path.components().any(|part| part == Component::ParentDir)
        && path.ancestors().all(folder)
}
fn runtime_version(path: &Path) -> Option<String> {
    use webview2_com::{
        take_pwstr, Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString,
    };
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    if !valid_path(path) || !display::installed(path) {
        return None;
    }
    let name = HSTRING::from(path.as_os_str());
    let mut s = PWSTR::null();
    // SAFETY: the HSTRING and the result live through the call. take_pwstr
    // releases the loader-allocated result via the COM allocator.
    unsafe { GetAvailableCoreWebView2BrowserVersionString(PCWSTR(name.as_ptr()), &mut s) }.ok()?;
    let version = take_pwstr(s);
    (!version.is_empty()).then_some(version)
}
fn selected(profile: &Path) -> Option<PathBuf> {
    let file = profile.join(POINTER);
    if !file
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && display::ordinary(&m) && m.len() < 16384)
    {
        return None;
    }
    let p: PathBuf = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    (p.is_absolute()
        && p.ends_with("WebView2")
        && p.to_str()
            .is_some_and(|s| s.as_bytes().get(1) == Some(&b':')))
    .then_some(p)
}
fn profile() -> Result<PathBuf, String> {
    let data = crate::storage::location().ok_or(ERROR)?;
    let base = data.parent().ok_or(ERROR)?;
    let p = base.join("webview");
    for dir in [base, p.as_path()] {
        if !dir.exists() {
            super::create_private(dir).map_err(|_| ERROR)?;
        }
        if !folder(dir) {
            return Err(ERROR.into());
        }
    }
    Ok(p)
}
fn prompt(dest: &Path, mode: &str) -> Result<Option<PathBuf>, String> {
    let app = root();
    let doc = bundle::load(&app, env!("CARGO_PKG_VERSION"))?;
    bundle::check_file(&app, &doc, HELPER)?;
    let theme = crate::storage::location()
        .and_then(|d| {
            let p = d.join("window.json");
            if !p
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && display::ordinary(&m) && m.len() < 1024)
            {
                return None;
            }
            serde_json::from_slice::<serde_json::Value>(&fs::read(p).ok()?).ok()?["theme"].as_u64()
        })
        .filter(|n| *n < 5)
        .unwrap_or(3);
    let result = Command::new(app.join(HELPER))
        .arg(mode)
        .arg(theme.to_string())
        .arg(dest)
        .current_dir(&app)
        .output()
        .map_err(|_| ERROR)?;
    if result.status.code() == Some(2) {
        return Ok(None);
    }
    if !result.status.success() {
        return Err(ERROR.into());
    }
    let path = PathBuf::from(String::from_utf8(result.stdout).map_err(|_| ERROR)?.trim());
    if !valid_path(&path)
        || !path.ends_with("WebView2")
        || display::marker(&path).as_ref() != Some(&PIN.sha256)
        || runtime_version(&path).is_none()
    {
        return Err("安装完成后无法加载 Microsoft WebView2，请重新打开 PaneTide 修复。".into());
    }
    // Remember even a default-path repair. A stale system registration
    // must not take precedence again on the next launch.
    crate::station::save(&profile()?.join(POINTER), &path)?;
    Ok(Some(path))
}

pub struct Display {
    fixed: Option<PathBuf>,
    installed_now: bool,
}

fn updating() -> bool {
    std::env::args_os().any(|s| s.as_encoded_bytes().starts_with(b"--panetide-update="))
}
pub fn initialize() -> Result<Option<Display>, String> {
    let profile = profile()?;
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &profile);
    select(&profile, None)
}

fn select(profile: &Path, failed: Option<&Display>) -> Result<Option<Display>, String> {
    std::env::remove_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER");
    let choice = selected(profile);
    let local = display::default_path(&root());
    let old = profile.join(format!("webview2-{}", PIN.sha256));
    let available = display::choose(
        choice.as_deref(),
        || {
            !failed.is_some_and(|d| d.fixed.is_none())
                && tauri::webview_version().is_ok_and(|s| !s.is_empty())
        },
        &local,
        &old,
        |d| failed.and_then(|v| v.fixed.as_deref()) != Some(d) && runtime_version(d).is_some(),
    );
    let installed_now = available.is_none();
    let fixed = match available {
        Some(path) => path,
        None => {
            // Do not leave an unattended wizard blocking the update watchdog.
            if updating() {
                return Ok(None);
            }
            let repair = failed.is_some() || choice.is_some() || local.exists() || old.exists();
            let target = choice.as_deref().unwrap_or(&local);
            let Some(p) = prompt(target, if repair { "repair" } else { "install" })? else {
                return Ok(None);
            };
            Some(p)
        }
    };
    if let Some(ref path) = fixed {
        std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", path);
    }
    Ok(Some(Display {
        fixed,
        installed_now,
    }))
}

impl Display {
    // Wry queries the registered version before entering setup. The loader
    // can report a version even when the engine cannot create a webview.
    // Only that error may try a second runtime, and at most once.
    pub fn open(mut self, app: &tauri::AppHandle) -> bool {
        let create =
            || tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?.build();
        let first = create();
        let retry = matches!(
            first,
            Err(tauri::Error::Runtime(tauri_runtime::Error::CreateWebview(
                _
            )))
        ) && !self.installed_now;
        if first.is_err() {
            if updating() {
                return false;
            }
            if !retry {
                error("无法打开 PaneTide 窗口，请重新启动应用。");
                return false;
            }
            self = match profile().and_then(|p| select(&p, Some(&self))) {
                Ok(Some(next)) => next,
                Ok(None) => return false,
                Err(reason) => {
                    error(&reason);
                    return false;
                }
            };
            if create().is_err() {
                error("无法启动显示组件，请检查 Microsoft WebView2 和数据目录权限。");
                return false;
            }
            if let Ok(p) = profile() {
                if let Some(ref fixed) = self.fixed {
                    let _ = crate::station::save(&p.join(POINTER), fixed);
                } else {
                    let _ = fs::remove_file(p.join(POINTER));
                }
            }
        }
        if let Some(path) = self.fixed {
            let _ = ACTIVE.set(path);
        }
        true
    }
}

// Called only by an explicit Check for updates. A newer fixed release is
// accepted only when its digest arrived with a signed PaneTide release.
#[tauri::command]
pub async fn check_component() -> Result<bool, String> {
    crate::blocking(check_now).await
}
fn check_now() -> Result<bool, String> {
    let Some(dir) = ACTIVE.get() else {
        return Ok(false);
    };
    if display::marker(dir).as_ref() == Some(&PIN.sha256) {
        return Ok(false);
    }
    let Some(version) = runtime_version(dir) else {
        return Ok(false);
    };
    let parse = |s: &str| {
        s.split('.')
            .map(str::parse::<u32>)
            .collect::<Result<Vec<_>, _>>()
    };
    if !matches!((parse(&version),parse(&PIN.version)),(Ok(cur),Ok(target)) if cur<target) {
        return Ok(false);
    }
    // Windows locks the active DLLs until exit. Stage a manual upgrade
    // alongside the existing managed profile, outside the signed program tree.
    let target = profile()?.join(&PIN.version).join("WebView2");
    if selected(&profile()?).is_some_and(|p| {
        display::marker(&p).as_ref() == Some(&PIN.sha256) && runtime_version(&p).is_some()
    }) {
        return Ok(true);
    }
    Ok(prompt(&target, "update")?.is_some())
}
