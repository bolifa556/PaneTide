//! OpenSSH remains responsible for keys, host verification, config expansion and proxies.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;

// Classify the *resolved* launcher against the authenticated SSH home.
// A private adapter must use <home>/<installation>/bin/enter and a sibling
// home/ for its reverse socket. Published runtimes do not need an adapter.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeKind {
    #[default]
    Native,
    Managed,
    Custom,
}
impl RuntimeKind {
    pub fn detect(launcher: &str, home: &str) -> Self {
        if launcher.is_empty() {
            Self::Native
        } else if Self::adapter(launcher, home).is_some() {
            Self::Managed
        } else {
            Self::Custom
        }
    }
    pub fn adapter<'a>(launcher: &'a str, home: &str) -> Option<&'a str> {
        let base = launcher.strip_suffix("/bin/enter")?;
        let name = base.strip_prefix(home)?.strip_prefix('/')?;
        (home.starts_with('/') && !matches!(name, "" | "." | "..") && !name.contains('/'))
            .then_some(base)
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub alias: String,
    pub host: String,
    pub user: String,
    pub port: u16,
    pub identity: String,
    #[serde(default)]
    pub explicit_key: bool,
    #[serde(default)]
    pub password_login: bool,
    pub launcher: String,
    #[serde(skip_deserializing)]
    pub runtime: RuntimeKind,
    pub codex: String,
    pub root: String,
    #[serde(skip)]
    pub control: Option<std::sync::Arc<crate::multiplex::Control>>,
}

pub fn safe_host(v: &str) -> bool {
    !v.is_empty()
        && !v.starts_with('-')
        && v.len() < 256
        && v.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".:-_".contains(&c))
}

pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn read_aliases(
    file: &Path,
    base: &Path,
    depth: u8,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<String>,
) {
    if depth > 8 || out.len() > 500 || !seen.insert(file.into()) {
        return;
    }
    let Ok(input) = fs::read_to_string(file) else {
        return;
    };
    for line in input.lines() {
        let line = line.trim_start();
        let Some((field, values)) = line.split_once([' ', '\t', '=']) else {
            continue;
        };
        if !(field.eq_ignore_ascii_case("host") || field.eq_ignore_ascii_case("include")) {
            continue;
        }
        let Ok(tokens) = shell_words::split(values.trim_start_matches([' ', '\t', '='])) else {
            continue;
        };
        for token in tokens {
            if token.starts_with('#') {
                break;
            }
            if field.eq_ignore_ascii_case("host") {
                if safe_host(&token) && !out.contains(&token) {
                    out.push(token)
                }
            } else {
                let file = if let Some(rest) = token.strip_prefix("~/") {
                    base.parent().unwrap_or(base).join(rest)
                } else {
                    base.join(&token)
                };
                if let Ok(entries) = glob::glob(&file.to_string_lossy()) {
                    for included in entries.flatten().take(50) {
                        if included.is_file() {
                            read_aliases(&included, base, depth + 1, seen, out)
                        }
                    }
                }
            }
        }
    }
}
pub(crate) fn login_error(msg: &str) -> String {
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

pub fn executable() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "/usr/bin/ssh"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "ssh"
    }
}
pub fn channel_program() -> PathBuf {
    #[cfg(windows)]
    return crate::platform::root().join("runtime/pt-channel.exe");
    #[cfg(unix)]
    PathBuf::from(executable())
}
#[cfg(target_os = "windows")]
fn hide(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x08000000);
}
#[cfg(not(target_os = "windows"))]
fn hide(_: &mut Command) {}

