//! The optional transport only sees encrypted frames. Installed bundles are
//! checked both on import and before launching. The main app never fetches a
//! binary. A direct-only pairing never launches this process.
use super::*;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::Notify,
};
use zeroize::Zeroizing;

const VERSION: &str = "1.1.0";
#[cfg(windows)]
const BINARY: &str = "panetide-network.exe";
#[cfg(unix)]
const BINARY: &str = "panetide-network";
// The installed 1.1 component sends plain text rather than event codes.
pub(super) const DIAL_FAILED: &str = "公网连接暂不可用";
const EXCHANGE_FAILED: &str = "公网配对未完成，请核对配对码和网络";
#[derive(Clone, Serialize, Deserialize, Default, PartialEq)]
struct Config {
    endpoint: String,
    relay: Option<String>,
    #[serde(default)]
    public: bool,
}
#[derive(Default)]
pub struct Internet {
    config: Mutex<Config>,
    error: Mutex<Option<String>>,
    worker: AtomicBool,
    running: AtomicBool,
    pub(super) updated: Notify,
    paths: Mutex<HashMap<String, bool>>,
    changing: Mutex<()>,
}
fn file(dir: &Path) -> PathBuf {
    dir.join("network-v1").join(BINARY)
}
fn config_file(dir: &Path) -> PathBuf {
    dir.join("network-v1").join("config.json")
}
// A signed release carries the matching compressed transport. Unpack only
// on explicit installation, without a remote host, file chooser or updater.
fn executable() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| e.to_string())
}
fn package(exe: &Path) -> Result<PathBuf, String> {
    #[cfg(not(target_os = "macos"))]
    let p = {
        use crate::platform::bundle;
        let root = exe.parent().ok_or("无法定位应用")?;
        let doc = bundle::load(root, env!("CARGO_PKG_VERSION"))?;
        let name = "plugins/PaneTide-Network.ptplugin.gz";
        bundle::check_file(root, &doc, name)?;
        root.join(name)
    };
    #[cfg(target_os = "macos")]
    let p = exe
        .ancestors()
        .nth(2)
        .ok_or("无法定位网络增强组件")?
        .join("Resources/PaneTide-Network.ptplugin.gz");
    if !p
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() < 64 * 1024 * 1024)
    {
        return Err("缺少网络增强组件，请使用完整的 PaneTide 安装包".into());
    }
    Ok(p)
}
fn unpack(input: &Path, temp: &Path) -> Result<(), String> {
    use std::io::Read;
    let file = fs::File::open(input).map_err(|e| format!("读取网络组件失败 · {e}"))?;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(temp)
        .map_err(|e| format!("创建网络组件失败 · {e}"))?;
    let mut stream = flate2::read::GzDecoder::new(file).take(64 * 1024 * 1024);
    let size =
        std::io::copy(&mut stream, &mut output).map_err(|e| format!("解压网络组件失败 · {e}"))?;
    if size == 0 || stream.limit() == 0 {
        return Err("网络组件大小异常".into());
    }
    output
        .sync_all()
        .map_err(|e| format!("保存网络组件失败 · {e}"))
}
#[cfg(target_os = "macos")]
fn verify(path: &Path, exe: &Path) -> Result<(), String> {
    let rule = Command::new("/usr/bin/codesign")
        .args(["-dr-"])
        .arg(exe)
        .output()
        .map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&rule.stdout);
    let hash = text
        .trim()
        .strip_prefix(
            "designated => identifier \"dev.panetide.desktop\" and certificate leaf = H\"",
        )
        .and_then(|s| s.strip_suffix('"'))
        .filter(|s| s.len() == 40 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("请使用固定签名的 PaneTide 安装网络增强")?;
    let requirement =
        format!("=identifier \"dev.panetide.desktop.network\" and certificate leaf = H\"{hash}\"");
    let checked = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", "-R", &requirement])
        .arg(path)
        .output()
        .map_err(|e| e.to_string())?;
    if !checked.status.success() {
        return Err("网络组件签名不匹配，未运行".into());
    }
    verify_version(path)
}
#[cfg(not(target_os = "macos"))]
fn verify(path: &Path, exe: &Path) -> Result<(), String> {
    use crate::platform::bundle;
    let root = exe.parent().ok_or("无法定位应用")?;
    let doc = bundle::load(root, env!("CARGO_PKG_VERSION"))?;
    if path.is_symlink() || !path.is_file() || bundle::digest(path)? != doc.network {
        return Err("网络组件签名不匹配，请重新安装网络增强".into());
    }
    verify_version(path)
}
fn verify_version(path: &Path) -> Result<(), String> {
    let mut cmd = Command::new(path);
    crate::platform::hidden(&mut cmd);
    let probe = cmd
        .arg("--policy-version")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if !probe.status.success() || String::from_utf8_lossy(&probe.stdout).trim() != VERSION {
        return Err("请更新网络增强组件，旧版本不支持中继策略".into());
    }
    Ok(())
}
fn credentials(dir: &Path, id: &str) -> Result<secure::Key, String> {
    secure::identity(dir, &format!("{id}.internet"))
}
fn install(dir: &Path, id: &str, exe: &Path) -> Result<Config, String> {
    let input = package(exe)?;
    let bin = file(dir);
    let root = bin.parent().unwrap();
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    if root.is_symlink() {
        return Err("网络组件目录无效".into());
    }
    let temp = root.join(format!(
        "{}{}",
        Uuid::new_v4(),
        std::env::consts::EXE_SUFFIX
    ));
    let result = (|| {
        unpack(&input, &temp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temp, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        verify(&temp, exe)?;
        let secret = credentials(dir, id)?;
        let mut command = Command::new(&temp);
        crate::platform::hidden(&mut command);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法运行网络组件 · {e}"))?;
        let init = Zeroizing::new(json!({"secret":*secret,"port":0,"token":""}).to_string());
        writeln!(child.stdin.take().unwrap(), "{}", *init).map_err(|e| e.to_string())?;
        use wait_timeout::ChildExt;
        if child
            .wait_timeout(Duration::from_secs(6))
            .map_err(|e| e.to_string())?
            .is_none()
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err("组件自检超时".into());
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let value = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !out.status.success() || !valid_endpoint(&value) {
            return Err("组件自检失败".into());
        }
        let cfg = Config {
            endpoint: value,
            relay: None,
            public: false,
        };
        let staged = root.join(format!("{}.json", Uuid::new_v4()));
        station::save(&staged, &cfg)?;
        if let Err(e) = fs::rename(&temp, &bin) {
            let _ = fs::remove_file(&staged);
            return Err(format!("无法安装网络组件 · {e}"));
        }
        if let Err(e) = fs::rename(&staged, config_file(dir)) {
            let _ = fs::remove_file(&bin);
            let _ = fs::remove_file(&staged);
            return Err(format!("无法保存网络组件配置 · {e}"));
        }
        Ok(cfg)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
        let _ = fs::remove_dir(root);
    }
    result
}
fn valid_endpoint(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
impl Internet {
    pub fn load(dir: &Path) -> Self {
        let mut config: Config = if file(dir).is_file() {
            station::read(&config_file(dir)).unwrap_or_default()
        } else {
            Config::default()
        };
        if let Some(url) = config.relay.as_deref() {
            config.relay = relay(url).ok().flatten();
        }
        Self {
            config: Mutex::new(config),
            ..Default::default()
        }
    }
    pub fn id(&self) -> Option<String> {
        let id = self.config.lock().unwrap().endpoint.clone();
        valid_endpoint(&id).then_some(id)
    }
    pub fn view(&self) -> Value {
        let cfg = self.config.lock().unwrap().clone();
        json!({
            "installed":valid_endpoint(&cfg.endpoint),"version":VERSION,
            "running":self.running.load(Ordering::Acquire),"relay":cfg.relay,"public":cfg.public,
            "error":self.error.lock().unwrap().clone()
        })
    }
    pub fn path(&self, wan: Option<&str>) -> &'static str {
        match wan.and_then(|id| self.paths.lock().unwrap().get(id).copied()) {
            Some(true) if self.config.lock().unwrap().public => "公共中继",
            Some(true) => "自定义中继",
            Some(false) => "P2P 直连",
            None => "网络增强",
        }
    }
}
fn relay(input: &str) -> Result<Option<String>, String> {
    if input.trim().is_empty() {
        return Ok(None);
    }
    let url = tauri::Url::parse(input.trim()).map_err(|_| "请输入 HTTPS 中继地址")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("请填写不含账号、路径或参数的 HTTPS 地址".into());
    }
    Ok(Some(url.to_string()))
}

#[tauri::command]
pub async fn network_plugin(
    state: tauri::State<'_, Desktop>,
    action: String,
    url: Option<String>,
    public: Option<bool>,
) -> Result<(), String> {
    let node = state.node()?;
    let copy = node.clone();
    let removed = action != "install";
    crate::blocking(move || {
        let _guard = copy.internet.changing.lock().unwrap();
        let dir = &copy.station.dir;
        let mut cfg = copy.internet.config.lock().unwrap().clone();
        match action.as_str() {
            "install" if !valid_endpoint(&cfg.endpoint) => {
                cfg = install(dir, &copy.station.id, &executable()?)?
            }
            "configure" if valid_endpoint(&cfg.endpoint) => {
                cfg.public = public.unwrap_or(false);
                if cfg.public && url.as_deref().is_some_and(|u| !u.is_empty()) {
                    return Err("请选择一种中继方式".into());
                }
                cfg.relay = relay(url.as_deref().unwrap_or_default())?;
                station::save(&config_file(dir), &cfg)?;
            }
            "uninstall" => {
                let bin = file(dir);
                let removed = bin.with_file_name(Uuid::new_v4().to_string());
                let present = bin.exists();
                if present {
                    fs::rename(&bin, &removed).map_err(|e| format!("无法卸载网络组件 · {e}"))?;
                }
                if let Err(e) = fs::remove_file(config_file(dir)) {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        if present {
                            let _ = fs::rename(&removed, &bin);
                        }
                        return Err(format!("无法移除网络组件配置 · {e}"));
                    }
                }
                if present {
                    let _ = fs::remove_file(removed);
                }
                let _ = fs::remove_dir(bin.parent().unwrap());
                cfg = Config::default();
            }
            _ => return Err("无效的网络组件操作".into()),
        }
        *copy.internet.config.lock().unwrap() = cfg;
        *copy.internet.error.lock().unwrap() = None;
        Ok(())
    })
    .await?;
    if removed {
        node.close_plugin_paths()
    }
    node.internet.updated.notify_one();
    node.publish();
    node.start_internet();
    Ok(())
}

