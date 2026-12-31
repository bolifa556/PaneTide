//! Manual releases only. The WebView may choose when to check, download,
//! cancel or restart. It never supplies a URL, destination, shell command,
//! version or signature. The installed app is the source of the installer.
use crate::blocking;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[cfg(target_os = "macos")]
use std::time::Instant;
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const API: &str = "https://api.github.com/repos/bolifa556/PaneTide/releases/latest";
const BASE: &str = "https://github.com/bolifa556/PaneTide/releases";
#[cfg(target_os = "macos")]
const INSTALLER: &str = include_str!("../../scripts/install-macos.command");
const CANCEL: &str = "已取消下载";
// Application packages never contain the separately verified display runtime.
const MAX_SIZE: u64 = 128 * 1024 * 1024;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    published_at: Option<String>,
    body: Option<String>,
    assets: Vec<Asset>,
}
#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    digest: Option<String>,
    browser_download_url: String,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    version: String,
    size: u64,
    published: String,
    body: String,
    link: String,
    #[serde(skip)]
    url: String,
    #[serde(skip)]
    digest: String,
}
fn plan(release: Release, current: &str, arch: &str) -> Result<Option<Offer>, String> {
    if release.draft || release.prerelease {
        return Ok(None);
    }
    let tag = release.tag_name;
    let raw = tag.strip_prefix('v').unwrap_or(&tag);
    let v = Version::parse(raw).map_err(|_| "GitHub 发布的版本号无效")?;
    let from = Version::parse(current).map_err(|_| "本机版本号无效")?;
    if !v.pre.is_empty() || !v.build.is_empty() || !v.cmp_precedence(&from).is_gt() {
        return Ok(None);
    }
    let platform = match arch {
        "windows-x64" => "Windows-x64".to_string(),
        "linux-x64" => "Linux-x64".to_string(),
        "arm64" | "x86_64" => format!("macOS-{arch}"),
        _ => return Err("未找到匹配的应用平台".into()),
    };
    let name = format!("PaneTide-{v}-{platform}.zip");
    let url = format!("{BASE}/download/{tag}/{name}");
    let a = release
        .assets
        .into_iter()
        .find(|a| a.name == name && a.browser_download_url == url)
        .ok_or("此版本尚未提供适用于本机的安装包")?;
    if !(1..=MAX_SIZE).contains(&a.size) {
        return Err("安装包大小异常".into());
    }
    let hash = a
        .digest
        .as_deref()
        .and_then(|h| h.strip_prefix("sha256:"))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("GitHub 尚未提供安装包校验信息，请稍后重试")?;
    Ok(Some(Offer {
        version: v.to_string(),
        size: a.size,
        link: format!("{BASE}/tag/{tag}"),
        body: release
            .body
            .unwrap_or_default()
            .chars()
            .take(8000)
            .collect(),
        published: release
            .published_at
            .unwrap_or_default()
            .chars()
            .take(32)
            .collect(),
        url,
        digest: hash.to_ascii_lowercase(),
    }))
}

fn curl(url: &str, limit: u64) -> Command {
    #[cfg(target_os = "macos")]
    let bin = PathBuf::from("/usr/bin/curl");
    #[cfg(target_os = "linux")]
    let bin = if Path::new("/usr/bin/curl").is_file() {
        PathBuf::from("/usr/bin/curl")
    } else {
        crate::platform::root().join("runtime/bin/curl")
    };
    #[cfg(windows)]
    let bin = crate::platform::system("curl.exe");
    let mut c = Command::new(bin);
    crate::platform::hidden(&mut c);
    c.args([
        "--disable",
        "--fail",
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--location",
        "--max-redirs",
        "5",
        "--connect-timeout",
        "12",
        "--max-filesize",
        &limit.to_string(),
        "--user-agent",
        concat!("PaneTide/", env!("CARGO_PKG_VERSION")),
        "--url",
        url,
    ]);
    c.stdin(Stdio::null());
    c
}
fn connection_error(code: Option<i32>) -> String {
    match code {
        Some(28) => "连接 GitHub 超时，请稍后重试",
        Some(22) => "GitHub 暂时无法提供正式版，请稍后重试",
        Some(60) => "GitHub 的安全连接校验失败",
        Some(63) => "下载内容超出发布大小",
        _ => "暂时无法连接 GitHub，请检查网络",
    }
    .into()
}
fn check() -> Result<Option<Offer>, String> {
    let arch = match std::env::consts::ARCH {
        "aarch64" if cfg!(target_os = "macos") => "arm64",
        "x86_64" if cfg!(target_os = "macos") => "x86_64",
        "x86_64" if cfg!(windows) => "windows-x64",
        "x86_64" if cfg!(target_os = "linux") => "linux-x64",
        _ => return Err("当前系统暂不支持应用内更新".into()),
    };
    let reply = curl(API, 2 * 1024 * 1024)
        .args([
            "--max-time",
            "24",
            "-H",
            "Accept: application/vnd.github+json",
        ])
        .output()
        .map_err(|_| "无法启动系统下载服务")?;
    if !reply.status.success() {
        return Err(connection_error(reply.status.code()));
    }
    let release =
        serde_json::from_slice::<Release>(&reply.stdout).map_err(|_| "无法读取 GitHub 版本信息")?;
    plan(release, CURRENT, arch)
}

