use super::*;
use crate::ssh::quote;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::DirBuilderExt,
        net::{UnixListener, UnixStream},
    },
    sync::atomic::{AtomicBool, Ordering},
    thread,
};

// Track only sockets created by this instance. A handshake can still be
// waiting for SSH when the app quits, before its Link is published.
#[derive(Default, Clone)]
pub(super) struct Endpoints {
    paths: Arc<Mutex<std::collections::HashSet<PathBuf>>>,
    closed: Arc<AtomicBool>,
}

struct Endpoint {
    dir: PathBuf,
    owner: Endpoints,
}

fn unlink(dir: &std::path::Path) {
    let _ = fs::remove_file(dir.join("link"));
    let _ = fs::remove_dir(dir);
}

impl Endpoints {
    fn bind(&self) -> Result<(Endpoint, UnixListener), String> {
        let mut paths = self.paths.lock().unwrap();
        if self.closed.load(Ordering::Acquire) {
            return Err("应用正在退出".into());
        }
        let dir = PathBuf::from("/tmp").join(format!("panetide-{}", Uuid::new_v4().simple()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| e.to_string())?;
        let listener = UnixListener::bind(dir.join("link")).map_err(|e| {
            let _ = fs::remove_dir(&dir);
            e.to_string()
        })?;
        paths.insert(dir.clone());
        Ok((
            Endpoint {
                dir,
                owner: self.clone(),
            },
            listener,
        ))
    }

    pub(super) fn close_all(&self) {
        self.closed.store(true, Ordering::Release);
        for path in self.paths.lock().unwrap().drain() {
            unlink(&path);
        }
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        if self.owner.paths.lock().unwrap().remove(&self.dir) {
            unlink(&self.dir);
        }
    }
}

pub(super) struct Link {
    pub(super) gate: super::reverse::Gate,
    pub(super) routes: Arc<Routes>,
    _wake: crate::readiness::Wake,
    _endpoint: Endpoint,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.gate.revoke(None);
    }
}

