//! Browser-initiated Native Messaging. Private local transport, no debugging port.
//! Native messages and local frames use the same bounded length prefix.
use super::{data_dir, extension_id, VERSION};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    net::Shutdown,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
const MAX: usize = 950_000;
fn read(from: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut prefix = [0u8; 4];
    from.read_exact(&mut prefix)?;
    let len = u32::from_ne_bytes(prefix) as usize;
    if len == 0 || len > MAX {
        return Err(io::Error::other("invalid native message length"));
    }
    let mut bytes = vec![0u8; len];
    from.read_exact(&mut bytes)?;
    Ok(bytes)
}
fn send(to: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
    if bytes.is_empty() || bytes.len() > MAX {
        return Err(io::Error::other("invalid native message length"));
    }
    to.write_all(&(bytes.len() as u32).to_ne_bytes())?;
    to.write_all(bytes)?;
    to.flush()
}
fn socket(dir: &Path) -> PathBuf {
    let root = super::browser_root(dir);
    let path = root.join("browser.sock");
    // macOS sockaddr_un reserves 104 bytes including the terminating NUL.
    if path.as_os_str().len() >= 104 {
        root.join(".br")
    } else {
        path
    }
}
fn relay() -> io::Result<()> {
    let mut channel = crate::ipc::connect(socket(
        &data_dir().ok_or_else(|| io::Error::other("no home"))?,
    ))?;
    let mut outbound = channel.try_clone()?;
    thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Ok(data) = read(&mut input) {
            if send(&mut outbound, &data).is_err() {
                break;
            }
        }
        let _ = outbound.shutdown(Shutdown::Both);
    });
    let mut output = io::stdout().lock();
    while let Ok(data) = read(&mut channel) {
        send(&mut output, &data)?
    }
    Ok(())
}
pub fn as_native_host() -> bool {
    let Some(origin) = std::env::args().nth(1) else {
        return false;
    };
    if !origin.starts_with("chrome-extension://") {
        return false;
    }
    if origin == format!("chrome-extension://{}/", extension_id()) {
        let _ = relay();
    }
    true
}
struct Peer {
    writer: Mutex<crate::ipc::Stream>,
    pending: Mutex<HashMap<Uuid, mpsc::Sender<Value>>>,
}
impl Peer {
    fn write(&self, msg: &Value) -> Result<(), String> {
        send(
            &mut *self.writer.lock().unwrap(),
            msg.to_string().as_bytes(),
        )
        .map_err(|_| "浏览器已断开，勿重复提交".into())
    }
    fn close(&self) {
        let _ = self.writer.lock().unwrap().shutdown(Shutdown::Both);
        self.pending.lock().unwrap().clear();
    }
}
struct Service {
    enabled: Mutex<std::collections::BTreeSet<String>>,
    epoch: Uuid,
    socket: PathBuf,
    clients: Mutex<HashMap<String, Arc<Peer>>>,
    done: AtomicBool,
}
impl Service {
    fn stop(&self, signal: Option<&Value>) {
        // A reader may still hold an Arc while disconnecting. Retire the
        // endpoint now, and never unlink a replacement service on late drop.
        if self.done.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = crate::ipc::connect(&self.socket);
        let _ = fs::remove_file(&self.socket);
        let clients = std::mem::take(&mut *self.clients.lock().unwrap());
        for peer in clients.into_values() {
            if let Some(message) = signal {
                let _ = peer.write(message);
            }
            peer.close()
        }
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        self.stop(None)
    }
}

fn connection_changed() {
    use tauri::Emitter;
    if let Some(app) = crate::APP.get() {
        let _ = app.emit_to("main", "panetide-browser-connection", ());
    }
}