#[cfg(target_os = "macos")]
fn mac_base() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|_| "无法确认应用位置")?;
    let root = exe.ancestors().nth(4).ok_or("无法定位应用目录")?;
    let app = root.join("PaneTide.app");
    if root.is_symlink() || app.is_symlink() || exe != app.join("Contents/MacOS/panetide") {
        return Err("请将 PaneTide.app 放在可写目录后重试".into());
    }
    Ok(root.to_path_buf())
}
struct Prepared {
    root: PathBuf,
    id: Uuid,
    committed: bool,
}
impl Prepared {
    fn new() -> Result<Self, String> {
        let id = Uuid::new_v4();
        #[cfg(target_os = "macos")]
        let base = mac_base()?;
        #[cfg(not(target_os = "macos"))]
        let base = crate::platform::updates::base()?;
        let root = base.join(format!(".panetide-update-{id}"));
        crate::platform::create_private(&root).map_err(|_| "无法创建更新目录，请检查可用空间")?;
        Ok(Self {
            root,
            id,
            committed: false,
        })
    }
    #[cfg(target_os = "macos")]
    fn helper(&self, op: &str, version: &str) -> Command {
        let mut c = Command::new("/bin/bash");
        c.arg(self.root.join("install"))
            .args([op, &self.id.to_string(), version])
            .env_remove("BASH_ENV")
            .env_remove("ENV")
            .current_dir(&self.root)
            .stdin(Stdio::null());
        c
    }
}
impl Drop for Prepared {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}
#[derive(Default)]
struct Store {
    offer: Option<Offer>,
    prepared: Option<Prepared>,
    busy: Option<Arc<AtomicBool>>,
    applying: bool,
}
static STORE: std::sync::LazyLock<Mutex<Store>> = std::sync::LazyLock::new(Default::default);

#[tauri::command]
pub async fn update_check() -> Result<Option<Offer>, String> {
    {
        let mut s = STORE.lock().unwrap();
        if s.busy.is_some() || s.applying {
            return Err("正在更新，请稍后再试".into());
        }
        if s.prepared.is_some() {
            return Ok(s.offer.clone());
        }
        s.offer = None;
        s.busy = Some(Arc::new(AtomicBool::new(false)))
    }
    let result = blocking(check).await;
    let mut s = STORE.lock().unwrap();
    s.busy = None;
    if let Ok(ref offer) = result {
        s.offer = offer.clone()
    }
    result
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    received: u64,
    total: u64,
    verifying: bool,
}

