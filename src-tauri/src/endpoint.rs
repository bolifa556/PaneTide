//! A terminal runs only after an authorized, single-use grant is consumed.
//! The authenticated transport supplies bytes, never a second command.
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io;
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
};
#[derive(Clone)]
struct Shell {
    exe: PathBuf,
    home: PathBuf,
}
impl Shell {
    fn current() -> Result<Self, String> {
        let home = dirs::home_dir()
            .filter(|p| p.is_dir())
            .ok_or("无法读取本机用户目录")?;
        #[cfg(unix)]
        let exe = std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_file())
            .unwrap_or_else(|| PathBuf::from("/bin/sh"));
        #[cfg(windows)]
        let exe = PathBuf::from("powershell.exe");
        Ok(Self { exe, home })
    }
    fn args(&self, cmd: Option<&str>) -> Vec<String> {
        #[cfg(unix)]
        let (login, command) = ("-l", "-lc");
        #[cfg(windows)]
        let (login, command) = ("-NoLogo", "-Command");
        match cmd {
            None => vec![login.into()],
            Some(s) => vec![command.into(), s.into()],
        }
    }
    fn env(&self) -> Vec<(&'static str, std::ffi::OsString)> {
        let mut vars = vec![
            ("HOME", self.home.clone().into_os_string()),
            ("SHELL", self.exe.clone().into_os_string()),
            ("TERM", "xterm-256color".into()),
        ];
        for name in [
            "PATH",
            "USER",
            "LOGNAME",
            "LANG",
            "LC_CTYPE",
            "TMPDIR",
            "SystemRoot",
            "ComSpec",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "TEMP",
        ] {
            if let Some(v) = std::env::var_os(name) {
                vars.push((name, v))
            }
        }
        vars
    }
    fn command(&self, cmd: &str) -> std::process::Command {
        #[cfg(windows)]
        if let Some(mut c) = copy_command(cmd) {
            c.current_dir(&self.home).env_clear().envs(self.env());
            return c;
        }
        let mut c = std::process::Command::new(&self.exe);
        crate::platform::hidden(&mut c);
        c.current_dir(&self.home)
            .env_clear()
            .envs(self.env())
            .args(self.args(Some(cmd)));
        c
    }
}
// pt cp sends the same audited Python transfer worker on every OS.
// Match the complete worker before translating its POSIX argument quoting.
#[cfg(windows)]
fn copy_command(text: &str) -> Option<std::process::Command> {
    if !text.starts_with("python3 -I -c ") {
        return None;
    }
    let args = shell_words::split(text).ok()?;
    let source = include_str!("panetide_cli.py")
        .split_once("COPY_WORKER = r\"\"\"")?
        .1
        .split_once("\"\"\"")?
        .0;
    if args.len() != 8 || args[3] != source || !matches!(args[4].as_str(), "read" | "write") {
        return None;
    }
    let mut cmd = crate::platform::python_command();
    cmd.args(&args[1..]);
    Some(cmd)
}
pub fn shell_path() -> Result<String, String> {
    Ok(Shell::current()?.exe.display().to_string())
}