fn accept_client(mut stream: crate::ipc::Stream, service: Weak<Service>) -> io::Result<()> {
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    let start: Value = serde_json::from_slice(&read(&mut stream)?)?;
    let Some(name @ ("edge" | "chrome")) = start["browser"].as_str() else {
        return Ok(());
    };
    if start["version"] != VERSION {
        return Ok(());
    }
    let peer = Arc::new(Peer {
        writer: Mutex::new(stream.try_clone()?),
        pending: Mutex::new(HashMap::new()),
    });
    if let Some(service) = service.upgrade() {
        let allowed = service.enabled.lock().unwrap();
        if !allowed.contains(name) {
            return Ok(());
        }
        let mut known = service.clients.lock().unwrap();
        if service.done.load(Ordering::Acquire) || known.contains_key(name) {
            return Ok(());
        }
        send(
            &mut stream,
            json!({"welcome":true,"epoch":service.epoch})
                .to_string()
                .as_bytes(),
        )?;
        known.insert(name.into(), peer.clone());
    } else {
        return Ok(());
    }
    connection_changed();
    stream.set_read_timeout(None)?;
    while let Ok(data) = read(&mut stream) {
        let Ok(reply) = serde_json::from_slice::<Value>(&data) else {
            break;
        };
        let Ok(id) = serde_json::from_value::<Uuid>(reply["id"].clone()) else {
            continue;
        };
        if let Some(tx) = peer.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(reply);
        }
    }
    if let Some(service) = service.upgrade() {
        service.clients.lock().unwrap().remove(name);
        connection_changed();
    }
    peer.close();
    Ok(())
}

