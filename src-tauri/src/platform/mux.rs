//! Windows OpenSSH has no ControlMaster. Keep its authentication, config,
//! host checks and keepalive, then multiplex commands and private pt sockets
//! over one SSH stdio session. Only the desktop can issue a launch ticket.
use crate::{
    ipc,
    ssh::{self, Target},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    net::Shutdown,
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
type Id = Uuid;
struct Lane {
    stream: Arc<ipc::Stream>,
    raw: bool,
}
struct Ticket {
    at: Instant,
    cmd: String,
    tty: bool,
}
#[derive(Default)]
struct Table {
    pending: HashMap<Id, Ticket>,
    lanes: HashMap<Id, Lane>,
    forwards: HashMap<Id, (String, PathBuf)>,
    requests: HashMap<Id, mpsc::Sender<Result<(), String>>>,
}

struct Bus {
    table: Mutex<Table>,
    out: Mutex<ChildStdin>,
    stopped: AtomicBool,
}
impl Bus {
    fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
        let old = std::mem::take(&mut *self.table.lock().unwrap());
        for lane in old.lanes.values() {
            let _ = lane.stream.shutdown(Shutdown::Both);
        }
    }
    fn send(&self, tag: u8, id: Id, data: &[u8]) -> io::Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let mut header = [0; 21];
        header[0] = tag;
        header[1..17].copy_from_slice(id.as_bytes());
        header[17..].copy_from_slice(&(data.len() as u32).to_be_bytes());
        let mut out = self.out.lock().unwrap();
        out.write_all(&header)?;
        out.write_all(data)
    }
    fn input(self: &Arc<Self>, id: Id, mut peer: ipc::Stream, raw: bool) -> io::Result<()> {
        let mut data = [0; 65536];
        loop {
            if raw {
                let n = peer.read(&mut data)?;
                self.send(if n == 0 { b'Z' } else { b'I' }, id, &data[..n])?;
                if n == 0 {
                    return Ok(());
                }
            } else {
                let mut h = [0; 5];
                peer.read_exact(&mut h)?;
                let size = u32::from_be_bytes(h[1..].try_into().unwrap()) as usize;
                if size > data.len() || !matches!((h[0], size), (b'I', _) | (b'S', 4) | (b'Z', 0)) {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                peer.read_exact(&mut data[..size])?;
                self.send(h[0], id, &data[..size])?;
            }
        }
    }
    fn remove(&self, id: Id, notify: bool) {
        let gone = self.table.lock().unwrap().lanes.remove(&id);
        if let Some(lane) = gone {
            let _ = lane.stream.shutdown(Shutdown::Both);
            if notify {
                let _ = self.send(b'C', id, &[]);
            }
        }
    }
    fn attach(self: &Arc<Self>, peer: &ipc::Stream, id: Id, raw: bool) -> io::Result<()> {
        peer.set_read_timeout(None)?;
        peer.set_write_timeout(Some(Duration::from_secs(10)))?;
        let stream = Arc::new(peer.try_clone()?);
        let mut t = self.table.lock().unwrap();
        if self.stopped.load(Ordering::Acquire) || t.lanes.len() >= 96 || t.lanes.contains_key(&id)
        {
            return Err(io::ErrorKind::ConnectionRefused.into());
        }
        t.lanes.insert(id, Lane { stream, raw });
        Ok(())
    }
    fn client(self: Arc<Self>, mut peer: ipc::Stream) -> io::Result<()> {
        peer.set_nonblocking(false)?;
        peer.set_read_timeout(Some(Duration::from_secs(3)))?;
        let mut key = [0; 16];
        peer.read_exact(&mut key)?;
        let id = Id::from_bytes(key);
        let ticket = self
            .table
            .lock()
            .unwrap()
            .pending
            .remove(&id)
            .filter(|v| v.at.elapsed() < Duration::from_secs(30))
            .ok_or(io::ErrorKind::PermissionDenied)?;
        self.attach(&peer, id, false)?;
        if self
            .send(
                if ticket.tty { b'T' } else { b'P' },
                id,
                ticket.cmd.as_bytes(),
            )
            .is_ok()
        {
            drop(ticket);
            let _ = self.input(id, peer, false);
        }
        self.remove(id, true);
        Ok(())
    }
    fn incoming(self: &Arc<Self>, id: Id, payload: &[u8]) -> io::Result<()> {
        let route = Id::from_slice(payload).map_err(|_| io::ErrorKind::InvalidData)?;
        let path = {
            let t = self.table.lock().unwrap();
            if t.lanes.contains_key(&id) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            t.forwards.get(&route).map(|(_, p)| p.clone())
        };
        let Some(peer) = path.and_then(|p| ipc::connect(p).ok()) else {
            return self.send(b'C', id, &[]);
        };
        if self.attach(&peer, id, true).is_err() {
            return self.send(b'C', id, &[]);
        }
        let bus = self.clone();
        thread::spawn(move || {
            if bus.input(id, peer, true).is_err() {
                bus.remove(id, true)
            }
        });
        Ok(())
    }
    fn drive(self: &Arc<Self>, mut input: impl Read) -> io::Result<()> {
        let mut head = [0; 21];
        let mut buf = [0; 65536];
        loop {
            input.read_exact(&mut head)?;
            let id = Id::from_bytes(head[1..17].try_into().unwrap());
            let n = u32::from_be_bytes(head[17..].try_into().unwrap()) as usize;
            let data = buf.get_mut(..n).ok_or(io::ErrorKind::InvalidData)?;
            input.read_exact(data)?;
            match head[0] {
                b'K' => {
                    if let Some(response) = self.table.lock().unwrap().requests.remove(&id) {
                        let _ = response.send(if n == 0 {
                            Ok(())
                        } else {
                            Err(String::from_utf8_lossy(data).into_owned())
                        });
                    }
                }
                b'N' => self.incoming(id, data)?,
                tag @ (b'O' | b'E' | b'X' | b'W') => {
                    let peer = self
                        .table
                        .lock()
                        .unwrap()
                        .lanes
                        .get(&id)
                        .map(|s| (s.stream.clone(), s.raw));
                    let Some((socket, raw)) = peer else { continue };
                    let mut stream = &*socket;
                    let r = if raw {
                        if tag == b'O' {
                            stream.write_all(data)
                        } else {
                            Ok(())
                        }
                    } else {
                        let prefix = [tag, head[17], head[18], head[19], head[20]];
                        stream
                            .write_all(&prefix)
                            .and_then(|_| stream.write_all(data))
                    };
                    if r.is_err() || tag == b'X' {
                        self.remove(id, tag != b'X')
                    }
                }
                _ => return Err(io::ErrorKind::InvalidData.into()),
            }
        }
    }
}

