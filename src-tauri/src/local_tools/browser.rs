//! Only the user-chosen browser can service a request. Shared extension assets
//! contain no account identifiers. A separate handle binds each chat and route.
pub(crate) mod host;
#[cfg(not(target_os = "macos"))]
mod portable;
use super::*;
pub use host::Hub;
use serde_json::{json, Value};
use std::{fs, io::Write, path::PathBuf, process::Command};
use uuid::Uuid;
// Native Messaging revision is independent of the PaneTide release.
const VERSION: &str = "0.9.1";
const HOST: &str = "dev.panetide.browser";
const FILES: &[(&str, &[u8])] = &[
    (
        "manifest.json",
        include_bytes!("../../browser/manifest.json"),
    ),
    ("worker.js", include_bytes!("../../browser/worker.js")),
    ("page.js", include_bytes!("../../browser/page.js")),
    ("popup.html", include_bytes!("../../browser/popup.html")),
    ("popup.css", include_bytes!("../../browser/popup.css")),
    ("popup.js", include_bytes!("../../browser/popup.js")),
    ("icon.png", include_bytes!("../../browser/icon.png")),
];
fn extension_id() -> &'static str {
    "chiijkgnjacmdncdokgadpepkkpelcmj"
}
fn data_dir() -> Option<PathBuf> {
    #[cfg(all(feature = "ui-tests", debug_assertions))]
    if let Some(dir) = std::env::var_os("PANETIDE_QA_BROWSER") {
        let dir = PathBuf::from(dir);
        if dir.starts_with("/private/tmp")
            && dir
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("panetide-browser-"))
        {
            return Some(dir);
        }
    }
    crate::storage::location()
}
// Native Messaging starts the same executable for the macOS login. Only
// extension assets and its socket use that common root. The active account's
// bridge, permission map, grants and audit history stay separate.
fn browser_root(data: &Path) -> &Path {
    if let Some(accounts) = data
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "accounts"))
    {
        if let Some(root) = accounts
            .parent()
            .filter(|r| crate::storage::location().as_deref() == Some(*r))
        {
            return root;
        }
    }
    data
}
fn other_account_uses_browser(data: &Path) -> bool {
    let root = browser_root(data);
    let installed = |dir: &Path| dir != data && dir.join("device-packages/browser.json").is_file();
    if installed(root) {
        return true;
    }
    let accounts = root.join("accounts");
    !accounts.is_symlink()
        && fs::read_dir(accounts)
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.file_type().is_ok_and(|ty| ty.is_dir()) && installed(&e.path()))
}
fn extension(data: &Path) -> PathBuf {
    browser_root(data).join("Browser").join("PaneTide")
}
pub(crate) fn unregistered(data: &Path) -> Vec<PathBuf> {
    ["chrome", "edge"]
        .into_iter()
        .filter_map(|name| registration(data, name).ok())
        .filter(|file| {
            file.symlink_metadata()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        })
        .collect()
}
pub(crate) fn rollback(files: Vec<PathBuf>) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let expected = manifest(&exe).to_string();
    for file in files {
        if !file.is_symlink() && fs::read_to_string(&file).is_ok_and(|s| s == expected) {
            #[cfg(windows)]
            let _ = portable::unpublish(&file);
            let _ = fs::remove_file(file);
        }
    }
}
pub(crate) fn extension_missing(data: &Path) -> bool {
    extension(data)
        .symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}
