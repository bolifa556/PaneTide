//! One on-demand accessibility adapter for the signed-in desktop session.
//! A cancelled/failed action is never retried: input may have reached its target.
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
    time::{Duration, Instant},
};

const GONE: &str = "桌面服务未响应，请检查目标窗口及系统权限";
struct Worker {
    child: Child,
    tx: ChildStdin,
    rx: mpsc::Receiver<Vec<u8>>,
    last: Instant,
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
static CURRENT: Mutex<Option<Worker>> = Mutex::new(None);
static PAUSED: AtomicBool = AtomicBool::new(false);
pub fn close() {
    if let Ok(mut slot) = CURRENT.try_lock() {
        slot.take();
    }
}
fn begin() -> Result<Worker, String> {
    #[cfg(target_os = "linux")]
    let mut cmd = Command::new("/usr/bin/python3");
    #[cfg(target_os = "linux")]
    cmd.args([
        "-I",
        "-u",
        "-c",
        concat!(
            include_str!("portal.py"),
            "\n",
            include_str!("desktop_linux.py")
        ),
    ]);
    #[cfg(windows)]
    let mut cmd = Command::new(super::root().join("plugins/PaneTide.Desktop.exe"));
    super::hidden(&mut cmd);
    let mut child = cmd
        .env_remove("WEBVIEW2_USER_DATA_FOLDER")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动桌面服务，请检查安装包 · {e}"))?;
    let tx = child.stdin.take().unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let (s, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || loop {
        let mut packet = Vec::new();
        if reader
            .by_ref()
            .take(8 * 1024 * 1024)
            .read_until(b'\n', &mut packet)
            .is_err()
            || !packet.ends_with(b"\n")
            || s.send(packet).is_err()
        {
            break;
        }
    });
    Ok(Worker {
        child,
        tx,
        rx,
        last: Instant::now(),
    })
}
pub fn call(request: Value, cancel: &AtomicBool) -> Result<Value, String> {
    let mut current = CURRENT.lock().map_err(|_| GONE)?;
    let status = request["op"] == "status";
    if request["op"] == "resume" {
        PAUSED.store(false, Ordering::Release)
    } else if !status && PAUSED.load(Ordering::Acquire) {
        return Err("电脑控制已暂停，请在插件中恢复".into());
    }
    if cancel.load(Ordering::Acquire) {
        return Err("任务已取消".into());
    }
    let mut worker = match current.take() {
        Some(mut worker) => {
            if worker.last.elapsed() < Duration::from_secs(50)
                && matches!(worker.child.try_wait(), Ok(None))
            {
                worker
            } else {
                begin()?
            }
        }
        None => begin()?,
    };
    writeln!(&mut worker.tx, "{request}").map_err(|_| GONE)?;
    let ttl = if request["op"] == "screen"
        || request["op"] == "accessibility"
        || (cfg!(target_os = "linux")
            && std::env::var_os("WAYLAND_DISPLAY").is_some()
            && request["preview"] != true)
    {
        120
    } else if status {
        15
    } else {
        9
    };
    let deadline = Instant::now() + Duration::from_secs(ttl);
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err("任务已取消".into());
        }
        match worker.rx.recv_timeout(Duration::from_millis(70)) {
            Ok(bytes) => {
                let mut reply: Value = serde_json::from_slice(&bytes).map_err(|_| GONE)?;
                worker.last = Instant::now();
                *current = Some(worker);
                if reply["paused"] == true {
                    PAUSED.store(true, Ordering::Release)
                }
                if let Some(error) = reply["error"].as_str() {
                    return Err(error.to_owned());
                }
                if status {
                    reply["paused"] = PAUSED.load(Ordering::Acquire).into()
                }
                return Ok(reply);
            }
            Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
            _ => return Err(GONE.into()),
        }
    }
}
pub fn badge(id: &str, activate: bool) -> Result<Value, String> {
    call(
        serde_json::json!({"op":"badge","app":id,"activate":activate}),
        &AtomicBool::new(false),
    )
}