pub struct Control {
    pub via: Option<String>,
    dir: PathBuf,
    child: Mutex<Option<Child>>,
    bus: Arc<Bus>,
    wake: Mutex<Option<crate::readiness::Wake>>,
    pressure: Mutex<Option<Instant>>,
}
impl std::fmt::Debug for Control {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SSH connection")
    }
}
struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        if self.0.as_os_str().is_empty() {
            return;
        }
        for name in ["ask", "jump", "mux"] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
fn bootstrap() -> String {
    use flate2::{write::ZlibEncoder, Compression};
    let mut z = ZlibEncoder::new(Vec::new(), Compression::fast());
    z.write_all(include_bytes!("ssh_mux.py")).unwrap();
    let source = STANDARD.encode(z.finish().unwrap());
    let py = format!("import base64,zlib;exec(zlib.decompress(base64.b64decode('{source}')))");
    ssh::private_command(&format!("python3 -I -u -c {}", ssh::quote(&py)))
}
impl Control {
    pub fn connect(target: &Target) -> Result<Self, String> {
        Self::connect_path(target, None)
    }
    pub fn connect_path(
        target: &Target,
        via: Option<(&Arc<crate::network::Node>, String)>,
    ) -> Result<Self, String> {
        let mut args = target.login_args(false)?;
        for option in &mut args {
            if option == "BatchMode=yes" {
                *option = "BatchMode=no".into()
            }
        }
        let mut folder = Folder(ipc::private_dir("control-").map_err(|e| e.to_string())?);
        let mut command = Command::new(ssh::executable());
        crate::platform::hidden(&mut command);
        command.arg("-oNumberOfPasswordPrompts=1");
        let via = if let Some((n, peer)) = via {
            let path = folder.0.join("jump");
            n.prepare_jump(&peer, target, &path)?;
            command.arg(format!(
                "-oProxyCommand=\"{}\" \"{}\"",
                ssh::channel_program().display(),
                path.display()
            ));
            Some(peer)
        } else {
            None
        };
        if !target.password_login && target.alias.is_empty() {
            command.arg("-oPasswordAuthentication=no");
        }
        let mut prompt = crate::ssh_prompt::Prompt::bind(&folder.0, target, &mut command)?;
        command.args(args).arg(bootstrap());
        let ctrl = Self::launch(&folder, command, via, || prompt.poll())?;
        folder.0.clear(); // The connected Control now owns cleanup.
        Ok(ctrl)
    }
    fn launch(
        folder: &Folder,
        mut command: Command,
        via: Option<String>,
        mut prompt: impl FnMut() -> Result<(), String>,
    ) -> Result<Self, String> {
        let listener = ipc::Listener::bind(folder.0.join("mux")).map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let (wake, wait) = crate::readiness::pair()?;
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("无法运行 OpenSSH · {e}"))?;
        let mut stdout = io::BufReader::new(child.stdout.take().unwrap());
        let mut stderr = child.stderr.take().unwrap();
        let bus = Arc::new(Bus {
            out: Mutex::new(child.stdin.take().unwrap()),
            table: Mutex::default(),
            stopped: AtomicBool::new(false),
        });
        let control = Self {
            dir: folder.0.clone(),
            child: Mutex::new(Some(child)),
            wake: Mutex::new(Some(wake)),
            via,
            bus: bus.clone(),
            pressure: Mutex::new(None),
        };
        let (errtx, errors) = mpsc::channel();
        thread::spawn(move || {
            let mut data = Vec::new();
            let _ = stderr.by_ref().take(8192).read_to_end(&mut data);
            let _ = errtx.send(data);
            let _ = io::copy(&mut stderr, &mut io::sink());
        });
        let (tx, ready) = mpsc::channel();
        let reader = bus.clone();
        thread::spawn(move || {
            use std::io::BufRead;
            let mut line = Vec::new();
            let mut limited = stdout.by_ref().take(8192);
            while let Ok(1..) = limited.read_until(b'\n', &mut line) {
                if line == b"PTSSH1\n" {
                    let _ = tx.send(());
                    let _ = reader.drive(stdout);
                    break;
                }
                line.clear();
            }
            reader.shutdown();
        });
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            prompt()?;
            if !control.alive() {
                let error = errors
                    .recv_timeout(Duration::from_millis(400))
                    .unwrap_or_default();
                let text: String = String::from_utf8_lossy(&error)
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(320)
                    .collect();
                return Err(if text.contains("python3") && text.contains("not found") {
                    "连接需要服务器提供 Python 3，请先准备服务器运行环境".into()
                } else if text.trim().is_empty() {
                    "SSH 连接未建立，请检查服务器地址、端口和登录方式".into()
                } else {
                    ssh::login_error(&text)
                });
            }
            if ready.recv_timeout(Duration::from_millis(35)).is_ok() {
                break;
            }
            if Instant::now() >= deadline {
                return Err("SSH 验证超时，请检查网络".into());
            }
        }
        thread::spawn(move || {
            while wait.readable(&listener, None) {
                if let Ok((p, _)) = listener.accept() {
                    let b = bus.clone();
                    thread::spawn(move || {
                        let _ = b.client(p);
                    });
                }
            }
        });
        Ok(control)
    }
    pub fn alive(&self) -> bool {
        !self.bus.stopped.load(Ordering::Acquire)
            && self
                .child
                .lock()
                .unwrap()
                .as_mut()
                .is_some_and(|c| matches!(c.try_wait(), Ok(None)))
    }
    pub fn usable(&self) -> bool {
        self.alive() && self.dir.join("mux").exists()
    }
    pub fn note_busy(&self) {
        *self.pressure.lock().unwrap() = Some(Instant::now());
    }
    pub fn busy(&self) -> bool {
        self.pressure
            .lock()
            .unwrap()
            .is_some_and(|at| at.elapsed() < Duration::from_secs(15))
    }
    pub fn channel(&self, tty: bool, cmd: String) -> Result<Vec<String>, String> {
        if !self.usable() {
            return Err("SSH 连接已断开，请重新连接服务器".into());
        }
        let mut table = self.bus.table.lock().unwrap();
        table
            .pending
            .retain(|_, v| v.at.elapsed() < Duration::from_secs(30));
        if table.pending.len() >= 96 || cmd.len() > 1024 * 1024 {
            return Err("启动请求过多或过长".into());
        }
        let id = Id::new_v4();
        table.pending.insert(
            id,
            Ticket {
                at: Instant::now(),
                tty,
                cmd,
            },
        );
        Ok(vec![
            self.dir.join("mux").to_string_lossy().into_owned(),
            id.to_string(),
            if tty { "tty" } else { "stdio" }.into(),
        ])
    }
    pub fn operation(&self, op: &str, forwards: &[String]) -> Result<(), String> {
        for pair in forwards.chunks_exact(2) {
            let (remote, local) = pair[1].split_once(':').ok_or("回连地址无效")?;
            let (tx, rx) = mpsc::channel();
            let opening = op == "forward";
            let id = {
                let mut t = self.bus.table.lock().unwrap();
                let id = if opening {
                    let id = Id::new_v4();
                    t.forwards
                        .insert(id, (remote.to_owned(), PathBuf::from(local)));
                    id
                } else {
                    let Some(id) = t
                        .forwards
                        .iter()
                        .find_map(|(id, (r, _))| (r == remote).then_some(*id))
                    else {
                        continue;
                    };
                    t.forwards.remove(&id);
                    id
                };
                t.requests.insert(id, tx);
                id
            };
            let result = self
                .bus
                .send(if opening { b'F' } else { b'U' }, id, remote.as_bytes())
                .map_err(|e| e.to_string())
                .and_then(|_| {
                    rx.recv_timeout(Duration::from_secs(6))
                        .map_err(|_| "回连超时".to_string())?
                });
            if let Err(e) = result {
                let mut t = self.bus.table.lock().unwrap();
                t.requests.remove(&id);
                t.forwards.remove(&id);
                drop(t);
                if opening {
                    let _ = self.bus.send(b'U', id, &[]);
                }
                return Err(format!("回连未建立 · {e}"));
            }
        }
        Ok(())
    }
    pub fn close(&self) {
        self.wake.lock().unwrap().take();
        self.bus.shutdown();
        if let Some(mut c) = self.child.lock().unwrap().take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        drop(Folder(self.dir.clone()))
    }
}
impl Drop for Control {
    fn drop(&mut self) {
        self.close()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn ssh_carrier_uses_one_time_tickets_and_preserves_binary_stdio_and_reverse_sockets() {
        let folder = Folder(ipc::private_dir("").unwrap());
        let mut cmd = Command::new("sh");
        cmd.args(["-c", &bootstrap()]);
        let ctrl = Control::launch(&folder, cmd, None, || Ok(())).unwrap();
        let start = |tty, command: String| {
            let args = ctrl.channel(tty, command).unwrap();
            let mut p = ipc::connect(&args[0]).unwrap();
            p.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
            p.write_all(Id::parse_str(&args[1]).unwrap().as_bytes())
                .unwrap();
            p
        };
        let mut p = start(
            false,
            format!("cat; printf error >&2;exit 31 #{}", "x".repeat(36000)),
        );
        let mut q = start(true, "test -t 0 && echo terminal".into());
        let bytes: Vec<u8> = (0..65536).map(|i| i as u8).collect();
        p.write_all(b"I\x00\x01\x00\x00").unwrap();
        p.write_all(&bytes).unwrap();
        p.write_all(b"Z\x00\x00\x00\x00").unwrap();
        let collect = |mut peer: ipc::Stream| {
            let (mut out, mut err) = (vec![], vec![]);
            loop {
                let mut h = [0; 5];
                peer.read_exact(&mut h).unwrap();
                let mut data = vec![0; u32::from_be_bytes(h[1..].try_into().unwrap()) as usize];
                peer.read_exact(&mut data).unwrap();
                match h[0] {
                    b'O' => out.extend(data),
                    b'E' => err.extend(data),
                    b'X' => return (out, err, data[0]),
                    b'W' => {}
                    _ => panic!(),
                }
            }
        };
        q.write_all(b"S\x00\x00\x00\x04\x00\x18\x00\x50").ok();
        assert_eq!(collect(p), (bytes, b"error".to_vec(), 31));
        assert_eq!(collect(q), (b"terminal\r\n".to_vec(), vec![], 0));
        let socket_dir = folder.0.join(".panetide");
        fs::create_dir(&socket_dir).unwrap();
        let path = socket_dir.join(format!("d-{}.sock", Id::new_v4().simple()));
        let local = folder.0.join("back");
        let l = ipc::Listener::bind(&local).unwrap();
        let pair = vec![
            "-R".into(),
            format!("{}:{}", path.display(), local.display()),
        ];
        ctrl.operation("forward", &pair).unwrap();
        let mut client = ipc::connect(&path).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        client.write_all(b"pt").unwrap();
        let (mut host, _) = l.accept().unwrap();
        host.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
        let mut msg = [0; 2];
        host.read_exact(&mut msg).unwrap();
        assert_eq!(&msg, b"pt");
        host.write_all(b"ok").unwrap();
        client.read_exact(&mut msg).unwrap();
        assert_eq!(&msg, b"ok");
        ctrl.operation("cancel", &pair).unwrap();
        assert!(!path.exists());
        drop((client, host, l));
        fs::remove_file(local).unwrap();
        fs::remove_dir(socket_dir).unwrap();
        ctrl.close();
        assert!(!ctrl.alive());
    }
}