// One local listener, one SSH master, one reverse socket per runtime HOME.
// Extending an existing link must not detach PTYs or redo SSH authentication.
pub(super) struct Routes {
    master: Arc<crate::multiplex::Control>,
    local: PathBuf,
    previous: Option<Uuid>,
    forwards: Mutex<BTreeMap<String, String>>,
}
fn remote_home(target: &crate::ssh::Target, home: &str) -> Result<String, String> {
    let path = if target.launcher.is_empty() {
        home.to_owned()
    } else if target.runtime == crate::ssh::RuntimeKind::Managed {
        let base = crate::ssh::RuntimeKind::adapter(&target.launcher, home)
            .ok_or("无法确认启动器的目录")?;
        format!("{base}/home")
    } else {
        return Err("自定义启动器的挂载路径未知，无法安全建立回连".into());
    };
    if !path.starts_with('/') || path.contains([':', '\n', '%', ' ']) {
        return Err("服务器主目录路径不适合 Unix 套接字".into());
    }
    Ok(path)
}
impl Routes {
    pub(super) fn locations(&self) -> Vec<String> {
        self.forwards.lock().unwrap().keys().cloned().collect()
    }
    pub(super) fn ensure(
        &self,
        t: &crate::ssh::Target,
        home: &str,
        owner: Uuid,
    ) -> Result<(), String> {
        let mut forwards = self.forwards.lock().unwrap();
        if forwards.contains_key(&t.launcher) {
            return Ok(());
        }
        let host = remote_home(t, home)?;
        let remote = format!("{host}/.panetide/d-{}.sock", owner.simple());
        // Socket limits include the terminating NUL (104 bytes on Darwin).
        if remote.len() >= 104 {
            return Err("服务器套接字路径过长，请缩短用户主目录路径".into());
        }
        // An abrupt application exit closes SSH before it can unlink the
        // reverse socket. The committed profile identifies our previous one.
        let prep = t.inside(&format!(
            "python3 -I -c {} prepare {} {}",
            quote(include_str!("../install_cli.py")),
            owner.simple(),
            self.previous
                .map(|p| p.simple().to_string())
                .unwrap_or_default()
        ));
        t.run(&prep, vec![])?;
        let pair = format!("{remote}:{}", self.local.display());
        self.master
            .operation("forward", &["-R".to_owned(), pair.clone()])?;
        if let Err(e) = t.run(
            &t.inside(&format!(
                "python3 -I -c {}",
                quote(include_str!("../install_cli.py"))
            )),
            include_bytes!("../panetide_cli.py").to_vec(),
        ) {
            if self
                .master
                .operation("cancel", &["-R".to_owned(), pair])
                .is_err()
            {
                self.master.close()
            }
            return Err(e);
        }
        forwards.insert(t.launcher.clone(), pair);
        Ok(())
    }
}
impl Drop for Routes {
    fn drop(&mut self) {
        let forwards: Vec<_> = self
            .forwards
            .get_mut()
            .unwrap()
            .values()
            .flat_map(|s| ["-R".to_owned(), s.clone()])
            .collect();
        if !forwards.is_empty()
            && self.master.alive()
            && self.master.operation("cancel", &forwards).is_err()
        {
            self.master.close();
        }
    }
}
impl Link {
    pub(super) fn alive(&mut self) -> bool {
        self.routes.master.alive()
    }
    pub(super) fn connect(
        app: AppHandle,
        c: &Connection,
        owner: Uuid,
        endpoints: &Endpoints,
    ) -> Result<Self, String> {
        let master = c
            .target
            .control
            .as_ref()
            .ok_or("请重新建立 SSH 连接")?
            .clone();
        let (endpoint, listener) = endpoints.bind()?;
        let local = endpoint.dir.join("link");
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let (wake, wait) = crate::readiness::pair()?;
        let link = Self {
            gate: Default::default(),
            routes: Arc::new(Routes {
                master,
                local,
                previous: c.previous_route,
                forwards: Mutex::new(BTreeMap::new()),
            }),
            _endpoint: endpoint,
            _wake: wake,
        };
        link.routes.ensure(&c.target, &c.host_home, owner)?;
        // A second reverse socket is installed by prepare_program when an
        // actual chat uses it. A stopped container must not break host pt.
        thread::spawn(move || {
            let connections = Arc::new(());
            while wait.readable(&listener, None) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if Arc::strong_count(&connections) > 12 {
                            continue;
                        }
                        let app = app.clone();
                        let guard = connections.clone();
                        thread::spawn(move || {
                            if let Err(_err) = handle(&app, stream, owner) {
                                #[cfg(debug_assertions)]
                                eprintln!("Device channel read: {}", _err.kind());
                            }
                            drop(guard);
                        });
                    }
                    Err(err)
                        if matches!(
                            err.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                        ) =>
                    {
                        continue
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(link)
    }
}
fn handle(app: &AppHandle, mut stream: UnixStream, owner: Uuid) -> std::io::Result<()> {
    // Darwin can inherit O_NONBLOCK from the listener. Wait for the SSH channel's first frame.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut buf = vec![];
    BufReader::new(&stream)
        .take(131073)
        .read_until(b'\n', &mut buf)?;
    if buf.len() > 131072 || !buf.ends_with(b"\n") {
        return Ok(());
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Reverse {
        reverse: Uuid,
    }
    if let Ok(req) = serde_json::from_slice::<Reverse>(&buf) {
        if let Ok(d) = crate::servers::owner(app, owner) {
            return d.bridge.reverse(req.reverse, stream);
        }
        return Ok(());
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Proxy {
        proxy: Uuid,
    }
    if let Ok(req) = serde_json::from_slice::<Proxy>(&buf) {
        if let Ok(d) = crate::servers::owner(app, owner) {
            if d.bridge.bound(owner) {
                if let Ok(node) = d.node() {
                    let _ = node.proxy(owner, req.proxy, stream);
                }
            }
        }
        return Ok(());
    }
    if let Ok(hello) = serde_json::from_slice::<crate::network::account::Hello>(&buf) {
        let _ = crate::network::account::accept(app, stream, owner, hello);
        return Ok(());
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Packet {
        peer: String,
    }
    if let Ok(msg) = serde_json::from_slice::<Packet>(&buf) {
        if let Ok(reply) = peers::receive(app, owner, &msg.peer) {
            writeln!(stream, "{}", json!({"peer":reply}))?;
        }
        return Ok(());
    }
    if buf.len() > 65536 {
        return Ok(());
    }
    let answer = match serde_json::from_slice::<Call>(&buf) {
        Ok(call) => process(app, call, owner),
        Err(_) => Err("非法请求".into()),
    };
    let result = super::reply(answer);
    writeln!(stream, "{result}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quit_unlinks_even_an_unpublished_listener() {
        let endpoints = Endpoints::default();
        let (waiting, _socket) = endpoints.bind().unwrap();
        assert!(waiting.dir.join("link").exists());
        endpoints.close_all();
        assert!(!waiting.dir.exists());
        assert!(endpoints.bind().is_err());
    }
}
#[cfg(test)]
#[path = "runtime_test.rs"]
mod runtime_test;