fn transfer(app: &AppHandle, plan: &Offer, to: &Path, cancel: &AtomicBool) -> Result<(), String> {
    let mut child = curl(&plan.url, plan.size)
        .args([
            "--max-time",
            "900",
            "--speed-time",
            "35",
            "--speed-limit",
            "256",
            "--output",
        ])
        .arg(to)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "下载服务不可用")?;
    let mut prev = 0;
    loop {
        let size = fs::metadata(to).map(|f| f.len()).unwrap_or_default();
        if cancel.load(Ordering::Acquire) || size > plan.size {
            let _ = child.kill();
            let _ = child.wait();
            return Err(if size > plan.size {
                "下载内容超出发布大小"
            } else {
                CANCEL
            }
            .into());
        }
        if size > prev {
            let _ = app.emit_to(
                "main",
                "panetide-update-progress",
                Progress {
                    received: size,
                    total: plan.size,
                    verifying: false,
                },
            );
            prev = size
        }
        if let Some(status) = child.try_wait().map_err(|_| "下载状态不可用")? {
            if !status.success() {
                return Err(connection_error(status.code()));
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(130))
    }
    let _ = app.emit_to(
        "main",
        "panetide-update-progress",
        Progress {
            received: plan.size,
            total: plan.size,
            verifying: true,
        },
    );
    verify(to, plan)
}
fn verify(path: &Path, plan: &Offer) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|_| "无法读取安装包")?;
    let mut hasher = Sha256::new();
    let mut buf = [0; 65536];
    let mut size = 0u64;
    loop {
        let len = file.read(&mut buf).map_err(|_| "读取安装包失败")?;
        if len == 0 {
            break;
        }
        size += len as u64;
        if size > plan.size {
            break;
        }
        hasher.update(&buf[..len]);
    }
    if size != plan.size
        || hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            != plan.digest
    {
        return Err("安装包校验失败，原应用未改动".into());
    }
    Ok(())
}