pub fn hosts() -> Vec<Target> {
    let Some(home) = dirs::home_dir() else {
        return vec![];
    };
    let dir = home.join(".ssh");
    let mut aliases = Vec::new();
    read_aliases(
        &dir.join("config"),
        &dir,
        0,
        &mut HashSet::new(),
        &mut aliases,
    );
    // Resolve only explicit Host entries. OpenSSH handles Match, Include and the first matching value.
    aliases
        .into_iter()
        .take(128)
        .map(|alias| {
            let mut t = Target {
                host: alias.clone(),
                alias,
                port: 22,
                ..Default::default()
            };
            let mut cmd = Command::new(executable());
            hide(&mut cmd);
            cmd.args(["-G", "-o", "CanonicalizeHostname=no", "--", &t.alias]);
            if let Ok(out) = execute(cmd, |_| {}, 3) {
                for line in out.lines() {
                    if let Some((k, v)) = line.split_once(' ') {
                        match k {
                            "hostname" => t.host = v.to_string(),
                            "port" => t.port = v.parse().unwrap_or(22),
                            "user" => t.user = v.to_string(),
                            "identityfile" if t.identity.is_empty() => t.identity = v.to_string(),
                            _ => {}
                        }
                    }
                }
            }
            t
        })
        .collect()
}
// Verify just this alias instead of spawning one ssh process per config entry.
pub fn alias_matches(t: &Target) -> bool {
    if !safe_host(&t.alias) {
        return false;
    }
    let mut cmd = Command::new(executable());
    cmd.args(["-G", "-o", "CanonicalizeHostname=no", "--", &t.alias]);
    execute(cmd, |_| {}, 3).is_ok_and(|text| {
        let field = |key: &str| text.lines().find_map(|ln| ln.strip_prefix(key));
        field("hostname ") == Some(&t.host)
            && field("port ").and_then(|p| p.parse::<u16>().ok()) == Some(t.port)
            && field("proxycommand ").is_none()
            && field("proxyjump ").is_none()
    })
}
pub fn check_path(s: &str) -> Result<(), String> {
    if s.is_empty() || s.starts_with('-') || s.len() > 2048 || s.chars().any(char::is_control) {
        return Err("路径不能为空或包含控制字符".into());
    }
    Ok(())
}
impl Target {
    // Keep the authenticated SSH control socket and host identity. A picker
    // cannot supply a second launcher or change the server's configuration.
    pub(crate) fn host_runtime(&self) -> Result<Self, String> {
        if self.launcher.is_empty() {
            return Err("当前服务器仅有一个运行环境".into());
        }
        let mut t = self.clone();
        t.launcher.clear();
        t.runtime = RuntimeKind::Native;
        t.root = "auto".into();
        Ok(t)
    }

    pub fn channel_args(&self, tty: bool, command: String) -> Result<Vec<String>, String> {
        #[cfg(unix)]
        {
            let mut args = self.ssh_args(tty)?;
            args.push(command);
            Ok(args)
        }
        #[cfg(windows)]
        {
            self.control
                .as_ref()
                .ok_or("请先连接服务器")?
                .channel(tty, command)
        }
    }
    #[cfg(any(unix, test))]
    pub fn ssh_args(&self, tty: bool) -> Result<Vec<String>, String> {
        #[cfg(unix)]
        if let Some(control) = &self.control {
            return control.channel(tty);
        }
        self.login_args(tty)
    }
    pub(crate) fn login_args(&self, tty: bool) -> Result<Vec<String>, String> {
        let mut args = vec![if tty { "-tt" } else { "-T" }.to_string()];
        for o in [
            "BatchMode=yes",
            "IdentitiesOnly=yes",
            "StrictHostKeyChecking=yes",
            "ForwardAgent=no",
            "ConnectTimeout=10",
            "ConnectionAttempts=1",
            "ServerAliveInterval=12",
            "ServerAliveCountMax=3",
            "ClearAllForwardings=yes",
            "PermitLocalCommand=no",
            "RemoteCommand=none",
            "ControlMaster=no",
            "ControlPath=none",
            "EscapeChar=none",
            "LogLevel=ERROR",
        ] {
            if o == "IdentitiesOnly=yes"
                && ((!self.alias.is_empty() && !self.explicit_key) || self.identity.is_empty())
            {
                continue;
            }
            args.extend(["-o".into(), o.into()]);
        }
        if !self.identity.is_empty() && (self.alias.is_empty() || self.explicit_key) {
            check_path(&self.identity)?;
            let key = match self.identity.strip_prefix("~/") {
                Some(path) => dirs::home_dir().unwrap_or_default().join(path),
                None => PathBuf::from(&self.identity),
            };
            if !key.is_absolute() || !key.is_file() {
                return Err("找不到所选私钥文件，请检查路径".into());
            }
            args.extend(["-i".into(), key.to_string_lossy().into_owned()]);
        }
        if !self.alias.is_empty() {
            if !safe_host(&self.alias) {
                return Err("无效的 SSH 配置名称".into());
            }
            args.extend(["--".into(), self.alias.clone()]);
        } else {
            if !safe_host(&self.host) || !safe_host(&self.user) || self.port == 0 {
                return Err("请填写有效的主机、端口和 SSH 用户名".into());
            }
            args.extend([
                "-F".into(),
                "none".into(),
                "-p".into(),
                self.port.to_string(),
                "-l".into(),
                self.user.clone(),
            ]);
            args.extend(["--".into(), self.host.clone()]);
        }
        Ok(args)
    }
    pub fn start_login(&mut self) -> Result<(), String> {
        if self.control.is_none() {
            self.control = Some(std::sync::Arc::new(crate::multiplex::Control::connect(
                self,
            )?));
        }
        Ok(())
    }
    pub fn run(&self, cmd: &str, stdin: Vec<u8>) -> Result<String, String> {
        self.run_bounded(cmd, stdin, 30)
    }
    pub fn run_bounded(&self, cmd: &str, stdin: Vec<u8>, timeout: u64) -> Result<String, String> {
        self.run_with_input(
            cmd,
            move |mut pipe| {
                let _ = pipe.write_all(&stdin);
            },
            timeout,
        )
    }
    pub fn run_with_input(
        &self,
        cmd: &str,
        input: impl FnOnce(std::process::ChildStdin) + Send + 'static,
        timeout: u64,
    ) -> Result<String, String> {
        let result = execute(self.command(cmd)?, input, timeout);
        if result
            .as_ref()
            .is_err_and(|e| e.starts_with("SSH 通道被拒绝"))
        {
            if let Some(control) = &self.control {
                control.note_busy()
            }
        }
        result
    }
    pub(crate) fn command(&self, cmd: &str) -> Result<Command, String> {
        let mut proc = Command::new(channel_program());
        hide(&mut proc);
        // Host-side profile and picker calls run outside a container.
        proc.args(self.channel_args(false, private_command(cmd))?);
        Ok(proc)
    }
    pub fn inside(&self, cmd: &str) -> String {
        let inner = private_command(cmd);
        if self.launcher.is_empty() {
            inner
        } else {
            format!("{} {}", quote(&self.launcher), inner)
        }
    }
}