pub(crate) fn discard_new(data: &Path) {
    let dir = extension(data);
    if dir.is_symlink() || browser_root(data).join("Browser").is_symlink() {
        return;
    }
    for (name, bytes) in FILES {
        let path = dir.join(name);
        if !path.is_symlink() && fs::read(&path).is_ok_and(|b| b == *bytes) {
            let _ = fs::remove_file(path);
        }
    }
    let _ = fs::remove_dir(dir);
    let _ = fs::remove_dir(browser_root(data).join("Browser"));
}
fn inventory(refresh: bool) -> Value {
    static CACHE: std::sync::Mutex<Option<Value>> = std::sync::Mutex::new(None);
    let mut guard = CACHE.lock().unwrap();
    if refresh || guard.is_none() {
        #[cfg(not(target_os = "macos"))]
        {
            *guard = Some(portable::inventory());
        }
        #[cfg(target_os = "macos")]
        {
            extern "C" {
                fn pt_browser_info() -> *mut std::ffi::c_char;
            }
            unsafe {
                let ptr = pt_browser_info();
                if ptr.is_null() {
                    return json!({});
                }
                *guard = serde_json::from_slice(std::ffi::CStr::from_ptr(ptr).to_bytes()).ok();
                libc::free(ptr.cast());
            }
        }
    }
    guard.clone().unwrap_or_default()
}
fn executable(name: &str) -> Option<PathBuf> {
    if !matches!(name, "edge" | "chrome") {
        return None;
    }
    let path = PathBuf::from(inventory(false)[name].as_str()?);
    #[cfg(target_os = "macos")]
    return path.is_dir().then_some(path);
    #[cfg(not(target_os = "macos"))]
    path.is_file().then_some(path)
}
fn installed() -> Vec<&'static str> {
    ["edge", "chrome"]
        .into_iter()
        .filter(|name| executable(name).is_some())
        .collect()
}
fn registration(data: &Path, name: &str) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    let mut base = dirs::data_local_dir().ok_or("找不到浏览器目录")?;
    #[cfg(target_os = "linux")]
    let mut base = dirs::config_dir().ok_or("找不到浏览器目录")?;
    #[cfg(windows)]
    let mut base = browser_root(data).join("Browser");
    #[cfg(target_os = "linux")]
    let path = if name == "edge" {
        "microsoft-edge"
    } else {
        "google-chrome"
    };
    #[cfg(windows)]
    let path = name;
    #[cfg(target_os = "macos")]
    let path = if name == "edge" {
        "Microsoft Edge"
    } else {
        "Google/Chrome"
    };
    // Tests must not register a native host in any real personal profile.
    if crate::storage::location().as_deref() != Some(browser_root(data)) {
        base = data.join("BrowserProfiles");
    }
    Ok(base
        .join(path)
        .join("NativeMessagingHosts")
        .join(format!("{HOST}.json")))
}
fn write_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;
    let parent = path.parent().ok_or("目录无效")?;
    let work = parent.join(format!(".{}.tmp", Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        fs::create_dir_all(parent)?;
        if !parent.symlink_metadata()?.is_dir() || path.is_symlink() {
            return Err(std::io::Error::other("invalid path"));
        }
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        options.mode(0o600);
        let mut f = options.create_new(true).write(true).open(&work)?;
        f.write_all(contents)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&work, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&work);
    }
    result.map_err(|e| format!("无法写入浏览器组件 · {e}"))
}
fn manifest(program: &Path) -> Value {
    json!({"name":HOST,"description":"PaneTide browser connection","type":"stdio","path":program,
        "allowed_origins":[format!("chrome-extension://{}/",extension_id())]})
}
fn ours(path: &Path) -> bool {
    let Some(_) = fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_file() && m.len() < 4096)
    else {
        return false;
    };
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|v| {
            v["name"] == HOST && v["allowed_origins"] == manifest(Path::new(""))["allowed_origins"]
        })
}
pub(crate) fn unregister_bundle(data: &Path, exe: &Path) -> Result<(), String> {
    for name in ["chrome", "edge"] {
        let path = registration(data, name)?;
        if ours(&path)
            && fs::read(&path)
                .ok()
                .and_then(|v| serde_json::from_slice::<Value>(&v).ok())
                .is_some_and(|v| v["path"] == json!(exe))
        {
            #[cfg(windows)]
            portable::unpublish(&path)?;
            fs::remove_file(path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
fn register(data: &Path, program: &Path, browsers: &[&str]) -> Result<(), String> {
    for name in browsers {
        let file = registration(data, name)?;
        if file.try_exists().unwrap_or(true) && !ours(&file) {
            return Err("同名浏览器连接已存在，请检查 NativeMessagingHosts".into());
        }
    }
    let dir = extension(data);
    if browser_root(data).join("Browser").is_symlink() || dir.is_symlink() {
        return Err("浏览器扩展目录不可用".into());
    }
    for (name, bytes) in FILES {
        let file = dir.join(name);
        if !file.is_symlink() && fs::read(&file).is_ok_and(|b| b == *bytes) {
            continue;
        }
        write_file(&file, bytes)?;
    }
    for name in browsers {
        let file = registration(data, name)?;
        let content = manifest(program).to_string();
        if fs::read_to_string(&file).ok().as_deref() != Some(&content) {
            write_file(&file, content.as_bytes())?;
            if fs::read_to_string(&file).ok().as_deref() != Some(&content) {
                return Err(format!("{name} 浏览器连接注册校验失败"));
            }
        }
        #[cfg(windows)]
        if crate::storage::location().as_deref() == Some(browser_root(data)) {
            portable::publish(name, &file)?
        }
    }
    Ok(())
}
fn initial_browser<'a>(found: &[&'a str], default: &str) -> Result<Option<&'a str>, String> {
    match found {
        [] => Err("未找到 Microsoft Edge 或 Google Chrome，请先安装一种浏览器".into()),
        [name] => Ok(Some(*name)),
        _ => Ok(found.iter().copied().find(|name| *name == default)),
    }
}
pub(super) fn install(data: &Path, opts: &mut Options) -> Result<(), String> {
    inventory(true);
    if let Some(name) = initial_browser(&installed(), system_default())? {
        opts.browser = name.into();
        opts.browsers.insert(name.into());
    }
    configure(data, opts)
}
pub(super) fn ready(d: &crate::Desktop, opts: &Options) -> Result<bool, String> {
    let Ok(name) = select(opts, None) else {
        return Ok(false);
    };
    if !d.browser.connected(&name) {
        return Ok(false);
    }
    verify(d.tools())?;
    // An unbound, read-only request checks a full native messaging round trip.
    // Its scope has no shared tabs and never attaches to an existing tab.
    let answer = d.browser.ask(
        &name,
        json!({"op":"browser_tabs","key":Uuid::new_v4().to_string()}),
        &AtomicBool::new(false),
    )?;
    if answer["text"].as_str().is_none() {
        return Err("浏览器扩展未正常响应，请重新连接".into());
    }
    Ok(true)
}
fn enabled(opts: &Options) -> Vec<&'static str> {
    installed()
        .into_iter()
        .filter(|n| opts.browsers.contains(*n))
        .collect()
}
fn system_default() -> &'static str {
    match inventory(false)["default"].as_str() {
        Some("edge") => "edge",
        Some("chrome") => "chrome",
        _ => "",
    }
}
pub fn select(opts: &Options, requested: Option<&str>) -> Result<String, String> {
    let available = enabled(opts);
    if let Some(name) = requested {
        return available
            .contains(&name)
            .then(|| name.to_owned())
            .ok_or("指定浏览器未启用或未安装".into());
    }
    [opts.browser.as_str(), system_default()]
        .into_iter()
        .find(|n| available.contains(n))
        .or_else(|| available.first().copied())
        .map(str::to_owned)
        .ok_or("请先在浏览器控制中启用浏览器".into())
}
pub fn configure(data: &Path, opts: &Options) -> Result<(), String> {
    let new_files = unregistered(data);
    let result = register(
        data,
        &std::env::current_exe().map_err(|_| "无法定位 PaneTide")?,
        &enabled(opts),
    )
    .and_then(|()| verify(data));
    if result.is_err() {
        rollback(new_files);
    }
    result
}

