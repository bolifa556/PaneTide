use super::bundle::{self, INDEX, SIG};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use uuid::Uuid;
const SCRIPT: &str = include_str!("update.py");
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const INVALID: &str = "更新文件不完整，请重新下载";
pub fn base() -> Result<PathBuf, String> {
    let app = std::env::current_exe().map_err(|_| INVALID)?;
    let root = app.parent().ok_or(INVALID)?;
    if root.is_symlink() || !app.file_name().is_some_and(|n| n == bundle::PROGRAM) {
        return Err("请从完整的 PaneTide 文件夹启动".into());
    }
    Ok(root.to_owned())
}
fn worker(stage: &Path, op: &str, version: &str, id: Uuid) -> Result<Command, String> {
    #[cfg(target_os = "linux")]
    let python = PathBuf::from("/usr/bin/python3");
    #[cfg(windows)]
    let python = if op == "stage" {
        super::python()
    } else {
        // Run the installed helper from a disposable location. Windows keeps
        // loaded Python DLLs locked until exit, preventing runtime upgrades.
        let root = base()?;
        let doc = bundle::load(&root, CURRENT)?;
        let tmp = stage.join("runner");
        fs::create_dir(&tmp).map_err(|_| INVALID)?;
        for name in doc.files.keys() {
            if let Some(part) = name.strip_prefix("runtime/python/") {
                if part.contains('/') {
                    return Err(INVALID.into());
                }
                bundle::check_file(&root, &doc, name)?;
                fs::copy(root.join(name), tmp.join(part)).map_err(|_| INVALID)?;
            }
        }
        tmp.join("python.exe")
    };
    let mut c = Command::new(python);
    super::hidden(&mut c);
    c.args(["-B", "-I", "-X", "utf8", "-c", SCRIPT, op])
        .arg(stage)
        .arg(version)
        .arg(std::process::id().to_string())
        .arg(id.to_string())
        .current_dir(stage)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    Ok(c)
}
fn reason(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    match s
        .lines()
        .last()
        .filter(|s| !s.is_ascii() && s.len() < 220 && !s.contains(['\\', '/']))
    {
        Some(msg) => msg.to_owned(),
        None => "未能准备更新，请检查目录和可用空间".into(),
    }
}
fn validate(stage: &Path, version: &str) -> Result<(), String> {
    let root = base()?;
    bundle::verify_all(&root, CURRENT)?;
    let target = stage.join("next");
    bundle::verify_all(&target, version)?;
    for name in [INDEX, SIG] {
        if !target.join(name).is_file() {
            return Err(INVALID.into());
        }
    }
    Ok(())
}
pub fn unpack(stage: &Path, version: &str, id: Uuid, cancel: &AtomicBool) -> Result<(), String> {
    let mut job = worker(stage, "stage", version, id)?
        .spawn()
        .map_err(|e| format!("无法启动更新程序 · {e}"))?;
    let start = Instant::now();
    loop {
        if cancel.load(Ordering::Acquire) || start.elapsed() > Duration::from_secs(180) {
            let _ = job.kill();
            let _ = job.wait();
            return Err(if cancel.load(Ordering::Acquire) {
                "已取消下载"
            } else {
                "更新解压超时"
            }
            .into());
        }
        if let Some(status) = job.try_wait().map_err(|_| INVALID)? {
            if !status.success() {
                return Err(reason(&job.wait_with_output().map_err(|_| INVALID)?.stderr));
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    validate(stage, version)
}
pub fn apply(stage: &Path, version: &str, id: Uuid) -> Result<(), String> {
    validate(stage, version)?;
    let marker = stage.join("prepared");
    if marker.exists() {
        return Err("已有安装任务".into());
    }
    let errors = stage.join("errors");
    let sink = fs::File::create_new(&errors).map_err(|_| INVALID)?;
    let mut job = worker(stage, "apply", version, id)?
        .stderr(sink)
        .spawn()
        .map_err(|e| format!("无法启动更新程序 · {e}"))?;
    let start = Instant::now();
    loop {
        if job.try_wait().map_err(|_| INVALID)?.is_some() {
            return Err(reason(&fs::read(errors).unwrap_or_default()));
        }
        if fs::read_to_string(&marker).ok().as_deref() == Some(version) {
            return Ok(());
        }
        if start.elapsed() > Duration::from_secs(60) {
            let _ = job.kill();
            let _ = job.wait();
            return Err("准备更新超时，原程序未变动".into());
        }
        std::thread::sleep(Duration::from_millis(95));
    }
}
pub fn mark(name: &str, data: &str) -> bool {
    let Some((id, rollback)) = std::env::args().skip(1).find_map(|a| {
        a.strip_prefix("--panetide-update=")
            .map(|s| (s, false))
            .or_else(|| a.strip_prefix("--panetide-rollback=").map(|s| (s, true)))
            .and_then(|(v, r)| Uuid::parse_str(v).ok().map(|u| (u, r)))
    }) else {
        return false;
    };
    let Ok(root) = base() else { return false };
    let dir = root.join(format!(".panetide-update-{id}"));
    if dir.is_symlink() || !dir.is_dir() || !dir.join("prepared").is_file() {
        return false;
    }
    if !rollback {
        if fs::read_to_string(dir.join("prepared")).ok().as_deref() != Some(CURRENT) {
            return false;
        }
        if let Ok(mut m) = fs::File::create_new(dir.join(name)) {
            use std::io::Write;
            let _ = m.write_all(data.as_bytes());
        }
    }
    if name == "healthy" {
        std::thread::spawn(move || {
            // Notify only this executable, including an update from an older helper.
            #[cfg(windows)]
            {
                use std::os::windows::ffi::OsStrExt;
                use windows_sys::Win32::UI::Shell::{
                    SHChangeNotify, SHCNE_UPDATEITEM, SHCNF_FLUSHNOWAIT, SHCNF_PATHW,
                };
                let exe = root.join(bundle::PROGRAM);
                let wide: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
                // SAFETY: SHCNF_PATHW consumes the NUL-terminated path during this call.
                unsafe {
                    SHChangeNotify(
                        SHCNE_UPDATEITEM as i32,
                        SHCNF_PATHW | SHCNF_FLUSHNOWAIT,
                        wide.as_ptr().cast(),
                        std::ptr::null(),
                    );
                }
            }
            let token = id.to_string();
            for _ in 0..100 {
                std::thread::sleep(Duration::from_millis(240));
                if fs::read_to_string(dir.join("complete")).ok().as_deref() == Some(token.as_str())
                {
                    // A running helper can briefly lock its private Python
                    // executable. Release it before removing the rest.
                    let python = dir.join("runner");
                    if python.exists() && fs::remove_dir_all(&python).is_err() {
                        continue;
                    }
                    let _ = fs::remove_dir_all(dir);
                    return;
                }
            }
        });
    }
    rollback
}