// The launcher may change HOME. Resolve the private tools inside the selected
// runtime, and only for PaneTide helpers. No login shell startup file is touched.
pub(crate) fn private_command(cmd: &str) -> String {
    if !cmd.starts_with("python3 ") {
        return cmd.into();
    }
    format!(
        "sh -c {} panetide {}",
        quote(
            r#"if [ -d "$HOME/.panetide/toolchain" ] && [ ! -L "$HOME/.panetide/toolchain" ]; then PATH="$HOME/.panetide/toolchain:$PATH"; export PATH; fi; exec "$@""#
        ),
        cmd
    )
}

fn collect(pipe: impl Read) -> Vec<u8> {
    let mut buf = Vec::new();
    let _ = pipe.take(4_194_304).read_to_end(&mut buf);
    buf
}

pub(crate) fn execute(
    cmd: Command,
    input: impl FnOnce(std::process::ChildStdin) + Send + 'static,
    timeout: u64,
) -> Result<String, String> {
    execute_reporting(cmd, input, timeout, None)
}

pub(crate) fn execute_reporting(
    mut cmd: Command,
    input: impl FnOnce(std::process::ChildStdin) + Send + 'static,
    timeout: u64,
    progress: Option<tauri::ipc::Channel<serde_json::Value>>,
) -> Result<String, String> {
    let local = cmd.get_program() != channel_program().as_os_str()
        && cmd.get_program() != std::ffi::OsStr::new(executable());
    crate::platform::hidden(&mut cmd);
    let mut p = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            if local {
                format!("无法启动本机程序 · {e}")
            } else {
                format!("无法运行 OpenSSH · {e}")
            }
        })?;
    let stdin = p.stdin.take().unwrap();
    let out = p.stdout.take().unwrap();
    let err = p.stderr.take().unwrap();
    let reader = thread::spawn(move || {
        let Some(channel) = progress else {
            return collect(out);
        };
        use std::io::{BufRead, BufReader};
        let mut body = Vec::new();
        for line in BufReader::new(out)
            .take(4_194_304)
            .split(b'\n')
            .map_while(Result::ok)
        {
            if let Some(packet) = line.strip_prefix(b"PT_PROGRESS ") {
                if let Ok(event) = serde_json::from_slice::<serde_json::Value>(packet) {
                    let _ = channel.send(event);
                }
            } else {
                body.extend(line);
                body.push(b'\n');
            }
        }
        body
    });
    let errors = thread::spawn(move || collect(err));
    thread::spawn(move || input(stdin));
    let Some(status) = p
        .wait_timeout(Duration::from_secs(timeout))
        .map_err(|e| e.to_string())?
    else {
        let _ = p.kill();
        let _ = p.wait();
        return Err(if local {
            "本机操作超时，请检查程序和网络".into()
        } else {
            "SSH 请求超时，请检查网络和运行环境".into()
        });
    };
    let out = reader.join().unwrap_or_default();
    let err = errors.join().unwrap_or_default();
    if !status.success() {
        let e = String::from_utf8_lossy(&err);
        if e.contains("Host key verification failed")
            || e.contains("REMOTE HOST IDENTIFICATION HAS CHANGED")
        {
            return Err(
                "服务器指纹尚未确认或已改变。请先在系统终端用 ssh 核验主机指纹，再重新连接。"
                    .into(),
            );
        }
        if e.contains("session request failed") || e.contains("Session open refused") {
            return Err("SSH 通道被拒绝，请检查并发会话上限或服务器策略".into());
        }
        if e.contains("Permission denied (publickey") {
            return Err("SSH 公钥认证失败，请检查目标用户和已授权的密钥".into());
        }
        let reason = e
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(450)
            .collect::<String>();
        return Err(if reason.is_empty() {
            if local {
                format!("本机程序已退出 · {status}")
            } else if status.code() == Some(255) {
                "SSH 连接已断开，请重新连接服务器".into()
            } else {
                format!("远程操作未完成 · {status}")
            }
        } else {
            reason
        });
    }
    String::from_utf8(out).map_err(|_| "远程输出不是 UTF-8".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn adapter_must_have_a_private_home_relative_to_the_ssh_login() {
        let home = "/home/dev";
        assert_eq!(RuntimeKind::detect("", home), RuntimeKind::Native);
        assert_eq!(
            RuntimeKind::detect("/home/dev/test-lab/bin/enter", home),
            RuntimeKind::Managed
        );
        assert_eq!(
            RuntimeKind::detect("/opt/test-lab/bin/enter", home),
            RuntimeKind::Custom
        );
        assert_eq!(
            RuntimeKind::detect("/home/dev/../bin/enter", home),
            RuntimeKind::Custom
        );
    }
    #[test]
    fn config_uses_explicit_key_only_when_selected() {
        let key = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::write(&key, b"fixture").unwrap();
        let mut t = Target {
            alias: "lab".into(),
            identity: key.to_string_lossy().into_owned(),
            ..Default::default()
        };
        assert!(!t.ssh_args(false).unwrap().iter().any(|v| v == "-i"));
        t.explicit_key = true;
        let args = t.ssh_args(false).unwrap();
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "-i" && pair[1] == t.identity));
        assert!(args.contains(&"IdentitiesOnly=yes".into()));
        assert_eq!(args.last().unwrap(), "lab");
        std::fs::remove_file(key).unwrap();
        assert!(t.ssh_args(false).is_err());
    }
    #[test]
    fn args_are_safe() {
        let mut t = Target {
            user: "dev".into(),
            port: 22,
            host: "example.com".into(),
            ..Default::default()
        };
        assert_eq!(t.ssh_args(true).unwrap()[0], "-tt");
        t.host = "-oProxyCommand=bad".into();
        assert!(t.ssh_args(false).is_err());
        t.alias = "wrong;hostname".into();
        assert!(t.ssh_args(false).is_err());
        assert_eq!(quote("a'b"), "'a'\\''b'");
    }
    #[test]
    fn aliases() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().simple().to_string());
        fs::create_dir(&base).unwrap();
        fs::write(
            base.join("config"),
            "Host first second # foo\nHost * !disabled ?wild\nInclude one.inc\nHost=first\n",
        )
        .unwrap();
        fs::write(base.join("one.inc"), "Host example\nInclude config\n").unwrap();
        let mut aliases = Vec::new();
        read_aliases(
            &base.join("config"),
            &base,
            0,
            &mut HashSet::new(),
            &mut aliases,
        );
        assert_eq!(aliases, ["first", "second", "example"]);
        fs::remove_dir_all(base).unwrap()
    }
}