pub fn remove_disabled(data: &Path, name: &str) -> Result<(), String> {
    if other_account_uses_browser(data) {
        return Ok(());
    }
    let file = registration(data, name)?;
    if ours(&file) {
        #[cfg(windows)]
        portable::unpublish(&file)?;
        fs::remove_file(file).map_err(|_| "浏览器已停用，连接文件未能移除")?;
    }
    Ok(())
}
pub(super) fn verify(data: &Path) -> Result<(), String> {
    for (name, bytes) in FILES {
        let file = extension(data).join(name);
        if file.is_symlink() || !fs::read(file).is_ok_and(|v| v == *bytes) {
            return Err("浏览器扩展文件校验失败".into());
        }
    }
    Ok(())
}
pub fn ensure(d: &crate::Desktop, route: Uuid) -> Result<(), String> {
    let opts = d.bridge.setup_options(route, Plugin::Browser)?;
    if opts.browsers.is_empty() || enabled(&opts).is_empty() {
        return Ok(());
    }
    if !d.browser.active() {
        configure(d.tools(), &opts)?;
    }
    d.browser.start(d.tools(), route, opts.browsers)?;
    Ok(())
}
pub(super) fn reset(app: &AppHandle, remove: bool) -> Result<(), String> {
    let d = app.state::<crate::Desktop>();
    d.browser.shutdown(true);
    if !remove {
        return Ok(());
    }
    let base = d.tools();
    if other_account_uses_browser(base)
        || fs::read_dir(base.join("plugins-v2"))
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.path().join("browser.json").is_file())
    {
        return Ok(());
    }
    for name in ["edge", "chrome"] {
        let path = registration(base, name)?;
        if ours(&path) {
            #[cfg(windows)]
            portable::unpublish(&path)?;
            fs::remove_file(&path).map_err(|_| "本机已撤权，浏览器连接文件未能移除")?
        }
    }
    let dir = extension(base);
    for (name, _) in FILES {
        let file = dir.join(name);
        if file.is_file() && !file.is_symlink() {
            fs::remove_file(file).map_err(|_| "扩展文件清理失败")?
        }
    }
    let _ = fs::remove_dir(dir);
    let _ = fs::remove_dir(browser_root(base).join("Browser"));
    Ok(())
}
#[tauri::command]
pub async fn browser_control(
    state: crate::servers::Scope,
    route: Uuid,
    action: String,
    browser: Option<String>,
) -> Result<Value, String> {
    let d = state.inner().clone();
    crate::blocking(move || {
        let opts = d.bridge.setup_options(route, Plugin::Browser)?;
        let connected = || opts.browsers.iter().filter(|n| d.browser.connected(n)).collect::<Vec<_>>();
        if action == "refresh" {
            // The UI receives a notification on connect or disconnect. No
            // repeated app discovery, extension I/O or icon serialization.
            return Ok(json!({"connected":connected()}));
        }
        let icons = inventory(action == "status");
        let name = browser.as_deref().unwrap_or("");
        if !matches!(action.as_str(), "status" | "folder") {
            select(&opts,Some(name))?;
        }
        ensure(&d, route)?;
        match action.as_str() {
            "status" => {},
            "folder" => {
                #[cfg(not(target_os="macos"))]
                crate::documents::open_local(&extension(d.tools()),"open",None,None,None)?;
                #[cfg(target_os="macos")]
                open(Command::new("/usr/bin/open").arg("-R").arg(extension(d.tools())), "无法显示扩展目录")?;
            }
            "manage" => {
                configure(d.tools(), &opts)?;
                let url = if name == "edge" { "edge://extensions" } else { "chrome://extensions" };
                let app=executable(name).ok_or("未找到该浏览器")?;
                #[cfg(not(target_os="macos"))]
                portable::launch(&app,Some(url))?;
                #[cfg(target_os="macos")]
                open(Command::new("/usr/bin/open").arg("-a").arg(app).arg(url), "无法打开扩展管理，请在浏览器中打开扩展页面")?;
            }
            "release" => {
                d.browser.ask(name, json!({"op":"release_all"}), &AtomicBool::new(false))?;
            }
            _ => return Err("无效操作".into()),
        }
        Ok(json!({"browsers":installed(),"connected":connected(),"icons":icons,"preferred":select(&opts,None).ok(),"folder":extension(d.tools())}))
    }).await
}

