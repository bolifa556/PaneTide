//! Native Messaging uses the current OS user's registration only.
use super::*;

pub(super) fn inventory() -> Value {
    let mut value = json!({});
    for name in ["edge", "chrome"] {
        if let Some(path) = find(name) {
            value[name] = json!(path)
        }
    }
    let default = default_browser().to_ascii_lowercase();
    if default.contains("edge") {
        value["default"] = json!("edge")
    } else if default.contains("chrome") {
        value["default"] = json!("chrome")
    }
    value
}
pub(super) fn launch(app: &Path, url: Option<&str>) -> Result<(), String> {
    use std::process::Stdio;
    let mut cmd = Command::new(app);
    if let Some(url) = url {
        cmd.arg(url);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法打开浏览器 · {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
#[cfg(target_os = "linux")]
fn find(name: &str) -> Option<PathBuf> {
    let names = if name == "edge" {
        ["microsoft-edge", "microsoft-edge-stable"]
    } else {
        ["google-chrome", "google-chrome-stable"]
    };
    ["/usr/bin", "/usr/local/bin"]
        .into_iter()
        .flat_map(|p| names.map(|n| Path::new(p).join(n)))
        .find(|p| p.is_file())
}
#[cfg(target_os = "linux")]
fn default_browser() -> String {
    Command::new("/usr/bin/xdg-settings")
        .args(["get", "default-web-browser"])
        .output()
        .ok()
        .filter(|p| p.status.success())
        .map(|p| String::from_utf8_lossy(&p.stdout).to_string())
        .unwrap_or_default()
}
#[cfg(windows)]
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
    RegKey,
};
#[cfg(windows)]
fn default_browser() -> String {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
        )
        .and_then(|k| k.get_value("ProgId"))
        .unwrap_or_default()
}
#[cfg(windows)]
fn find(name: &str) -> Option<PathBuf> {
    let (bin, folder) = if name == "chrome" {
        ("chrome.exe", r"Google\Chrome\Application")
    } else {
        ("msedge.exe", r"Microsoft\Edge\Application")
    };
    let key = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{bin}");
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        if let Ok(s) = RegKey::predef(hive)
            .open_subkey(&key)
            .and_then(|k| k.get_value::<String, _>(""))
        {
            let path = PathBuf::from(s.trim_matches('"'));
            if path.is_absolute()
                && path.is_file()
                && path
                    .file_name()
                    .is_some_and(|v| v.eq_ignore_ascii_case(bin))
            {
                return Some(path);
            }
        }
    }
    ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|r| Path::new(&r).join(folder).join(bin))
        .find(|p| p.is_absolute() && p.is_file())
}
#[cfg(windows)]
fn key(name: &str) -> String {
    let base = if name == "edge" {
        r"Microsoft\Edge"
    } else {
        r"Google\Chrome"
    };
    format!(r"Software\{base}\NativeMessagingHosts\{HOST}")
}
#[cfg(windows)]
pub(super) fn publish(name: &str, file: &Path) -> Result<(), String> {
    let (entry, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(key(name))
        .map_err(|e| format!("无法登记浏览器连接 · {e}"))?;
    let path = file.to_str().ok_or("目录名称无效")?;
    match entry.get_value::<String, _>("") {
        Ok(v) if v == path => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err("同名浏览器连接已存在，原设置已保留".into()),
    }
    entry
        .set_value("", &path)
        .map_err(|e| format!("无法保存浏览器连接 · {e}"))
}
#[cfg(windows)]
pub(super) fn unpublish(file: &Path) -> Result<(), String> {
    let base = RegKey::predef(HKEY_CURRENT_USER);
    for name in ["chrome", "edge"] {
        let path = key(name);
        if let Ok(entry) = base.open_subkey(&path) {
            if entry
                .get_value::<String, _>("")
                .ok()
                .map(PathBuf::from)
                .as_deref()
                == Some(file)
                && entry.enum_values().count() == 1
                && entry.enum_keys().next().is_none()
            {
                base.delete_subkey(path)
                    .map_err(|e| format!("无法移除浏览器连接 · {e}"))?;
            }
        }
    }
    Ok(())
}