impl Node {
    fn close_plugin_paths(&self) {
        let uninstalled = self.internet.id().is_none();
        let book = self.book.lock().unwrap();
        for (id, links) in self.links.lock().unwrap().iter() {
            let auto_only = uninstalled && !book.peers.get(id).is_some_and(|p| p.direct);
            for link in links {
                if link.kind == PathKind::Internet || (link.kind == PathKind::Direct && auto_only) {
                    link.close()
                }
            }
        }
    }
    pub fn start_internet(self: &Arc<Self>) {
        if self.internet.id().is_none() || self.closing.load(Ordering::Acquire) {
            return;
        }
        if self.internet.worker.swap(true, Ordering::AcqRel) {
            self.internet.updated.notify_one();
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                if this.closing.load(Ordering::Acquire) || this.internet.id().is_none() {
                    break;
                }
                let (config, routes) = this.routes();
                if routes.is_none() {
                    this.internet.updated.notified().await;
                    continue;
                }
                let result = this.drive(config).await;
                this.internet.running.store(false, Ordering::Release);
                this.internet.paths.lock().unwrap().clear();
                if let Err(reason) = result {
                    *this.internet.error.lock().unwrap() = Some(reason.clone());
                    this.notice(&reason);
                    this.changed();
                    tokio::select! {_=this.internet.updated.notified()=>{},_=tokio::time::sleep(Duration::from_secs(30))=>{}}
                } else {
                    this.changed();
                }
            }
            this.internet.worker.store(false, Ordering::Release);
        });
    }
    fn routes(&self) -> (Config, Option<Value>) {
        let cfg = self.internet.config.lock().unwrap().clone();
        if self.station.config().private_network {
            return (cfg, None);
        }
        let pair = self
            .pair
            .lock()
            .unwrap()
            .as_ref()
            // Don't start a worker for a pairing already awaiting confirmation.
            // A running worker may itself be carrying the pending confirmation.
            .filter(|p| {
                p.valid()
                    && (self.internet.running.load(Ordering::Acquire)
                        || (!p.waiting && p.candidate.is_none()))
            })
            .map(|p| json!({"code":&*p.code,"offer":p.offer}));
        let mut allow = Vec::new();
        let mut dial = vec![];
        let records = self.book.lock().unwrap().peers.clone();
        for (id, record) in records {
            if let Some(endpoint) = record.wan.filter(|s| valid_endpoint(s)) {
                // Avoid a public relay when a local or SSH route already works.
                if let Some(link) = self.best(&id) {
                    if link.kind != PathKind::Internet && !self.connected(&id, PathKind::Internet) {
                        continue;
                    }
                } else if self.station.id < id {
                    dial.push(endpoint.clone())
                }
                allow.push(endpoint)
            }
        }
        let needed = pair.is_some() || !allow.is_empty();
        (
            cfg,
            needed.then(|| json!({"pair":pair,"allow":allow,"dial":dial})),
        )
    }
    async fn drive(self: &Arc<Self>, cfg: Config) -> Result<(), String> {
        // Give existing SSH and DNS-SD a head start.
        tokio::time::sleep(Duration::from_millis(3600)).await;
        let (policy, paths) = self.routes();
        if paths.is_none()
            || policy != cfg
            || self.internet.id().is_none()
            || self.closing.load(Ordering::Acquire)
        {
            return Ok(());
        }
        let path = file(&self.station.dir);
        let id = self.station.id.clone();
        let dir = self.station.dir.clone();
        let secret = tokio::task::spawn_blocking(move || {
            verify(&path, &executable()?)?;
            credentials(&dir, &id)
        })
        .await
        .map_err(|e| e.to_string())??;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let token = Uuid::new_v4().simple().to_string();
        let (policy, paths) = self.routes();
        // Another route may already be waiting for the user's confirmation.
        // Keep existing workers alive when they own that very confirmation.
        if paths
            .as_ref()
            .is_some_and(|p| p["allow"].as_array().is_some_and(Vec::is_empty))
            && self
                .pair
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|p| p.waiting || p.candidate.is_some())
        {
            self.internet.updated.notified().await;
            return Ok(());
        }
        if paths.is_none() || policy != cfg || self.closing.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut program = Command::new(file(&self.station.dir));
        crate::platform::hidden(&mut program);
        let mut child = tokio::process::Command::from(program)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut input = child.stdin.take().unwrap();
        let mut events = BufReader::new(child.stdout.take().unwrap()).lines();
        let init = Zeroizing::new(
            json!({"secret":*secret,"port":port,"token":token,"relay":cfg.relay,"public":cfg.public}).to_string()
                + "\n",
        );
        input
            .write_all(init.as_bytes())
            .await
            .map_err(|_| "组件未运行")?;
        self.internet.running.store(true, Ordering::Release);
        *self.internet.error.lock().unwrap() = None;
        self.changed();
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.tick().await;
        let permits = Arc::new(Semaphore::new(16));
        loop {
            let (next, routes) = self.routes();
            if next.endpoint != cfg.endpoint
                || cfg.public != next.public
                || cfg.relay != next.relay
                || self.closing.load(Ordering::Acquire)
            {
                break;
            }
            let Some(routes) = routes else { break };
            input
                .write_all((routes.to_string() + "\n").as_bytes())
                .await
                .map_err(|_| "网络组件已退出")?;
            tokio::select! {
                _ = interval.tick() => {},
                _ = self.internet.updated.notified() => {},
                result = listener.accept() => {
                    let (stream,_) = result.map_err(|e|e.to_string())?;
                    let Ok(guard) = permits.clone().try_acquire_owned() else {continue};
                    let (this,token) = (self.clone(),token.clone());
                    tokio::spawn(async move {
                        let _guard = guard;
                        let _ = this.receive_internet(stream,token).await;
                    });
                },
                event = events.next_line() => {
                    let line = event.map_err(|_|"无法读取网络状态")?.ok_or("网络组件已停止")?;
                    self.internet_event(&line)?;
                }
            }
        }
        drop(input);
        let _ = tokio::time::timeout(Duration::from_millis(600), child.wait()).await;
        Ok(())
    }
    fn internet_event(&self, line: &str) -> Result<(), String> {
        let e: Value = serde_json::from_str(line).map_err(|_| "网络组件版本不匹配")?;
        match e["type"].as_str() {
            Some("notice") => {
                let text = e["text"].as_str().unwrap_or("中继不可用");
                self.notice(text);
                // A failed invitation says nothing about plugin health.
                if !matches!(text, DIAL_FAILED | EXCHANGE_FAILED) {
                    *self.internet.error.lock().unwrap() = Some(text.into());
                    self.changed()
                }
            }
            Some("path") => {
                if let (Some(id), Some(relay)) = (e["id"].as_str(), e["relay"].as_bool()) {
                    self.internet.paths.lock().unwrap().insert(id.into(), relay);
                    *self.internet.error.lock().unwrap() = None;
                    self.changed()
                }
            }
            _ => {}
        }
        Ok(())
    }
    async fn receive_internet(
        self: &Arc<Self>,
        mut stream: TcpStream,
        token: String,
    ) -> Result<(), String> {
        #[derive(Deserialize)]
        struct Header {
            token: String,
            id: String,
            pair: bool,
            outgoing: bool,
        }
        let header: Header = tokio::time::timeout(Duration::from_secs(3), async {
            let size = stream.read_u16().await.map_err(|_| "连接已中断")? as usize;
            if size > 1024 {
                return Err("消息过大");
            }
            let mut data = vec![0; size];
            stream
                .read_exact(&mut data)
                .await
                .map_err(|_| "网络组件未响应")?;
            serde_json::from_slice(&data).map_err(|_| "无法验证组件")
        })
        .await
        .map_err(|_| "网络组件超时")??;
        if token != header.token || !valid_endpoint(&header.id) || self.internet.id().is_none() {
            return Err("连接已过期".into());
        }
        let expected = if header.pair {
            None
        } else {
            Some(
                self.book
                    .lock()
                    .unwrap()
                    .peers
                    .iter()
                    .find(|(_, k)| k.wan.as_deref() == Some(&header.id))
                    .map(|(id, _)| id.clone())
                    .ok_or("设备未关联")?,
            )
        };
        let auth = if header.pair {
            self.pairing(header.outgoing)?
        } else {
            secure::Auth::Known
        };
        let _ = stream.set_nodelay(true);
        let (r, w) = stream.into_split();
        self.link(r, w, header.outgoing, PathKind::Internet, auth, expected)
            .await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn automatic_reconnect_yields_to_existing_links_and_respects_uninstall() {
        use super::super::tests::{connect, establish, Temp};
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        for n in [&a, &b] {
            // Do not spawn any real worker or contact a public service.
            n.internet.worker.store(true, Ordering::Release);
            n.internet.config.lock().unwrap().endpoint = "a".repeat(64);
            assert!(n.direct_plans().is_empty());
        }
        a.best(&b.station.id).unwrap().close();
        tokio::time::timeout(Duration::from_secs(2), async {
            while a.direct_plans().is_empty() || b.direct_plans().is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await
            }
        })
        .await
        .unwrap();
        let (left, right) = connect(&a, &b, PathKind::Direct, false).await;
        left.unwrap();
        right.unwrap();
        assert!(a.direct_plans().is_empty());
        let (left, right) = connect(&a, &b, PathKind::Internet, false).await;
        assert!(left.is_err() && right.is_err());
        assert!(a.connected(&b.station.id, PathKind::Direct));
        a.internet.config.lock().unwrap().endpoint.clear();
        a.close_plugin_paths();
        assert!(!a.connected(&b.station.id, PathKind::Direct));
        assert!(a.direct_plans().is_empty());
        assert!(!a.book.lock().unwrap().peers[&b.station.id].direct);
    }
    #[test]
    fn plugin_schedules_both_routes_without_enabling_relay() {
        let n = Node::open(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        *n.pair.lock().unwrap() = Some(pair::Pair::new(None).unwrap());
        assert!(n.direct_plans().is_empty());
        n.internet.config.lock().unwrap().endpoint = "a".repeat(64);
        let (cfg, routes) = n.routes();
        assert!(cfg.relay.is_none() && !cfg.public);
        assert!(routes.unwrap()["pair"].is_object());
        assert_eq!(n.direct_plans().len(), 1);
        n.station
            .update(|s| {
                s.private_network = true;
                Ok(())
            })
            .unwrap();
        assert!(n.direct_plans().is_empty() && n.routes().1.is_none());
        n.shutdown();
        let _ = std::fs::remove_dir_all(&n.station.dir);
    }
    #[test]
    fn pairing_failure_does_not_mark_the_plugin_broken() {
        let n = Node::open(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        *n.pair.lock().unwrap() = Some(pair::Pair::new(None).unwrap());
        for text in [EXCHANGE_FAILED, DIAL_FAILED, "网络组件初始化失败"] {
            n.internet_event(&json!({"type":"notice","text":text}).to_string())
                .unwrap();
            let view = n.pair.lock().unwrap().as_ref().unwrap().view();
            assert_eq!(view["notice"], text);
            assert_eq!(view["dialFailed"], text == DIAL_FAILED);
            assert_eq!(
                n.internet.view()["error"].is_string(),
                text == "网络组件初始化失败"
            );
        }
        n.shutdown();
        let _ = std::fs::remove_dir_all(&n.station.dir);
    }
    #[test]
    fn network_package_rejects_truncation_and_never_overwrites() {
        use flate2::{write::GzEncoder, Compression};
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let input = dir.join("input.gz");
        let mut data = GzEncoder::new(Vec::new(), Compression::default());
        data.write_all(b"test signed payload").unwrap();
        let gzip = data.finish().unwrap();
        fs::write(&input, &gzip).unwrap();
        let temp = dir.join("binary");
        unpack(&input, &temp).unwrap();
        assert_eq!(fs::read(&temp).unwrap(), b"test signed payload");
        assert!(unpack(&input, &temp).is_err());
        fs::write(&input, &gzip[..gzip.len() - 5]).unwrap();
        assert!(unpack(&input, &dir.join("bad")).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires the signed release bundle, isolated identity, no public relay"]
    fn signed_network_install() {
        let exe = PathBuf::from(std::env::var_os("PANETIDE_TEST_APP").unwrap())
            .join("Contents/MacOS/panetide");
        let machine = crate::network::tests::Temp::new();
        let dir = &machine.station.dir;
        let id = &machine.station.id;
        assert!(Internet::load(dir).id().is_none());
        let installed = install(dir, id, &exe).unwrap();
        assert!(valid_endpoint(&installed.endpoint));
        assert!(installed.relay.is_none() && !installed.public);
        assert_eq!(Internet::load(dir).id(), Some(installed.endpoint.clone()));
        verify(&file(dir), &exe).unwrap();
        assert_eq!(
            fs::read_dir(file(dir).parent().unwrap()).unwrap().count(),
            2
        );
        fs::remove_file(file(dir)).unwrap();
        assert!(Internet::load(dir).id().is_none());
        fs::remove_file(config_file(dir)).unwrap();
        let next = install(dir, id, &exe).unwrap();
        assert_eq!(next.endpoint, installed.endpoint);
    }

    #[test]
    fn only_https_relay_origins_without_credentials_or_query() {
        assert_eq!(relay("").unwrap(), None);
        assert_eq!(
            relay("https://example.org:443").unwrap(),
            Some("https://example.org/".into())
        );
        for s in [
            "http://relay.example",
            "https://user@example.org",
            "https://example.org/path",
            "https://example.org/?auth=abc",
        ] {
            assert!(relay(s).is_err())
        }
    }
}