#[cfg(target_os = "macos")]
fn open(command: &mut Command, reason: &str) -> Result<(), String> {
    if command.status().is_ok_and(|s| s.success()) {
        Ok(())
    } else {
        Err(reason.into())
    }
}

pub(super) fn site(value: &str) -> Result<String, String> {
    let u = Url::parse(value).map_err(|_| "无效网址")?;
    if u.query_pairs().any(|(k, _)| {
        matches!(
            k.to_lowercase().as_str(),
            "password" | "access_token" | "token" | "secret" | "api_key" | "otp"
        )
    }) || !u.username().is_empty()
        || u.password().is_some()
        || u.scheme() != "https"
        || u.port().is_some()
        || !u.domain().is_some_and(|d| {
            d.contains('.')
                && !d.ends_with(".localhost")
                && !d.ends_with(".local")
                && d != "tauri.localhost"
        })
    {
        return Err("请使用没有密码和自定义端口的 HTTPS 站点".into());
    }
    Ok(u.origin().ascii_serialization())
}
fn key(task: &Task<'_>) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(
        format!(
            "{}:{}:{}",
            task.owner,
            task.source.unwrap_or_default(),
            task.call.chat_id
        )
        .as_bytes(),
    );
    hash[..16].iter().map(|b| format!("{b:02x}")).collect()
}
fn ask(
    task: &Task<'_>,
    stage: &str,
    expected: Option<&Value>,
    user_approved: bool,
) -> Result<Value, String> {
    let d = crate::servers::owner(task.app, task.owner)?;
    d.browser.ask(&task.options.browser,json!({"stage":stage,"key":key(task),"op":task.call.tool,"args":task.call.args,"expected":expected,"userApproved":user_approved}),task.cancel)
}
pub(crate) fn card(task: &Task<'_>, expected: &Value) -> Result<Output, String> {
    task.check()?;
    let result = ask(task, "preview", Some(expected), false)?;
    Ok(Output {
        text: result["pointer"].to_string(),
        image: result["image"].as_str().map(str::to_owned),
    })
}
pub(super) fn plan(task: &Task<'_>) -> Result<Plan, String> {
    let op = task.call.tool.as_str();
    if op == "browser_open" {
        site(task.arg("url")?)?;
    }
    let d = crate::servers::owner(task.app, task.owner)?;
    let name = &task.options.browser;
    if !d.browser.connected(name) && !matches!(op, "browser_release" | "browser_capture") {
        let app = executable(name).ok_or("找不到目标浏览器")?;
        #[cfg(not(target_os = "macos"))]
        portable::launch(&app, None)?;
        #[cfg(target_os = "macos")]
        Command::new("/usr/bin/open")
            .arg("-g")
            .arg(app)
            .status()
            .map_err(|_| "无法打开浏览器")?;
        for _ in 0..30 {
            task.check()?;
            if d.browser.connected(name) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    if op == "browser_capture" && !task.options.capture {
        return Err("请在浏览器控制中允许网页截图".into());
    }
    if op == "browser_tabs" {
        return Ok(Plan {
            target: None,
            confirm: false,
            expected: None,
        });
    }
    let reply = ask(task, "plan", None, false)?;
    let origin = reply["origin"].as_str().ok_or("请检查浏览器扩展")?;
    let mode = task.options.sites.get(origin).copied().unwrap_or_else(|| {
        if reply["shared"] == true {
            Access::Control
        } else {
            Access::Ask
        }
    });
    if mode == Access::Block && op != "browser_release" {
        return Err("此站点禁止访问".into());
    }
    let mutation = matches!(
        op,
        "browser_click"
            | "browser_fill"
            | "browser_key"
            | "browser_hover"
            | "browser_choose"
            | "browser_upload"
            | "browser_download"
            | "browser_back"
            | "browser_forward"
            | "browser_reload"
            | "browser_close"
    );
    if mutation && mode == Access::Read {
        return Err("此站点仅允许读取".into());
    }
    let safe = matches!(op, "browser_release" | "browser_select");
    let label = reply["label"].as_str().unwrap_or("");
    let confirm = !safe
        && (mode == Access::Ask
            || (op == "browser_click"
                && (!reply["navigation"].as_bool().unwrap_or(false) || super::sensitive(label)))
            || matches!(
                op,
                "browser_upload"
                    | "browser_download"
                    | "browser_key"
                    | "browser_choose"
                    | "browser_back"
                    | "browser_forward"
                    | "browser_reload"
                    | "browser_close"
            )
            || (op == "browser_open" && mode != Access::Control));
    let target = format!(
        "{} · {origin} {label}",
        if task.options.browser == "edge" {
            "Edge"
        } else {
            "Chrome"
        }
    );
    Ok(Plan {
        target: Some(target),
        confirm,
        expected: Some(reply),
    })
}
// A file can enter a website only through a native picker on the controlling
// Mac. No website, peer, Agent, or CLI field can supply the file path.
fn upload(task: &Task<'_>, plan: &Plan) -> Result<Value, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Read;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;
    use tauri_plugin_dialog::DialogExt;
    let expected = plan.expected.as_ref().ok_or("网页尚未确认")?;
    if !plan.confirm || !expected["doc"].is_string() {
        return Err("请选择网页上传控件".into());
    }
    let origin = expected["origin"].as_str().ok_or("网页地址已变化")?;
    let path = task
        .app
        .dialog()
        .file()
        .set_title(format!("选择上传到 {origin} 的文件"))
        .blocking_pick_file()
        .ok_or("已取消选择")?
        .into_path()
        .map_err(|e| e.to_string())?;
    task.check()?;
    let file_name = path
        .file_name()
        .and_then(|v| v.to_str())
        .filter(|s| !s.starts_with('.') && !s.chars().any(char::is_control))
        .ok_or("请选择普通文件")?;
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut input = options
        .read(true)
        .open(&path)
        .map_err(|_| "无法读取所选文件")?;
    let meta = input.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > 64 * 1024 * 1024 {
        return Err("请在浏览器中直接选择此文件".into());
    }
    let d = crate::servers::owner(task.app, task.owner)?;
    let id = Uuid::new_v4();
    let mut offset = 0;
    let mut buf = vec![0; 512 * 1024];
    loop {
        task.check()?;
        let count = (meta.len() - offset).min(buf.len() as u64) as usize;
        input
            .read_exact(&mut buf[..count])
            .map_err(|_| "读取文件时内容已变化")?;
        let done = offset + count as u64 == meta.len();
        if done {
            let current = input.metadata().map_err(|e| e.to_string())?;
            if meta.len() != current.len() || meta.modified().ok() != current.modified().ok() {
                return Err("所选文件已变化，请重新选择".into());
            }
        }
        let part = json!({"id":id,"name":file_name,"size":meta.len(),"offset":offset,"start":offset==0,"done":done,"content":STANDARD.encode(&buf[..count])});
        let r=d.browser.ask(&task.options.browser,json!({"stage":"run","key":key(task),"op":"browser_upload","args":task.call.args,"expected":expected,"userApproved":true,"upload":part}),task.cancel)?;
        if done {
            return Ok(r);
        }
        offset += count as u64;
    }
}
pub(super) fn run(task: &Task<'_>, plan: Plan) -> Result<Output, String> {
    let result = if task.call.tool == "browser_upload" {
        upload(task, &plan)?
    } else {
        ask(task, "run", plan.expected.as_ref(), plan.confirm)?
    };
    let image = if task.call.tool == "browser_capture" {
        let bytes = result["image"]
            .as_str()
            .filter(|s| s.starts_with("/9j/") && s.len() <= 750000)
            .ok_or("截图无效")?;
        Some(bytes.into())
    } else {
        None
    };
    Ok(Output {
        text: result["text"]
            .as_str()
            .unwrap_or("操作已完成")
            .chars()
            .take(12000)
            .collect(),
        image,
    })
}

pub(super) fn preview(task: &Task<'_>, source: u16) -> Result<Output, String> {
    let d = crate::servers::owner(task.app, task.owner)?;
    let target = crate::preview::destination(task.app, task.owner, Some(task.call.chat_id))?;
    task.check()?;
    let port = if let Some(t) = &target {
        d.preview.open(t, source)?
    } else {
        source
    };
    let result = d.browser.ask(
        &task.options.browser,
        json!({
            "stage":"run","op":"browser_open","key":key(task),"userApproved":true,
            "args":{"url":format!("http://127.0.0.1:{port}/")}
        }),
        task.cancel,
    );
    if result.is_err() && target.is_some() && d.preview.active() == Some(port) {
        d.preview.close()
    }
    Ok(result?["text"]
        .as_str()
        .unwrap_or("已打开开发端口")
        .to_owned()
        .into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn site_scope_is_origin_only() {
        assert_eq!(
            site("https://EXAMPLE.com/login?x=y").unwrap(),
            "https://example.com"
        );
        for raw in [
            "file:///etc/passwd",
            "javascript:void(0)",
            "http://example.com",
            "https://localhost",
            "https://127.0.0.1",
            "https://user:pass@example.com",
            "https://example.com/?token=hidden",
            "https://example.com:8080/",
        ] {
            assert!(site(raw).is_err())
        }
    }
    #[test]
    fn only_the_packaged_extension_and_registered_origins() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use sha2::{Digest, Sha256};
        let manifest: Value = serde_json::from_slice(FILES[0].1).unwrap();
        let public = STANDARD.decode(manifest["key"].as_str().unwrap()).unwrap();
        let id: String = Sha256::digest(public)[..16]
            .iter()
            .flat_map(|x| [x >> 4, x & 15])
            .map(|n| (b'a' + n) as char)
            .collect();
        assert_eq!(id, extension_id());
        assert_eq!(manifest["version"], VERSION);
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        register(&dir, Path::new("/test/PaneTide"), &["edge", "chrome"]).unwrap();
        verify(&dir).unwrap();
        let link = registration(&dir, "edge").unwrap();
        assert!(link.starts_with(&dir) && ours(&link));
        fs::write(&link, b"{}").unwrap();
        assert!(register(&dir, Path::new("/test/PaneTide"), &["edge"]).is_err());
        fs::write(extension(&dir).join("worker.js"), b"modified").unwrap();
        assert!(verify(&dir).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn account_plugin_uses_the_same_native_host_without_sharing_grants() {
        let root = crate::storage::location().unwrap();
        let account = root.join("accounts").join("a".repeat(64));
        assert_eq!(browser_root(&account), root);
        assert_eq!(extension(&root), extension(&account));
        assert_ne!(
            account.join("device-packages"),
            root.join("device-packages")
        );
        assert_eq!(
            browser_root(Path::new("/qa/accounts/test")),
            Path::new("/qa/accounts/test")
        );
    }
    #[test]
    fn chooses_only_default_or_sole_browser_and_disabling_is_selective() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        assert!(initial_browser(&[], "edge").is_err());
        assert_eq!(
            initial_browser(&["chrome"], "edge").unwrap(),
            Some("chrome")
        );
        assert_eq!(
            initial_browser(&["edge", "chrome"], "chrome").unwrap(),
            Some("chrome")
        );
        assert_eq!(initial_browser(&["edge", "chrome"], "").unwrap(), None);
        configure(&dir, &Options::default()).unwrap();
        verify(&dir).unwrap();
        assert_eq!(unregistered(&dir).len(), 2);
        register(&dir, Path::new("/test/PaneTide"), &["chrome"]).unwrap();
        let chrome = registration(&dir, "chrome").unwrap();
        assert!(ours(&chrome));
        let edge = registration(&dir, "edge").unwrap();
        assert!(!edge.exists());
        fs::create_dir_all(edge.parent().unwrap()).unwrap();
        fs::write(&edge, b"foreign registration").unwrap();
        remove_disabled(&dir, "edge").unwrap();
        assert_eq!(fs::read(&edge).unwrap(), b"foreign registration");
        remove_disabled(&dir, "chrome").unwrap();
        assert!(!chrome.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