pub fn check() -> Result<String, String> {
    use wait_timeout::ChildExt;

    let shell = Shell::current()?;
    let pair = native_pty_system()
        .openpty(size(80, 24))
        .map_err(|_| "系统无法创建交互终端")?;
    drop(pair);
    let mut child = shell
        .command("exit 0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动本机 Shell · {e}"))?;
    match child.wait_timeout(Duration::from_secs(5)) {
        Ok(Some(status)) if status.success() => Ok(shell.exe.display().to_string()),
        Ok(Some(_)) => Err("Shell 自检失败，请检查登录脚本".into()),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            Err("Shell 启动超时，请检查登录脚本".into())
        }
    }
}
#[derive(Debug)]
pub(crate) enum Request {
    Tracked(Box<Request>, Box<crate::bridge::receipt::TerminalActivity>),
    Exec(String),
    Interactive,
    Directory(PathBuf, Option<String>),
    Ssh(Vec<String>, bool),
}
impl Request {
    pub(crate) fn tracked(
        self,
        app: &tauri::AppHandle,
        owner: uuid::Uuid,
        call: &crate::bridge::Call,
        from: Option<&str>,
    ) -> Self {
        Self::Tracked(
            Box::new(self),
            Box::new(crate::bridge::receipt::TerminalActivity::new(
                app, owner, call, from,
            )),
        )
    }
    pub fn parse(call: &crate::bridge::Call) -> Result<Self, String> {
        let cmd = call.args.get("command").and_then(|v| v.as_str());
        let cwd = call
            .args
            .get("cwd")
            .map(|v| v.as_str().ok_or("无效目录"))
            .transpose()?;
        if let Some(path) = cwd {
            crate::ssh::check_path(path)?;
            if !std::path::Path::new(path).is_absolute() {
                return Err("工作区必须使用绝对路径".into());
            }
        }
        let action = match (call.args["mode"].as_str(), cmd) {
            (Some("exec"), Some(s))
                if !s.trim().is_empty() && s.len() <= 32768 && !s.contains('\0') =>
            {
                Self::Exec(s.to_owned())
            }
            (Some("pty"), None) => Self::Interactive,
            _ => return Err("终端请求不完整，请更新发起端 PaneTide".into()),
        };
        Ok(if let Some(path) = cwd {
            Self::Directory(path.into(), cmd.map(str::to_owned))
        } else {
            action
        })
    }
}

const INPUT: u8 = 1;
const EOF: u8 = 2;
const RESIZE: u8 = 3;
const INTERRUPT: u8 = 4;
const OUT: u8 = 11;
const ERR: u8 = 12;
const EXIT: u8 = 13;
const CHUNK: usize = 32768;
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(4, 800),
        rows: rows.clamp(2, 400),
        pixel_width: 0,
        pixel_height: 0,
    }
}

