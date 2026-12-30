//! One foreground OpenSSH master per login. Only this process authenticates.
//! Channels cannot fall back to a separate TCP connection if the master dies.
use crate::ssh::{executable, Target};
use std::{
    fs,
    io::Read,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

fn login_error(msg: &str) -> String {
    let reason = msg.to_lowercase();
    if reason.contains("identification has changed") || reason.contains("offending ") {
        return "服务器指纹已变化，已停止连接。请先向管理员核对新指纹".into();
    }
    if reason.contains("host key verification failed") || reason.contains("no matching host key") {
        return "无法核实服务器指纹，请在系统终端核对主机身份后再连接".into();
    }
    if reason.contains("bad permissions") || reason.contains("unprotected private key") {
        return "私钥权限过宽，请限制为仅当前用户可读".into();
    }
    if reason.contains("invalid format") || reason.contains("error in libcrypto") {
        return "无法读取私钥，请选择对应的私钥文件，勿选 .pub 公钥".into();
    }
    if reason.contains("permission denied") {
        return if reason.contains("keyboard-interactive") {
            "SSH 验证未通过或已取消，请检查密钥和验证码".into()
        } else {
            "SSH 登录未通过，请检查用户和所选私钥".into()
        };
    }
    if reason.contains("connection refused") {
        return "服务器拒绝连接，请检查 SSH 端口和服务状态".into();
    }
    if reason.contains("could not resolve hostname") {
        return "无法解析服务器地址，请检查主机名和网络".into();
    }
    if reason.contains("timed out")
        || reason.contains("no route to host")
        || reason.contains("network is unreachable")
    {
        return "SSH 连接超时，请检查网络和服务器地址".into();
    }
    if msg.is_empty() {
        "SSH 验证已取消或连接已结束".into()
    } else {
        format!("SSH 连接失败 · {msg}")
    }
}

#[derive(Debug)]
pub struct Control {
    pub via: Option<String>,
    dir: PathBuf,
    child: Mutex<Option<Child>>,
    pressure: Mutex<Option<Instant>>,
}
impl Control {
    fn new() -> std::io::Result<Self> {
        let dir = PathBuf::from("/tmp").join(format!(
            "panetide-control-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        Ok(Self {
            dir,
            via: None,
            child: Mutex::new(None),
            pressure: Mutex::default(),
        })
    }
    fn socket(&self) -> PathBuf {
        self.dir.join("mux")
    }
    pub fn connect(target: &Target) -> Result<Self, String> {
        Self::connect_path(target, None)
    }
    pub(crate) fn connect_path(
        target: &Target,
        via: Option<(&std::sync::Arc<crate::network::Node>, String)>,
    ) -> Result<Self, String> {
        let mut args = target.login_args(false)?;
        let mut control = Self::new().map_err(|e| format!("无法创建 SSH 连接目录 · {e}"))?;
        for opt in &mut args {
            match opt.as_str() {
                "ControlMaster=no" => *opt = "ControlMaster=yes".into(),
                "ControlPath=none" => *opt = format!("ControlPath={}", control.socket().display()),
                #[cfg(not(test))]
                "BatchMode=yes" => *opt = "BatchMode=no".into(),
                _ => {}
            }
        }
        let mut command = Command::new(executable());
        command.args(["-N", "-oControlPersist=no", "-oNumberOfPasswordPrompts=1"]);
        if let Some((node, peer)) = via {
            let socket = control.dir.join("jump");
            node.prepare_jump(&peer, target, &socket)?;
            command.arg(format!(
                "-oProxyCommand=/usr/bin/nc -U {}",
                socket.display()
            ));
            control.via = Some(peer);
        }
        let mut prompt = crate::ssh_prompt::Prompt::bind(&control.dir, target, &mut command)?;
        if !target.password_login && target.alias.is_empty() {
            command.arg("-oPasswordAuthentication=no");
        }
        #[cfg(all(debug_assertions, feature = "ui-tests"))]
        if target.host == "127.0.0.1"
            && target.user == "fixture"
            && std::env::var("PANETIDE_QA_PORT").ok() == Some(target.port.to_string())
        {
            if let Ok(path) = std::env::var("PANETIDE_QA_HOSTS") {
                command.arg(format!("-oUserKnownHostsFile={path}"));
            }
        }
        #[cfg(test)]
        if let Some(fixture) = std::env::var_os("PANETIDE_OTP_FIXTURE") {
            if target.host == "127.0.0.1" && target.alias.is_empty() {
                let dir = std::path::PathBuf::from(fixture);
                let batch = args
                    .iter_mut()
                    .find(|v| v.as_str() == "BatchMode=yes")
                    .unwrap();
                *batch = "BatchMode=no".into();
                command
                    .env("SSH_ASKPASS", dir.join("prompt"))
                    .env("SSH_ASKPASS_REQUIRE", "force")
                    .env("DISPLAY", ":0")
                    .arg(format!(
                        "-oUserKnownHostsFile={}",
                        dir.join("known_hosts").display()
                    ))
                    .arg("-oPreferredAuthentications=keyboard-interactive");
            }
        }
        let mut child = command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut errors = child.stderr.take().unwrap();
        let (report, reader) = std::sync::mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = errors.by_ref().take(8192).read_to_end(&mut bytes);
            let _ = report.send(bytes);
            let _ = std::io::copy(&mut errors, &mut std::io::sink());
        });
        let deadline = Instant::now() + Duration::from_secs(120);
        *control.child.lock().unwrap() = Some(child);
        loop {
            prompt.poll()?;
            if !control.alive() {
                let bytes = reader
                    .recv_timeout(Duration::from_millis(250))
                    .unwrap_or_default();
                let msg: String = String::from_utf8_lossy(&bytes)
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(320)
                    .collect();
                if target.password_login && msg.to_lowercase().contains("permission denied") {
                    return Err("登录失败，请检查用户名、密码或验证码".into());
                }
                return Err(login_error(&msg));
            }
            if control.socket().exists() && control.operation("check", &[]).is_ok() {
                return Ok(control);
            }
            if Instant::now() >= deadline {
                return Err("SSH 认证超时，请重新连接".into());
            }
            std::thread::sleep(Duration::from_millis(35));
        }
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
    pub fn alive(&self) -> bool {
        self.child
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }
    fn channel_options(&self, tty: bool) -> Vec<String> {
        [
            if tty { "-tt" } else { "-T" },
            "-F",
            "none",
            "-S",
            &self.socket().to_string_lossy(),
            "-oControlMaster=no",
            "-oBatchMode=yes",
            "-oForwardAgent=no",
            "-oProxyCommand=false",
            "-oEscapeChar=none",
            "-oLogLevel=ERROR",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    }
    pub fn usable(&self) -> bool {
        self.alive() && self.socket().exists()
    }
    pub fn channel(&self, tty: bool) -> Result<Vec<String>, String> {
        if !self.usable() {
            return Err("SSH 连接已断开，请重新连接服务器".into());
        }
        let mut args = self.channel_options(tty);
        args.extend([
            "-o".into(),
            "ClearAllForwardings=yes".into(),
            "--".into(),
            "localhost".into(),
        ]);
        Ok(args)
    }
    pub fn operation(&self, op: &str, forwards: &[String]) -> Result<(), String> {
        let mut client = Command::new(executable())
            .args(self.channel_options(false))
            .args(["-O", op])
            .args(forwards)
            .arg("localhost")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        match client.wait_timeout(Duration::from_secs(if op == "forward" { 10 } else { 1 })) {
            Ok(Some(s)) if s.success() => Ok(()),
            _ => {
                let _ = client.kill();
                let _ = client.wait();
                Err(if op == "forward" {
                    "回连未建立，请检查反向转发权限及服务器套接字路径".into()
                } else {
                    "SSH 控制通道不可用，请重新连接".into()
                })
            }
        }
    }
    pub fn close(&self) {
        let child = self.child.lock().unwrap().take();
        if let Some(mut child) = child {
            let _ = child.kill();
            // Unlink before wait: app shutdown has a single bounded deadline.
            let _ = fs::remove_file(self.socket());
            let _ = fs::remove_dir(&self.dir);
            let _ = child.wait();
        }
        let _ = fs::remove_file(self.socket());
        let _ = fs::remove_dir(&self.dir);
    }
}
impl Drop for Control {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.dir.join("jump"));
        self.close();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    #[test]
    #[ignore = "temporary loopback SSH keyboard-interactive fixture"]
    fn otp_reuse() {
        let cycles = std::env::var("PANETIDE_OTP_CYCLES")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(1);
        let state = crate::Desktop::default();
        for _ in 0..cycles {
            let mut t = Target {
                host: "127.0.0.1".into(),
                user: "fixture".into(),
                port: std::env::var("PANETIDE_OTP_PORT").unwrap().parse().unwrap(),
                ..Default::default()
            };
            let mut second = t.clone();
            state.prepare_ssh(&mut t).unwrap();
            assert_eq!(t.run("probe", vec![]).unwrap().trim(), "ok");
            state.prepare_ssh(&mut second).unwrap();
            assert!(std::sync::Arc::ptr_eq(
                t.control.as_ref().unwrap(),
                second.control.as_ref().unwrap()
            ));
            exercise_channels(&second);
            second.control.as_ref().unwrap().close();
            assert!(t.run("after-close", vec![]).is_err());
            assert!(!t.control.as_ref().unwrap().dir.exists());
        }
    }
    pub(crate) fn exercise(second: &Target) {
        assert_eq!(second.run("probe", vec![]).unwrap().trim(), "ok");
        exercise_channels(second);
        second.control.as_ref().unwrap().close();
        assert!(second.run("after-close", vec![]).is_err());
    }
    fn exercise_channels(second: &Target) {
        let mut terminals = Vec::new();
        for _ in 0..9 {
            terminals.push(
                Command::new(executable())
                    .args(second.ssh_args(true).unwrap())
                    .arg("pty")
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap(),
            );
        }
        assert_eq!(
            second.run("upload", vec![b'x'; 262144]).unwrap().trim(),
            "received"
        );
        for terminal in terminals {
            let out = terminal.wait_with_output().unwrap();
            assert!(out.status.success(), "{:?}", out.stderr);
        }
    }
    #[test]
    #[ignore = "verify disposable Unix forward on a selected server"]
    fn live_reverse() {
        let mut t = Target {
            alias: std::env::var("PANETIDE_TEST_HOST").unwrap(),
            ..Default::default()
        };
        t.start_login().unwrap();
        let master = t.control.as_ref().unwrap();
        let local = master.dir.join("test");
        let socket = std::os::unix::net::UnixListener::bind(&local).unwrap();
        let remote = format!("/tmp/panetide-qa-{}.sock", uuid::Uuid::new_v4().simple());
        let forwards = vec!["-R".to_string(), format!("{remote}:{}", local.display())];
        master.operation("forward", &forwards).unwrap();
        let cmd = format!(
            r#"python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('{remote}');s.sendall(b'qa')""#
        );
        t.run_bounded(&cmd, vec![], 6).unwrap();
        socket.set_nonblocking(true).unwrap();
        let mut data = [0; 2];
        let mut stream = socket.accept().unwrap().0;
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream.read_exact(&mut data).unwrap();
        assert_eq!(&data, b"qa");
        let cancel = master.operation("cancel", &forwards);
        t.run(&format!("test ! -S {remote} || unlink {remote}"), vec![])
            .unwrap();
        cancel.unwrap();
        assert!(master.alive());
        std::fs::remove_file(local).unwrap();
    }
    #[test]
    fn login_failures_have_distinct_actions() {
        for (msg, part) in [
            ("REMOTE HOST IDENTIFICATION HAS CHANGED!", "已变化"),
            ("Host key verification failed", "核实"),
            ("Load key: invalid format", "私钥文件"),
            (
                "Permission denied (publickey,keyboard-interactive)",
                "验证码",
            ),
            ("Permission denied (publickey)", "用户"),
            ("Connection refused", "端口"),
            ("Operation timed out", "超时"),
        ] {
            assert!(login_error(msg).contains(part))
        }
    }
    #[test]
    fn root_quit_reclaims_all_child_masters_even_with_external_handles() {
        let root = crate::Desktop::default();
        let controls = (0..4)
            .map(|_| {
                let control = std::sync::Arc::new(Control::new().unwrap());
                let _socket = std::os::unix::net::UnixListener::bind(control.socket()).unwrap();
                let slot = crate::Desktop::default();
                *slot.ssh_handshake.lock().unwrap() = Some(Target {
                    control: Some(control.clone()),
                    ..Default::default()
                });
                root.servers
                    .lock()
                    .unwrap()
                    .insert(uuid::Uuid::new_v4(), slot);
                control
            })
            .collect::<Vec<_>>();
        root.quit();
        assert!(controls.iter().all(|c| !c.dir.exists()));
    }
    #[test]
    fn stale_control_never_reauthenticates() {
        let control = Control::new().unwrap();
        let socket = control.socket();
        let _fake = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert!(control.channel(false).is_err());
        let start = Instant::now();
        drop(control);
        assert!(start.elapsed() < Duration::from_millis(300));
        assert!(!socket.exists());
    }
}
