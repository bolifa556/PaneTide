//! A short-lived, loopback-only HTTP preview follows the conversation's bound
//! workspace. Keep the originating login and project server separate.
use crate::{
    blocking, local_tools,
    ssh::{executable, quote, Target},
};
use std::{
    io::{Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::AppHandle;

const CLIENT: &str = r#"import os,socket,sys,threading
s=socket.create_connection(('127.0.0.1',int(sys.argv[1])),timeout=8)
s.settimeout(80)
def upload():
    try:
        while True:
            data=os.read(0,65536)
            if not data: break
            s.sendall(data)
    except OSError:
        pass
    try: s.shutdown(socket.SHUT_WR)
    except OSError: pass
threading.Thread(target=upload,daemon=True).start()
try:
    while True:
        part=s.recv(65536)
        if not part: break
        sys.stdout.buffer.write(part)
        sys.stdout.buffer.flush()
except OSError:
    pass
"#;
#[derive(Default, Clone)]
pub struct Preview(Arc<Mutex<Option<Listener>>>);
struct Listener {
    #[cfg(unix)]
    _wake: crate::readiness::Wake,
    stop: Arc<AtomicBool>,
    port: u16,
}
impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release)
    }
}
impl Preview {
    pub fn close(&self) {
        self.0.lock().unwrap().take();
    }
    pub fn active(&self) -> Option<u16> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|l| !l.stop.load(Ordering::Acquire))
            .map(|l| l.port)
    }
    pub fn open(&self, target: &Target, source: u16) -> Result<u16, String> {
        if source < 1024 {
            return Err("请选择 1024–65535 之间的开发服务端口".into());
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        #[cfg(unix)]
        let (wake, wait) = crate::readiness::pair()?;
        *self.0.lock().unwrap() = Some(Listener {
            #[cfg(unix)]
            _wake: wake,
            port,
            stop: stop.clone(),
        });
        let target = target.clone();
        thread::spawn(move || {
            let active = Arc::new(AtomicUsize::new(0));
            let deadline = Instant::now() + Duration::from_secs(1800);
            while !stop.load(Ordering::Acquire) && Instant::now() < deadline {
                #[cfg(unix)]
                if !wait.readable(&listener, Some(deadline)) {
                    break;
                }
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if active.load(Ordering::Acquire) >= 10 {
                            unavailable(&mut stream);
                            continue;
                        }
                        let count = active.clone();
                        count.fetch_add(1, Ordering::AcqRel);
                        let cancel = stop.clone();
                        let ssh = target.clone();
                        thread::spawn(move || {
                            let _ = forward(stream, ssh, port, source, cancel);
                            count.fetch_sub(1, Ordering::AcqRel);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock =>
                    {
                        #[cfg(not(unix))]
                        thread::sleep(Duration::from_millis(35))
                    }
                    Err(_) => break,
                }
            }
            stop.store(true, Ordering::Release)
        });
        Ok(port)
    }
}
fn unavailable(stream: &mut TcpStream) {
    let _=stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPaneTide: cannot reach this service in the server workspace.");
}
fn valid_header(bytes: &[u8], port: u16) -> bool {
    let Ok(s) = std::str::from_utf8(bytes) else {
        return false;
    };
    let mut lines = s.split("\r\n");
    let first = lines.next().unwrap_or_default();
    if ![
        "GET /",
        "POST /",
        "HEAD /",
        "PUT /",
        "DELETE /",
        "PATCH /",
        "OPTIONS /",
    ]
    .iter()
    .any(|s| first.starts_with(s))
        || !first.ends_with(" HTTP/1.1")
    {
        return false;
    }
    let host = format!("127.0.0.1:{port}");
    let mut matches = 0;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((k, v)) = line.split_once(':') else {
            return false;
        };
        let v = v.trim();
        match k.to_ascii_lowercase().as_str() {
            "host" => {
                if v != host {
                    return false;
                }
                matches += 1
            }
            "origin" if v != format!("http://{host}") => return false,
            "sec-fetch-site" if v != "none" && v != "same-origin" => return false,
            _ => (),
        }
    }
    matches == 1
}
fn forward(
    mut stream: TcpStream,
    target: Target,
    local: u16,
    remote: u16,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    let mut buf = [0; 4096];
    loop {
        let n = stream.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 || bytes.len() + n > 65536 {
            return Err("无效的预览请求".into());
        }
        bytes.extend_from_slice(&buf[..n]);
        if let Some(at) = bytes.windows(4).position(|p| p == b"\r\n\r\n") {
            if !valid_header(&bytes[..at + 4], local) {
                return Err("拒绝跨站预览请求".into());
            }
            break;
        }
    }
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    stream
        .set_read_timeout(Some(Duration::from_secs(75)))
        .map_err(|e| e.to_string())?;
    let mut child = Command::new(executable())
        .args(target.ssh_args(false)?)
        .arg(target.inside(&format!("python3 -u -c {} {}", quote(CLIENT), remote)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut browser = stream.try_clone().map_err(|e| e.to_string())?;
    thread::spawn(move || {
        if stdin.write_all(&bytes).is_ok() {
            let _ = std::io::copy(&mut browser, &mut stdin);
        }
    });
    let mut reply = stream.try_clone().map_err(|e| e.to_string())?;
    let read = thread::spawn(move || {
        if let Ok(0) = std::io::copy(&mut stdout, &mut reply) {
            unavailable(&mut reply)
        }
    });
    while !stop.load(Ordering::Acquire)
        && !read.is_finished()
        && child.try_wait().ok().flatten().is_none()
    {
        thread::sleep(Duration::from_millis(150))
    }
    let _ = child.kill();
    let _ = child.wait();
    let _ = read.join();
    let _ = stream.shutdown(Shutdown::Both);
    Ok(())
}

pub(crate) fn destination(
    app: &AppHandle,
    owner: uuid::Uuid,
    chat: Option<uuid::Uuid>,
) -> Result<Option<Target>, String> {
    let d = crate::servers::owner(app, owner)?;
    let source = d
        .session
        .lock()
        .unwrap()
        .as_ref()
        .filter(|a| a.conn.device.route == owner)
        .map(|a| a.conn.clone())
        .ok_or("连接已变化")?;
    let Some(chat) = chat else {
        return Ok(Some(source.target));
    };
    let item = source.chat(chat)?;
    if let Some(ws) = d.bridge.workspace_for(chat) {
        ws.validate()?;
        if ws.kind == "device" {
            if d.node()?.station.id == ws.id {
                return Ok(None);
            }
            return Err("请在工作区所在电脑预览本机端口".into());
        }
        use tauri::Manager;
        let project = crate::servers::resolve(&app.state::<crate::Desktop>(), Some(&ws.id))?;
        let locked = project.session.lock().unwrap();
        let c = &locked.as_ref().ok_or("工作区服务器未连接")?.conn;
        if c.device.route != project.pool.owner()
            || c.device.id != source.device.id
            || c.profile.account != source.profile.account
            || ws.identity
                != format!(
                    "{}@{}:{}#{}",
                    c.workspace, c.target.host, c.target.port, c.profile.account
                )
        {
            return Err("工作区连接已变化，请重新打开对话".into());
        }
        let mut t = c.target.clone();
        t.launcher.clear();
        return Ok(Some(t));
    }
    if item.linked_workspace {
        return Err("请先连接原工作区".into());
    }
    let mut t = source.target_for(item.instance)?;
    if t.runtime == crate::ssh::RuntimeKind::Managed {
        t.launcher.clear()
    }
    Ok(Some(t))
}
pub fn launch(
    app: &AppHandle,
    port: u16,
    owner: uuid::Uuid,
    chat: Option<uuid::Uuid>,
) -> Result<String, String> {
    if port < 1024 {
        return Err("请选择 1024–65535 之间的开发服务端口".into());
    }
    let d = crate::servers::owner(app, owner)?;
    let t = destination(app, owner, chat)?;
    local_tools::close_browser(app);
    let local = if let Some(t) = &t {
        d.preview.open(t, port)?
    } else {
        port
    };
    let url = format!("http://127.0.0.1:{local}/");
    if let Err(err) =
        local_tools::create_browser(app, url.parse().unwrap(), local, d.preview.clone())
    {
        d.preview.close();
        return Err(err);
    }
    Ok(format!(
        "已在本机临时预览工作区端口 {port}，关闭窗口后结束。"
    ))
}

#[tauri::command]
pub async fn open_preview(
    app: AppHandle,
    state: crate::servers::Scope,
    port: u16,
) -> Result<String, String> {
    let owner = state.pool.owner();
    let enabled = crate::bridge::plugin_state(state).await?.active;
    if !enabled.online
        || !enabled
            .installed
            .contains_key(&crate::bridge::catalog::Plugin::Browser)
    {
        return Err("请先安装浏览器控制并连接".into());
    }
    blocking(move || launch(&app, port, owner, None)).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_origin() {
        assert!(valid_header(
            b"GET / HTTP/1.1\r\nHost: 127.0.0.1:32767\r\n\r\n",
            32767
        ));
        for raw in [
            "CONNECT host:4000 HTTP/1.1\r\nHost: 127.0.0.1:32767\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: example.com:32767\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:32767\r\nOrigin: https://example.com\r\n\r\n",
        ] {
            assert!(!valid_header(raw.as_bytes(), 32767))
        }
    }
}
#[cfg(test)]
mod live {
    use super::*;
    use std::io::{BufRead, BufReader};
    #[test]
    #[ignore = "explicitly selected host, ephemeral private HTTP fixture"]
    fn container_http() {
        let mut t = crate::profile::live::request("ignored", "unused", false)
            .target
            .clone();
        t.launcher =
            std::env::var("PANETIDE_TEST_LAUNCHER").expect("use absolute launcher path or empty");
        const FIXTURE: &str = r#"import socket
with socket.socket() as s:
    s.settimeout(20)
    s.bind(('127.0.0.1',0))
    s.listen()
    print(s.getsockname()[1],flush=True)
    c,_=s.accept()
    with c:
        c.settimeout(5)
        c.recv(8192)
        c.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nPANETIDE_HTTP')"#;
        let mut job = Command::new(executable())
            .args(t.ssh_args(false).unwrap())
            .arg(t.inside(&format!("python3 -c {}", quote(FIXTURE))))
            .stdout(Stdio::piped())
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(job.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let port = line.trim().parse::<u16>().unwrap();
        let proxy = Preview::default();
        let local = proxy.open(&t, port).unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", local)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(15)))
            .unwrap();
        write!(
            stream,
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{local}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.ends_with("PANETIDE_HTTP"), "{response}");
        proxy.close();
        assert!(job.wait().unwrap().success());
        assert!(proxy.active().is_none());
        println!("Verified private loopback HTTP from the agent runtime")
    }
}