async fn frame<W: AsyncWrite + Unpin>(w: &mut W, kind: u8, bytes: &[u8]) -> io::Result<()> {
    let mut header = [kind, 0, 0, 0, 0];
    header[1..].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
    w.write_all(&header).await?;
    w.write_all(bytes).await
}
enum Input {
    Data(Vec<u8>),
    Eof,
    Resize(PtySize),
    Interrupt,
}
async fn receive<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<Input> {
    let kind = r.read_u8().await?;
    let n = r.read_u32().await? as usize;
    match (kind, n) {
        (INPUT, 1..=CHUNK) => {
            let mut bytes = vec![0; n];
            r.read_exact(&mut bytes).await?;
            Ok(Input::Data(bytes))
        }
        (EOF, 0) => Ok(Input::Eof),
        (RESIZE, 4) => Ok(Input::Resize(size(
            r.read_u16().await?,
            r.read_u16().await?,
        ))),
        (INTERRUPT, 0) => Ok(Input::Interrupt),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}
pub async fn serve<T: AsyncRead + AsyncWrite + Unpin>(stream: T, request: Request) {
    if let Request::Tracked(action, mut activity) = request {
        if !activity.start() {
            return;
        }
        let code = match Shell::current() {
            Ok(shell) => {
                tokio::select! {code=serve_in(stream,*action,shell)=>code,_=activity.cancelled()=>None}
            }
            Err(_) => Some(126),
        };
        activity.complete(code);
    } else if let Ok(shell) = Shell::current() {
        serve_in(stream, request, shell).await;
    }
}
async fn serve_in<T: AsyncRead + AsyncWrite + Unpin>(
    stream: T,
    request: Request,
    shell: Shell,
) -> Option<u32> {
    let (mut r, mut w) = tokio::io::split(stream);
    let result = match request {
        Request::Tracked(..) => return None,
        Request::Exec(cmd) => exec(&mut r, &mut w, &shell, &cmd).await,
        Request::Interactive => interactive(&mut r, &mut w, &shell).await,
        Request::Directory(path, Some(cmd)) => {
            let mut c = shell.command(&cmd);
            c.current_dir(path);
            stream_command(&mut r, &mut w, c).await
        }
        Request::Directory(path, None) => {
            let mut c = shell.interactive();
            c.cwd(path);
            stream_pty(&mut r, &mut w, c).await
        }
        Request::Ssh(args, false) => {
            let mut c = std::process::Command::new(crate::ssh::channel_program());
            crate::platform::hidden(&mut c);
            c.args(args);
            stream_command(&mut r, &mut w, c).await
        }
        Request::Ssh(args, true) => {
            let mut c = CommandBuilder::new(crate::ssh::channel_program());
            c.args(args);
            stream_pty(&mut r, &mut w, c).await
        }
    };
    let status = match result {
        Ok(status) => status,
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::BrokenPipe
                    | io::ErrorKind::InvalidData
            ) =>
        {
            return None
        }
        Err(e) => {
            let _ = frame(&mut w, ERR, format!("本机终端运行失败 · {e}\n").as_bytes()).await;
            126
        }
    };
    let _ = frame(&mut w, EXIT, &status.to_be_bytes()).await;
    let _ = w.shutdown().await;
    Some(status)
}
// Each command owns a new process group. Cancellation must stop its pipeline too.
#[cfg(unix)]
struct CommandGroup(Option<u32>);
#[cfg(unix)]
impl Drop for CommandGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0.filter(|pid| *pid > 1 && *pid <= i32::MAX as u32) {
            // SAFETY: only our unreaped child's private process group is targeted.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
}
async fn exec<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    r: &mut R,
    w: &mut W,
    shell: &Shell,
    cmd: &str,
) -> io::Result<u32> {
    stream_command(r, w, shell.command(cmd)).await
}
async fn stream_command<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    r: &mut R,
    w: &mut W,
    command: std::process::Command,
) -> io::Result<u32> {
    let mut process = tokio::process::Command::from(command);
    #[cfg(unix)]
    process.process_group(0);
    let mut child = process
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    #[cfg(unix)]
    let mut group = CommandGroup(child.id());
    let mut input = child.stdin.take();
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let receive_input = async {
        loop {
            match receive(r).await? {
                Input::Data(data) => {
                    if let Some(w) = input.as_mut() {
                        if w.write_all(&data).await.is_err() {
                            input = None;
                        }
                    }
                }
                Input::Eof => input = None,
                Input::Interrupt => return Ok(130),
                Input::Resize(_) => {}
            }
        }
    };
    let transmit = async {
        let (mut a, mut b) = (vec![0; CHUNK], vec![0; CHUNK]);
        let (mut stdout, mut stderr) = (true, true);
        while stdout || stderr {
            tokio::select! {
                n=out.read(&mut a),if stdout=>{let n=n?;if n==0{stdout=false}else{frame(w,OUT,&a[..n]).await?;}},
                n=err.read(&mut b),if stderr=>{let n=n?;if n==0{stderr=false}else{frame(w,ERR,&b[..n]).await?;}},
            }
        }
        let status = child.wait().await?;
        #[cfg(unix)]
        {
            group.0 = None;
        }
        Ok(status.code().unwrap_or(130) as u32)
    };
    tokio::select! {v=receive_input=>v,v=transmit=>v}
}
struct ChildGuard(Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut guard) = self.0.take() {
            let _ = guard.kill();
        }
    }
}
async fn interactive<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    r: &mut R,
    w: &mut W,
    shell: &Shell,
) -> io::Result<u32> {
    stream_pty(r, w, shell.interactive()).await
}
impl Shell {
    fn interactive(&self) -> CommandBuilder {
        let mut launch = CommandBuilder::new(&self.exe);
        launch.env_clear();
        for (k, v) in self.env() {
            launch.env(k, v)
        }
        launch.cwd(&self.home);
        launch.args(self.args(None));
        launch
    }
}
async fn stream_pty<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    r: &mut R,
    w: &mut W,
    launch: CommandBuilder,
) -> io::Result<u32> {
    let first = tokio::time::timeout(Duration::from_secs(8), receive(r))
        .await
        .map_err(|_| io::ErrorKind::TimedOut)??;
    let Input::Resize(sz) = first else {
        return Err(io::ErrorKind::InvalidData.into());
    };
    let pair = native_pty_system().openpty(sz).map_err(io::Error::other)?;
    let mut reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
    let mut writer = pair.master.take_writer().map_err(io::Error::other)?;
    let mut child = pair.slave.spawn_command(launch).map_err(io::Error::other)?;
    drop(pair.slave);
    let mut guard = ChildGuard(Some(child.clone_killer()));
    let (tx, mut rx) = mpsc::channel(8);
    tokio::task::spawn_blocking(move || {
        let mut buf = [0; 16384];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || tx.blocking_send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let done = tokio::task::spawn_blocking(move || child.wait().map(|s| s.exit_code()));
    let (input, mut data) = mpsc::channel::<Vec<u8>>(8);
    tokio::task::spawn_blocking(move || {
        while let Some(bytes) = data.blocking_recv() {
            if writer.write_all(&bytes).is_err() {
                break;
            }
        }
    });
    let upload = async move {
        loop {
            let bytes = match receive(r).await? {
                Input::Data(bytes) => bytes,
                Input::Resize(sz) => {
                    pair.master.resize(sz).map_err(io::Error::other)?;
                    continue;
                }
                Input::Interrupt => vec![3],
                Input::Eof => vec![4],
            };
            input
                .send(bytes)
                .await
                .map_err(|_| io::ErrorKind::BrokenPipe)?;
        }
    };
    let download = async {
        while let Some(bytes) = rx.recv().await {
            frame(w, OUT, &bytes).await?
        }
        let code = done.await.map_err(io::Error::other)??;
        guard.0.take();
        Ok(code)
    };
    tokio::select! {v=upload=>v,v=download=>v}
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, PermissionsExt},
    };
    use tokio::{io::AsyncBufReadExt, net::UnixListener, time::timeout};
    use uuid::Uuid;
    struct Lab(PathBuf);
    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    async fn machine(label: &str) {
        let lab = Lab(PathBuf::from("/tmp").join(format!("pt-{}", Uuid::new_v4().simple())));
        let root = &lab.0;
        fs::DirBuilder::new().mode(0o700).create(root).unwrap();
        fs::create_dir(root.join(".panetide")).unwrap();
        let route = Uuid::new_v4();
        let chat = Uuid::new_v4();
        let marker = Uuid::new_v4().to_string();
        fs::write(root.join("marker"), &marker).unwrap();
        fs::write(root.join("pt"), include_bytes!("panetide_cli.py")).unwrap();
        fs::write(root.join("tmux"), format!("#!/bin/sh\necho {route}\n")).unwrap();
        fs::set_permissions(root.join("tmux"), fs::Permissions::from_mode(0o700)).unwrap();
        let listener =
            UnixListener::bind(root.join(format!(".panetide/d-{}.sock", route.simple()))).unwrap();
        let shell = Shell {
            home: root.clone(),
            exe: "/bin/sh".into(),
        };
        let run = |cmd: Option<&str>, data: Vec<u8>, named: bool| {
            let mut process = tokio::process::Command::new("/usr/bin/python3");
            process
                .env_clear()
                .env("HOME", root)
                .env("PATH", root)
                .current_dir(root)
                .kill_on_drop(true)
                .args(["pt", "--chat", &chat.to_string()])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if named {
                process.arg(format!("@{label}"));
            }
            if let Some(s) = cmd {
                process.arg(s);
            }
            let shell = shell.clone();
            let listener = &listener;
            async move {
                let mut child = process.spawn().unwrap();
                let mut stdin = child.stdin.take().unwrap();
                let client = async move {
                    let (_, out) = tokio::join!(
                        async move {
                            stdin.write_all(&data).await.unwrap();
                            drop(stdin)
                        },
                        child.wait_with_output()
                    );
                    out.unwrap()
                };
                let target = async {
                    if named {
                        let (mut control, _) = listener.accept().await.unwrap();
                        let mut packet = String::new();
                        tokio::io::BufReader::new(&mut control)
                            .read_line(&mut packet)
                            .await
                            .unwrap();
                        let lookup: crate::bridge::Call = serde_json::from_str(&packet).unwrap();
                        assert_eq!(lookup.tool, "locate");
                        assert_eq!(lookup.args["name"], label);
                        let target = serde_json::json!({"kind":"device","id":label});
                        let reply = serde_json::json!({"ok":true,"result":target.to_string()});
                        control
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap()
                    }
                    let (mut control, _) = listener.accept().await.unwrap();
                    let mut request = String::new();
                    tokio::io::BufReader::new(&mut control)
                        .read_line(&mut request)
                        .await
                        .unwrap();
                    let mut call: crate::bridge::Call = serde_json::from_str(&request).unwrap();
                    assert_eq!(call.chat_id, chat);
                    if named {
                        assert_eq!(
                            call.args.as_object_mut().unwrap().remove("device").unwrap(),
                            label
                        );
                    } else {
                        assert_eq!(call.tool, "workspace");
                        call.tool = "terminal_connect".into();
                        call.args["cwd"] = serde_json::json!(root.join(".panetide"));
                    }
                    crate::bridge::catalog::validate(&call).unwrap();
                    let action = Request::parse(&call).unwrap();
                    let ticket = Uuid::new_v4();
                    let info = serde_json::json!({"terminal":1,"route":route,"reverse":ticket});
                    let reply = serde_json::json!({"ok":true,"result":info.to_string()});
                    control
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut header = String::new();
                    tokio::io::BufReader::new(&mut socket)
                        .read_line(&mut header)
                        .await
                        .unwrap();
                    assert_eq!(
                        serde_json::from_str::<serde_json::Value>(&header).unwrap(),
                        serde_json::json!({"reverse":ticket})
                    );
                    socket.write_all(b"1").await.unwrap();
                    serve_in(socket, action, shell).await;
                };
                tokio::join!(client, target).0
            }
        };
        let out = run(
            Some("cat marker; printf warning >&2; exit 19"),
            vec![],
            true,
        )
        .await;
        assert_eq!(out.status.code(), Some(19), "{out:?}");
        assert_eq!(out.stdout, marker.as_bytes());
        assert_eq!(out.stderr, b"warning");
        let bytes = (0..1048576).map(|i| (i % 256) as u8).collect::<Vec<_>>();
        let out = run(Some("tee copy"), bytes.clone(), false).await;
        assert!(out.status.success(), "{:?}", out.stderr);
        assert_eq!(out.stdout.len(), bytes.len());
        assert!(out.stdout == bytes && fs::read(root.join(".panetide/copy")).unwrap() == bytes);
        let out = run(None, b"cat ../marker\nexit 7\n".to_vec(), false).await;
        assert_eq!(out.status.code(), Some(7), "{out:?}");
        assert!(String::from_utf8_lossy(&out.stdout).contains(&marker));
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn isolated_machines_without_ssh() {
        timeout(Duration::from_secs(20), async {
            tokio::join!(machine("工作室"), machine("Laptop B"), machine("mini"));
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn interrupt_stops_command_pipeline() {
        let (mut c, s) = tokio::io::duplex(256);
        let shell = Shell {
            exe: "/bin/sh".into(),
            home: std::env::temp_dir(),
        };
        let task = tokio::spawn(serve_in(
            s,
            Request::Exec("sleep 30 & echo $!; wait".into()),
            shell,
        ));
        timeout(Duration::from_secs(5), async {
            assert_eq!(c.read_u8().await.unwrap(), OUT);
            let n = c.read_u32().await.unwrap();
            let mut data = vec![0; n as usize];
            c.read_exact(&mut data).await.unwrap();
            let pid = String::from_utf8(data)
                .unwrap()
                .trim()
                .parse::<i32>()
                .unwrap();
            frame(&mut c, INTERRUPT, &[]).await.unwrap();
            assert_eq!(c.read_u8().await.unwrap(), EXIT);
            assert_eq!(c.read_u32().await.unwrap(), 4);
            assert_eq!(c.read_u32().await.unwrap(), 130);
            task.await.unwrap();
            while unsafe { libc::kill(pid, 0) } == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn reject_invalid_input_without_starting_interactive_shell() {
        let (mut client, mut server) = tokio::io::duplex(64);
        client.write_all(&[1, 255, 255, 255, 255]).await.unwrap();
        assert_eq!(
            receive(&mut server).await.err().unwrap().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