// Extract only the known bundle members, by streaming each one into a file
// we create. Archive paths, permissions, links and scripts are never applied.
#[cfg(target_os = "macos")]
fn unpack(archive: &Path, root: &Path, cancel: &AtomicBool) -> Result<(), String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let contents = root.join("PaneTide.app/Contents");
    let mut remaining = 320 * 1024 * 1024u64;
    for name in [
        "Info.plist",
        "_CodeSignature/CodeResources",
        "Resources/icon.icns",
        "Resources/PaneTide-Network.ptplugin.gz",
        "MacOS/panetide",
    ] {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCEL.into());
        }
        let path = contents.join(name);
        fs::create_dir_all(path.parent().unwrap()).map_err(|_| "无法创建应用目录")?;
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(if name == "MacOS/panetide" {
                0o755
            } else {
                0o644
            })
            .open(&path)
            .map_err(|_| "无法写入更新文件")?;
        let mut child = Command::new("/usr/bin/unzip")
            .env_remove("UNZIP")
            .env_remove("UNZIPOPT")
            .arg("-p")
            .arg(archive)
            .arg(format!("PaneTide.app/Contents/{name}"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动解压服务")?;
        let n = std::io::copy(
            &mut child.stdout.take().unwrap().take(remaining + 1),
            &mut file,
        );
        if n.as_ref().is_err() || n.as_ref().is_ok_and(|v| *v > remaining) {
            let _ = child.kill();
        }
        let status = child.wait().map_err(|_| "无法读取解压结果")?;
        let n = n.map_err(|_| "无法写入安装包，请检查磁盘可用空间")?;
        if !status.success() || n == 0 || n > remaining {
            return Err("安装包不完整或格式不匹配".into());
        }
        remaining -= n;
    }
    Ok(())
}
fn download(app: &AppHandle, offer: &Offer, cancel: &AtomicBool) -> Result<Prepared, String> {
    let p = Prepared::new()?;
    let archive = p.root.join("package.zip");
    transfer(app, offer, &archive, cancel)?;
    #[cfg(not(target_os = "macos"))]
    {
        crate::platform::updates::unpack(&p.root, &offer.version, p.id, cancel)?;
        fs::remove_file(archive).map_err(|_| "无法清理下载文件")?;
    }
    #[cfg(target_os = "macos")]
    {
        unpack(&archive, &p.root, cancel)?;
        fs::remove_file(archive).map_err(|_| "无法清理下载文件")?;
        fs::write(p.root.join("install"), INSTALLER).map_err(|_| "无法准备安装程序")?;
        let status = p
            .helper("verify-update", &offer.version)
            .output()
            .map_err(|_| "无法启动签名验证")?;
        if !status.status.success() {
            return Err(verification_error(&status.stderr));
        }
    }
    Ok(p)
}
#[cfg(target_os = "macos")]
fn verification_error(data: &[u8]) -> String {
    String::from_utf8_lossy(data)
        .lines()
        .rev()
        .find(|s| !s.is_ascii() && !s.contains('/') && s.len() < 200)
        .unwrap_or("安装包或应用签名验证失败，已保留原版本")
        .to_owned()
}
#[tauri::command]
pub async fn update_download(app: AppHandle) -> Result<(), String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let offer = {
        let mut s = STORE.lock().unwrap();
        if s.busy.is_some() || s.applying {
            return Err("正在更新".into());
        }
        if s.prepared.is_some() {
            return Ok(());
        }
        let offer = s.offer.clone().ok_or("请先检查更新")?;
        s.busy = Some(cancel.clone());
        offer
    };
    let worker = cancel.clone();
    let result = blocking(move || download(&app, &offer, &worker)).await;
    let mut s = STORE.lock().unwrap();
    s.busy = None;
    if cancel.load(Ordering::Acquire) {
        return Err(CANCEL.into());
    }
    s.prepared = Some(result?);
    Ok(())
}
#[tauri::command]
pub fn update_cancel() {
    let mut s = STORE.lock().unwrap();
    if !s.applying {
        if let Some(job) = &s.busy {
            job.store(true, Ordering::Release)
        }
        s.prepared = None
    }
}
#[cfg(not(target_os = "macos"))]
fn launch(p: &mut Prepared, version: &str) -> Result<(), String> {
    crate::platform::updates::apply(&p.root, version, p.id)?;
    p.committed = true;
    Ok(())
}
#[cfg(target_os = "macos")]
fn launch(p: &mut Prepared, version: &str) -> Result<(), String> {
    // Recreate the trusted program rather than using an installer from the
    // archive. This remains in the same private directory on the app volume.
    if fs::read(p.root.join("install")).ok().as_deref() != Some(INSTALLER.as_bytes()) {
        return Err("安装程序发生变化，请重新下载".into());
    }
    let ready = p.root.join("prepared");
    if ready.exists() {
        return Err("已有安装任务".into());
    }
    let errors = p.root.join("errors");
    let stderr = fs::File::create(&errors).map_err(|_| "更新目录不可用")?;
    let mut child = p
        .helper("apply-update", version)
        .arg(std::process::id().to_string())
        .stdout(Stdio::null())
        .stderr(stderr)
        .spawn()
        .map_err(|_| "无法启动更新程序")?;
    let start = Instant::now();
    loop {
        if child.try_wait().map_err(|_| "无法确认更新状态")?.is_some() {
            return Err(verification_error(&fs::read(&errors).unwrap_or_default()));
        }
        if fs::read_to_string(&ready).ok().as_deref() == Some(version) {
            p.committed = true;
            return Ok(());
        }
        if start.elapsed() > Duration::from_secs(40) {
            // Still staging. The shell has not yet been allowed to swap apps.
            let _ = child.kill();
            let _ = child.wait();
            return Err("准备安装超时，原应用未改动".into());
        }
        std::thread::sleep(Duration::from_millis(80))
    }
}
#[tauri::command]
pub async fn update_restart(app: AppHandle, confirmed: bool) -> Result<(), String> {
    let (mut p, version) = {
        let mut s = STORE.lock().unwrap();
        if s.applying || s.busy.is_some() {
            return Err("正在处理更新".into());
        }
        if !confirmed && crate::background::has_jobs() {
            return Err("任务尚未完成".into());
        }
        let version = s.offer.as_ref().ok_or("请先检查更新")?.version.clone();
        let p = s.prepared.take().ok_or("请先下载更新")?;
        s.applying = true;
        (p, version)
    };
    let result = blocking(move || launch(&mut p, &version)).await;
    if result.is_ok() {
        app.exit(0)
    } else {
        STORE.lock().unwrap().applying = false
    }
    result
}
#[cfg(target_os = "macos")]
fn mark(name: &str, data: &str) {
    let id = std::env::args().skip(1).find_map(|a| {
        a.strip_prefix("--panetide-update=")
            .and_then(|v| Uuid::parse_str(v).ok())
    });
    let (Some(id), Ok(base)) = (id, mac_base()) else {
        return;
    };
    let dir = base.join(format!(".panetide-update-{id}"));
    if dir.is_symlink()
        || base.is_symlink()
        || fs::read_to_string(dir.join("prepared")).ok().as_deref() != Some(CURRENT)
    {
        return;
    }
    if std::env::current_exe().ok() != Some(base.join("PaneTide.app/Contents/MacOS/panetide")) {
        return;
    }
    if let Ok(mut out) = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(name))
    {
        use std::io::Write;
        let _ = out.write_all(data.as_bytes());
        if name == "healthy" {
            std::thread::spawn(move || {
                let app = base.join("PaneTide.app");
                let _ = std::process::Command::new("/usr/bin/touch")
                    .arg("-c")
                    .arg(&app)
                    .status();
                let _ = std::process::Command::new("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
                    .arg("-f").arg(app).status();
            });
        }
    }
}
pub fn starting() {
    #[cfg(not(target_os = "macos"))]
    crate::platform::updates::mark("starting", &std::process::id().to_string());
    #[cfg(target_os = "macos")]
    mark("starting", &std::process::id().to_string())
}
#[tauri::command]
pub fn update_health(app: tauri::AppHandle) -> bool {
    let result = record_health();
    tauri::async_runtime::spawn_blocking(move || crate::accounts::healthy(&app));
    result
}
fn record_health() -> bool {
    #[cfg(not(target_os = "macos"))]
    return crate::platform::updates::mark("healthy", CURRENT);
    #[cfg(target_os = "macos")]
    {
        mark("healthy", CURRENT);
        std::env::args().any(|v| v == "--panetide-rollback")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn release(tag: &str) -> Release {
        let name = format!("PaneTide-{}-macOS-arm64.zip", tag.trim_start_matches('v'));
        Release {
            tag_name: tag.into(),
            draft: false,
            prerelease: false,
            published_at: None,
            body: Some("改进".into()),
            assets: vec![Asset {
                name: name.clone(),
                size: 3,
                digest: Some(
                    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
                        .into(),
                ),
                browser_download_url: format!("{BASE}/download/{tag}/{name}"),
            }],
        }
    }
    #[test]
    fn versions_and_release_channels() {
        let check = |r| plan(r, "0.9.0", "arm64");
        for tag in ["v0.9.0", "0.8.9", "v1.0.0-beta.2"] {
            assert!(check(release(tag)).unwrap().is_none())
        }
        let mut r = release("v0.10.0");
        r.prerelease = true;
        assert!(check(r).unwrap().is_none());
        assert_eq!(
            check(release("v0.10.0")).unwrap().unwrap().version,
            "0.10.0"
        );
        assert!(check(release("../../another")).is_err());
        let mut r = release("v0.10.0");
        r.assets[0].browser_download_url = "https://example.org/file".into();
        assert!(check(r).is_err());
        let mut r = release("v0.10.0");
        r.assets[0].digest = None;
        assert!(check(r).is_err());
        assert!(plan(release("0.11.0"), "0.10.0", "x86_64").is_err());
    }
    #[test]
    fn checks_download_bytes_and_length_before_extracting() {
        let f = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let p = plan(release("v0.10.0"), "0.9.0", "arm64").unwrap().unwrap();
        fs::write(&f, b"abc").unwrap();
        verify(&f, &p).unwrap();
        for invalid in ["abd", "ab", "abcd"] {
            fs::write(&f, invalid).unwrap();
            assert!(verify(&f, &p).is_err())
        }
        fs::remove_file(f).unwrap()
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn stream_only_bundle_files() {
        let base = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let archive = base.join("test.zip");
        let scratch = base.join("input");
        for name in [
            "Info.plist",
            "_CodeSignature/CodeResources",
            "Resources/icon.icns",
            "Resources/PaneTide-Network.ptplugin.gz",
            "MacOS/panetide",
        ] {
            let f = scratch.join("PaneTide.app/Contents").join(name);
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(f, "file").unwrap();
        }
        fs::write(scratch.join("install"), "never extract").unwrap();
        assert!(Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--norsrc", "--noextattr"])
            .arg(&scratch)
            .arg(&archive)
            .status()
            .unwrap()
            .success());
        let out = base.join("out");
        assert!(unpack(&archive, &out, &AtomicBool::new(true)).is_err());
        unpack(&archive, &out, &AtomicBool::new(false)).unwrap();
        assert!(!out.join("install").exists());
        assert!(out.join("PaneTide.app/Contents/MacOS/panetide").is_file());
        assert!(unpack(&archive, &out, &AtomicBool::new(false)).is_err());
        fs::remove_dir_all(base).unwrap()
    }
}