#[derive(Clone, Default)]
pub struct Hub(Arc<Mutex<Option<Arc<Service>>>>);
impl Hub {
    pub fn active(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }
    pub fn start(
        &self,
        dir: &Path,
        epoch: Uuid,
        enabled: std::collections::BTreeSet<String>,
    ) -> Result<(), String> {
        let mut active = self.0.lock().unwrap();
        if let Some(service) = active.as_ref() {
            service.enabled.lock().unwrap().extend(enabled);
            return Ok(());
        }
        let path = socket(dir);
        if let Ok(meta) = fs::symlink_metadata(&path) {
            #[cfg(unix)]
            let ours = {
                use std::os::unix::fs::FileTypeExt;
                meta.file_type().is_socket()
            };
            #[cfg(windows)]
            let ours = meta.is_file() && meta.len() < 48;
            if !ours || crate::ipc::connect(&path).is_ok() {
                return Err("浏览器连接已由另一个 PaneTide 窗口管理".into());
            }
            fs::remove_file(&path).map_err(|_| "无法清理过期浏览器连接")?;
        }
        let listener = crate::ipc::Listener::bind(&path)
            .map_err(|e| format!("无法建立本机浏览器连接 · {e}"))?;
        #[cfg(unix)]
        use std::os::unix::fs::PermissionsExt;
        #[cfg(unix)]
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|_| "无法保护浏览器连接")?;
        let service = Arc::new(Service {
            enabled: Mutex::new(enabled),
            epoch,
            socket: path,
            clients: Mutex::new(HashMap::new()),
            done: AtomicBool::new(false),
        });
        let weak = Arc::downgrade(&service);
        thread::spawn(move || {
            let count = Arc::new(());
            loop {
                let stream = match listener.accept() {
                    Ok((s, _)) => s,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                };
                if weak
                    .upgrade()
                    .is_none_or(|s| s.done.load(Ordering::Acquire))
                {
                    break;
                }
                if Arc::strong_count(&count) > 5 {
                    continue;
                }
                let lock = count.clone();
                let service = weak.clone();
                thread::spawn(move || {
                    let _ = accept_client(stream, service);
                    drop(lock);
                });
            }
        });
        *active = Some(service);
        Ok(())
    }
    pub fn disconnect(&self, name: &str) {
        if let Some(service) = self.0.lock().unwrap().as_ref() {
            service.enabled.lock().unwrap().remove(name);
        }
        if let Some(p) = self.peer(name) {
            let _ = p.write(&json!({"revoke":true}));
            p.close();
        }
    }
    fn peer(&self, name: &str) -> Option<Arc<Peer>> {
        self.0
            .lock()
            .unwrap()
            .as_ref()?
            .clients
            .lock()
            .unwrap()
            .get(name)
            .cloned()
    }
    pub fn connected(&self, name: &str) -> bool {
        self.peer(name).is_some()
    }
    pub fn shutdown(&self, revoke: bool) {
        if let Some(service) = self.0.lock().unwrap().take() {
            let signal = if revoke {
                json!({"revoke":true})
            } else {
                json!({"suspend":true})
            };
            service.stop(Some(&signal));
        }
    }
    pub fn ask(
        &self,
        name: &str,
        mut request: Value,
        cancel: &AtomicBool,
    ) -> Result<Value, String> {
        let peer = self
            .peer(name)
            .ok_or("请打开目标浏览器并点击 PaneTide 扩展连接")?;
        let id = Uuid::new_v4();
        request["id"] = json!(id);
        let (tx, rx) = mpsc::channel();
        peer.pending.lock().unwrap().insert(id, tx);
        let result = (|| {
            if cancel.load(Ordering::Acquire) {
                return Err("已停止".into());
            }
            peer.write(&request)?;
            let start = Instant::now();
            loop {
                if cancel.load(Ordering::Acquire) || start.elapsed() > Duration::from_secs(12) {
                    let _ = peer.write(&json!({"cancel":id}));
                    return Err("浏览器请求已停止或超时，请检查页面，勿重复提交".into());
                }
                match rx.recv_timeout(Duration::from_millis(45)) {
                    Ok(reply) if reply["ok"] == true => return Ok(reply),
                    Ok(reply) => {
                        return Err(reply["error"]
                            .as_str()
                            .unwrap_or("浏览器操作未完成")
                            .chars()
                            .take(200)
                            .collect())
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err("浏览器已断开，请检查操作结果".into())
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
        })();
        peer.pending.lock().unwrap().remove(&id);
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_native_messages() {
        assert!(read(&mut &u32::MAX.to_ne_bytes()[..]).is_err());
        let mut frame = vec![];
        send(&mut frame, b"hello").unwrap();
        assert_eq!(read(&mut frame.as_slice()).unwrap(), b"hello");
        assert!(send(&mut frame, &vec![1; MAX + 1]).is_err());
    }

    #[test]
    fn lifecycle_and_parallel_frames() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().simple().to_string());
        fs::create_dir_all(&dir).unwrap();
        let hub = Hub::default();
        let epoch = Uuid::new_v4();
        hub.start(&dir, epoch, ["edge".into()].into_iter().collect())
            .unwrap();
        let mut client = crate::ipc::connect(socket(&dir)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        send(
            &mut client,
            json!({"browser":"edge","version":VERSION})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        let welcome: Value = serde_json::from_slice(&read(&mut client).unwrap()).unwrap();
        assert_eq!(welcome["epoch"], epoch.to_string());
        assert!(hub.connected("edge") && !hub.connected("chrome"));
        let mut second = crate::ipc::connect(socket(&dir)).unwrap();
        second
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        send(
            &mut second,
            json!({"browser":"chrome","version":VERSION})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        assert!(read(&mut second).is_err());
        hub.start(
            &dir,
            epoch,
            ["edge".into(), "chrome".into()].into_iter().collect(),
        )
        .unwrap();
        let mut second = crate::ipc::connect(socket(&dir)).unwrap();
        second
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        send(
            &mut second,
            json!({"browser":"chrome","version":VERSION})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        assert!(read(&mut second).is_ok());
        assert!(hub.connected("edge") && hub.connected("chrome"));
        hub.disconnect("chrome");
        assert!(hub.connected("edge"));
        let cancel = AtomicBool::new(false);
        thread::scope(|s| {
            let a = s.spawn(|| hub.ask("edge", json!({"key":"A"}), &cancel));
            let b = s.spawn(|| hub.ask("edge", json!({"key":"B"}), &cancel));
            let messages: Vec<Value> = (0..2)
                .map(|_| serde_json::from_slice(&read(&mut client).unwrap()).unwrap())
                .collect();
            for m in messages.into_iter().rev() {
                send(
                    &mut client,
                    json!({"id":m["id"],"ok":true,"result":m["key"]})
                        .to_string()
                        .as_bytes(),
                )
                .unwrap();
            }
            assert_eq!(a.join().unwrap().unwrap()["result"], "A");
            assert_eq!(b.join().unwrap().unwrap()["result"], "B");
        });
        // Keep the old service alive across restart, as a final callback can.
        let retiring = hub.0.lock().unwrap().clone().unwrap();
        hub.shutdown(true);
        let end: Value = serde_json::from_slice(&read(&mut client).unwrap()).unwrap();
        assert_eq!(end["revoke"], true);
        assert!(!socket(&dir).exists() && !hub.active());
        hub.start(&dir, epoch, ["edge".into()].into_iter().collect())
            .unwrap();
        drop(retiring);
        let mut client = crate::ipc::connect(socket(&dir)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        send(
            &mut client,
            json!({"browser":"edge","version":VERSION})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        read(&mut client).unwrap();
        hub.shutdown(false);
        let end: Value = serde_json::from_slice(&read(&mut client).unwrap()).unwrap();
        assert_eq!(end["suspend"], true);
        assert!(!socket(&dir).exists() && !hub.active());
        fs::remove_dir(dir).unwrap();
    }
}
