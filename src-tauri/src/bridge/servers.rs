//! An authenticated, already-open conversation can ask for one command on
//! another authenticated login. No private key or agent socket is ever
//! passed to the requesting server. A failed command is never replayed.
use super::*;
use crate::ssh::{quote, safe_host, Target};
use std::io::Read;
use std::process::{Command, Stdio};
use wait_timeout::ChildExt;

#[derive(Clone)]
struct Destination {
    desktop: Desktop,
    owner: Uuid,
    account: String,
    user: String,
    target: Target,
}
impl Destination {
    fn name(&self) -> &str {
        if self.target.alias.is_empty() {
            &self.target.host
        } else {
            &self.target.alias
        }
    }
    fn description(&self) -> String {
        format!(
            "{} · {}@{}:{}",
            self.name(),
            self.user,
            if self.target.host.is_empty() {
                self.name()
            } else {
                &self.target.host
            },
            self.target.port
        )
    }
    fn valid(&self) -> bool {
        self.desktop.pool.owner() == self.owner
            && !self.desktop.quitting.load(Ordering::Acquire)
            && self.desktop.bridge.bound(self.owner)
            && self
                .desktop
                .session
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|a| {
                    a.conn.device.route == self.owner && a.conn.profile.account == self.account
                })
    }
}

impl Bridge {
    pub(crate) fn bound(&self, route: Uuid) -> bool {
        let inner = self.0.lock().unwrap();
        !inner.local && inner.config.is_some() && inner.route == route
    }
}
fn candidates(app: &AppHandle, source: Option<&Connection>) -> Vec<Destination> {
    let root = app.state::<Desktop>();
    let mut list = vec![];
    for d in crate::servers::entries(&root) {
        let owner = d.pool.owner();
        if !d.bridge.bound(owner) || source.is_some_and(|a| a.device.route == owner) {
            continue;
        }
        let session = d.session.lock().unwrap();
        let c = session.as_ref().map(|a| &a.conn);
        let Some(c) = c.filter(|c| c.device.route == owner) else {
            continue;
        };
        if source
            .is_some_and(|s| s.profile.account != c.profile.account || s.device.id != c.device.id)
        {
            continue;
        }
        let dest = Destination {
            desktop: d.clone(),
            owner,
            account: c.profile.account.clone(),
            user: c.workspace.clone(),
            target: c.target.clone(),
        };
        drop(session);
        if !dest.name().is_empty() && dest.valid() {
            list.push(dest)
        }
    }
    list.sort_by(|a, b| a.name().cmp(b.name()));
    list
}
pub(super) fn directory(app: &AppHandle, source: Option<&Connection>) -> Vec<Value> {
    let mut out = vec![];
    if let Some(c) = source {
        out.push(json!({"kind":"server","id":c.device.route,"name":current_name(c),"online":true,"capabilities":["terminal","files"]}))
    }
    for d in candidates(app, source) {
        out.push(json!({"kind":"server","id":d.owner,"name":d.name(),"online":true,"capabilities":["terminal","files"]}))
    }
    out
}
pub(super) fn source_row(c: &Connection) -> String {
    let location = if !c.target.launcher.is_empty() {
        "Agent 位于启动环境，pt @服务器名 进入宿主机"
    } else if c.is_published(c.instance) && c.agent != crate::profile::Agent::Codex {
        "Agent 位于公共环境，pt '命令' 在工作区执行"
    } else {
        "原生命令在当前 SSH 用户下执行"
    };
    format!(
        "{} · 在线 · terminal, files · {} · ID {}",
        current_name(c),
        location,
        c.device.route
    )
}
pub(super) fn list(app: &AppHandle, source: Option<&Connection>) -> Vec<String> {
    source
        .map(source_row)
        .into_iter()
        .chain(candidates(app, source).into_iter().map(|d| {
            format!(
                "{} · 在线 · pt @{} '命令' · ID {}",
                d.description(),
                quote(d.name()),
                d.owner
            )
        }))
        .collect()
}
pub(super) fn current_name(c: &Connection) -> &str {
    if c.target.alias.is_empty() {
        &c.target.host
    } else {
        &c.target.alias
    }
}
pub(super) fn current(app: &AppHandle, c: &Connection, call: &Call) -> Result<bool, String> {
    let (name, _) = parameters(call)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("请选择服务器".into());
    }
    if name == c.device.route.to_string() {
        return Ok(true);
    }
    if !current_name(c).eq_ignore_ascii_case(name) && !c.target.host.eq_ignore_ascii_case(name) {
        return Ok(false);
    }
    if candidates(app, Some(c))
        .iter()
        .any(|d| d.name().eq_ignore_ascii_case(name) || d.target.host.eq_ignore_ascii_case(name))
    {
        return Err("服务器重名，请使用 devices 列出的 ID".into());
    }
    Ok(true)
}
fn destination(list: Vec<Destination>, name: &str) -> Result<Destination, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("请选择目标服务器".into());
    }
    let mut matches = list.into_iter().filter(|d| {
        d.name().eq_ignore_ascii_case(name)
            || d.target.host.eq_ignore_ascii_case(name)
            || d.owner.to_string() == name
    });
    let first = matches.next().ok_or("服务器未连接或账号不匹配")?;
    if matches.next().is_some() {
        return Err("服务器重名，请使用 devices 列出的 ID".into());
    }
    Ok(first)
}
fn parameters(call: &Call) -> Result<(&str, &str), String> {
    let name = call.args["server"].as_str().ok_or("未指定服务器")?;
    let command = call.args["command"].as_str().ok_or("缺少命令")?;
    if call.tool != "server_ssh"
        || call.args.as_object().map(|a| a.len()) != Some(2)
        || name.len() > 256
        || command.trim().is_empty()
        || command.len() > 8192
        || command.chars().any(|c| {
            (c.is_control() && !matches!(c, '\n' | '\t'))
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
    {
        return Err("仅支持一个目标和一条可见命令".into());
    }
    Ok((name, command))
}
// Use the source login only when it already knows and trusts this host.
// This probe carries no user command, modifies no known_hosts and must finish
// successfully before the direct path can be chosen.
fn direct_command(dest: &Destination, command: &str) -> Option<String> {
    let Target { host, port, .. } = &dest.target;
    if !safe_host(host) || !safe_host(&dest.user) || *port == 0 {
        return None;
    }
    Some(format!("ssh -T -n -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=4 -o ConnectionAttempts=1 -o LogLevel=ERROR -p {port} -l {} -- {} {}",quote(&dest.user),quote(host),quote(command)))
}
// Scope short-lived reachability information to two authenticated login routes.
// Neither the command, its output, nor any authentication material is cached.
type RouteKey = (Uuid, Uuid);
#[derive(Default)]
struct Probes(Mutex<HashMap<RouteKey, (std::time::Instant, bool)>>);
impl Probes {
    fn reachable(&self, key: RouteKey, check: impl FnOnce() -> bool) -> bool {
        {
            let mut saved = self.0.lock().unwrap();
            saved.retain(|_, (at, ok)| {
                at.elapsed() < Duration::from_secs(if *ok { 60 } else { 15 })
            });
            if let Some((_, result)) = saved.get(&key) {
                return *result;
            }
        }
        let direct = check();
        let mut saved = self.0.lock().unwrap();
        if saved.len() < 64 {
            saved.insert(key, (std::time::Instant::now(), direct));
        }
        direct
    }
}
static PROBES: std::sync::LazyLock<Probes> = std::sync::LazyLock::new(Probes::default);

fn route(
    source: Option<&Connection>,
    dest: &Destination,
    command: &str,
) -> Result<Command, String> {
    // The request is already on the desktop. One channel on the target's
    // authenticated login needs neither a probe nor another MFA challenge.
    if let Some(master) = &dest.target.control {
        if !master.alive() {
            return Err("目标服务器已断开，命令未运行".into());
        }
        if !master.busy() {
            return dest.target.command(&format!("exec {command} 2>&1"));
        }
    }
    if let Some(origin) = source {
        let from = &origin.target;
        if let Some(probe) = direct_command(dest, "printf PANETIDE_READY") {
            if PROBES.reachable((origin.device.route, dest.owner), || {
                from.run_bounded(&from.inside(&probe), vec![], 7)
                    .is_ok_and(|s| s.trim() == "PANETIDE_READY")
            }) {
                // DNS and SSH aliases may resolve differently on the source.
                // Check the selected account route on the same transport as the command.
                let guard = r#"import json,pathlib,sys
p=pathlib.Path.home()/'.panetide/users'/sys.argv[1]/'profile.json'
d=json.loads(p.read_text())
sys.exit(0 if d['account']==sys.argv[1] and any(x.get('route')==sys.argv[2] for x in d['devices']) else 1)"#;
                let checked=format!("python3 -c {} {} {} >/dev/null 2>&1 || {{ echo '目标服务器身份未确认，命令未运行' >&2; exit 125; }}; exec {command}",quote(guard),quote(&dest.account),dest.owner);
                let cmd = direct_command(dest, &checked).ok_or("SSH 地址无效")?;
                return from.command(&from.inside(&format!("exec {cmd} 2>&1")));
            }
        }
    }
    dest.target.command(&format!("exec {command} 2>&1"))
}
// Read both pipes concurrently. A short tail must never masquerade as the
// full command result. Keep the one-shot response bounded for noisy builds.
fn run(mut process: Command, alive: impl Fn() -> bool) -> Result<String, String> {
    if !alive() {
        return Err("连接或权限已变化，命令未运行".into());
    }
    let mut child = process
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let drain = |mut pipe: Box<dyn Read + Send>| {
        std::thread::spawn(move || -> Result<String, String> {
            const LIMIT: u64 = 8 * 1024 * 1024;
            let mut bytes = Vec::new();
            pipe.by_ref()
                .take(LIMIT + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() as u64 > LIMIT {
                // Keep draining so the remote job does not block or receive SIGPIPE.
                std::io::copy(&mut pipe, &mut std::io::sink()).map_err(|e| e.to_string())?;
                return Err("命令输出超过单次响应上限，请将结果写入文件后读取".into());
            }
            Ok(String::from_utf8(bytes)
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
        })
    };
    let out = drain(Box::new(child.stdout.take().unwrap()));
    let err = drain(Box::new(child.stderr.take().unwrap()));
    loop {
        if !alive() {
            let _ = child.kill();
            let _ = child.wait();
            return Err("已断开 SSH，请检查远端进程，避免重复执行".into());
        }
        if let Some(status) = child
            .wait_timeout(Duration::from_millis(250))
            .map_err(|e| e.to_string())?
        {
            let stdout = out.join();
            let stderr = err.join();
            let mut text = stdout.map_err(|_| "输出中断")??;
            text.push_str(&stderr.map_err(|_| "输出中断")??);
            return if status.success() {
                Ok(text)
            } else if status.code() == Some(255) || status.code().is_none() {
                Err(format!(
                    "无法确认命令是否完成，未自动重试 · {status}\n{text}"
                ))
            } else {
                Err(format!("远程命令返回错误 · {status}\n{text}"))
            };
        }
    }
}
pub(super) fn request(
    app: &AppHandle,
    origin: &Desktop,
    source: Option<&Connection>,
    call: Call,
    session: &AtomicBool,
) -> Result<Output, String> {
    let (name, command) = parameters(&call)?;
    let owner = origin.pool.owner();
    let valid_source = || {
        !session.load(Ordering::Acquire)
            && source.is_none_or(|c| {
                origin.bridge.bound(owner)
                    && owner == c.device.route
                    && origin.pool.owner() == owner
                    && origin.pool.connected(call.chat_id)
            })
    };
    if !valid_source() {
        return Err("发起端未授权或对话已断开".into());
    }
    let dest = destination(candidates(app, source), name)?;
    let id = Uuid::new_v4();
    let revision = origin.bridge.0.lock().unwrap().revision;
    if !dest.valid() || !valid_source() {
        return Err("连接或权限已变化，未运行".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut inner = origin.bridge.0.lock().unwrap();
        if inner.revision != revision || inner.route != owner || inner.running.len() >= 8 {
            return Err("连接不可用或任务过多".into());
        }
        inner.running.insert(
            id,
            Running {
                wake: None,
                plugin: Plugin::Terminal,
                cancel: cancel.clone(),
            },
        );
    }
    let _=app.emit_to("main","panetide-running",json!({"id":id,"route":owner,"tool":"server_ssh","chatId":call.chat_id,"title":command,"from":dest.description()}));
    // Quote once for the target's login shell, once more if going through SSH.
    let cmd = format!("sh -lc {}", quote(command));
    let result = route(source, &dest, &cmd).and_then(|process| {
        run(process, || {
            !cancel.load(Ordering::Acquire) && valid_source() && dest.valid()
        })
    });
    origin.bridge.0.lock().unwrap().running.remove(&id);
    let status = if cancel.load(Ordering::Acquire) {
        "stopped"
    } else if result.is_ok() {
        "success"
    } else {
        "failed"
    };
    let _ = app.emit_to("main", "panetide-ended", json!({"id":id,"status":status}));
    let _ = app.emit_to(
        "main",
        "panetide-receipt",
        json!({"id":id,"route":owner,"tool":"server_ssh","saved":true}),
    );
    result.map(Output::from)
}
pub(super) fn locate(
    app: &AppHandle,
    source: Option<&Connection>,
    name: &str,
    include_servers: bool,
) -> Result<String, String> {
    let node = app.state::<Desktop>().node()?;
    let (device, server, name) = if let Some(n) = name.strip_prefix("device:") {
        (true, false, n)
    } else if let Some(n) = name.strip_prefix("server:") {
        (false, true, n)
    } else {
        (true, true, name)
    };
    let name = name.trim();
    if name.is_empty() {
        return Err("请指定设备名称或 ID".into());
    }
    let mut found = vec![];
    if device {
        let mut machines = node.devices();
        machines.push((node.station.info(false), true));
        for (info, online) in machines {
            if info.name.to_lowercase() == name.to_lowercase() || info.id == name {
                found.push(("device", info.id, online))
            }
        }
    }
    if server && include_servers {
        if let Some(c) = source {
            if current_name(c).eq_ignore_ascii_case(name)
                || c.target.host.eq_ignore_ascii_case(name)
                || c.device.route.to_string() == name
            {
                found.push(("server", c.device.route.to_string(), true))
            }
        }
        for d in candidates(app, source) {
            if d.name().eq_ignore_ascii_case(name)
                || d.target.host.eq_ignore_ascii_case(name)
                || d.owner.to_string() == name
            {
                found.push(("server", d.owner.to_string(), true))
            }
        }
    }
    match found.as_slice() {
        [] => Err("未找到目标，请运行 pt list".into()),
        [(_, _, false)] => Err("目标设备离线，未执行".into()),
        [(kind, id, true)] => Ok(json!({"kind":kind,"id":id}).to_string()),
        _ => Err("目标重名，请用 @device:名称、@server:名称 或 @ID".into()),
    }
}
pub(super) fn by_route(
    app: &AppHandle,
    source: Option<&Connection>,
    owner: Uuid,
    path: Option<&str>,
) -> Result<Workspace, String> {
    let root = app.state::<Desktop>();
    let slots = root.servers.lock().unwrap().clone();
    for (slot, d) in slots {
        if d.pool.owner() != owner || !d.bridge.bound(owner) {
            continue;
        }
        let auth = d.session.lock().unwrap();
        let c = &auth.as_ref().ok_or("服务器已离线")?.conn;
        if c.device.route != owner
            || source.is_some_and(|s| {
                s.profile.account != c.profile.account || s.device.id != c.device.id
            })
        {
            return Err("登录账号不匹配".into());
        }
        return Ok(Workspace {
            project: None,
            kind: "server".into(),
            id: slot.to_string(),
            path: path.unwrap_or(&c.host_home).to_owned(),
            identity: format!(
                "{}@{}:{}#{}",
                c.workspace, c.target.host, c.target.port, c.profile.account
            ),
        });
    }
    Err("目标服务器未连接或账号不匹配".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn short_lived_probes_are_scoped_and_expire() {
        let probes = Probes::default();
        let key = (Uuid::new_v4(), Uuid::new_v4());
        assert!(!probes.reachable(key, || false));
        assert!(!probes.reachable(key, || panic!("duplicate probe")));
        assert!(probes.reachable((key.1, key.0), || true));
        probes.0.lock().unwrap().get_mut(&key).unwrap().0 -= Duration::from_secs(16);
        assert!(probes.reachable(key, || true));
        assert!(probes.reachable(key, || panic!("duplicate probe")));
    }
    fn dest() -> Destination {
        Destination {
            desktop: Desktop::default(),
            owner: Uuid::new_v4(),
            account: "user".into(),
            user: "alice".into(),
            target: Target {
                host: "build.example".into(),
                alias: "build".into(),
                port: 22,
                ..Default::default()
            },
        }
    }
    #[cfg(unix)]
    #[test]
    #[ignore = "two disposable loopback SSH servers with separate login counters"]
    fn two_authenticated_targets() {
        let login = |var: &str| {
            let mut target = Target {
                host: "127.0.0.1".into(),
                port: std::env::var(var).unwrap().parse().unwrap(),
                user: "fixture".into(),
                ..Default::default()
            };
            target.start_login().unwrap();
            target
        };
        let mut source = super::super::peers::tests::connection();
        source.target = login("PT_SOURCE_PORT");
        let mut d = dest();
        d.target = login("PT_TARGET_PORT");
        let invoke = |cmd: &str| run(route(Some(&source), &d, cmd)?, || true);
        assert_eq!(invoke("identity").unwrap().trim(), "target");
        assert!(invoke("fail").unwrap_err().contains("远程命令返回错误"));
        assert!(invoke("unknown").unwrap_err().contains("未自动重试"));
        assert_eq!(invoke("large").unwrap(), "x".repeat(150000) + "done");
        assert_eq!(invoke("identity").unwrap().trim(), "target");
        d.target.control.as_ref().unwrap().close();
        assert!(invoke("after-close").unwrap_err().contains("未运行"));
    }
    #[test]
    fn only_explicit_unique_destinations_and_visible_commands() {
        assert!(destination(vec![dest(), dest()], "build").is_err());
        assert!(destination(vec![dest()], "build.example").is_ok());
        assert!(destination(vec![dest()], "root@other.example").is_err());
        let mut d = dest();
        let text = direct_command(&d, "printf 'ok'").unwrap();
        assert!(text.contains("StrictHostKeyChecking=yes") && text.contains("ForwardAgent=no"));
        d.target.host = "-oProxyCommand=bad".into();
        assert!(direct_command(&d, "true").is_none());
        for command in ["", "ls\u{202e}", "uname\rshutdown"] {
            assert!(parameters(&Call {
                chat_id: Uuid::new_v4(),
                tool: "server_ssh".into(),
                args: json!({"server":"build","command":command})
            })
            .is_err())
        }
    }
    #[cfg(unix)]
    #[test]
    fn command_is_run_at_most_once_even_on_transport_error() {
        let temp = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let mut process = Command::new("/bin/sh");
        process
            .args(["-c", "echo x >> \"$1\"; exit 255", "qa"])
            .arg(&temp);
        assert!(run(process, || true).unwrap_err().contains("未自动重试"));
        assert_eq!(std::fs::read_to_string(&temp).unwrap(), "x\n");
        let _ = std::fs::remove_file(temp);
        assert!(run(Command::new("this-program-does-not-exist"), || false)
            .unwrap_err()
            .contains("未运行"));
    }
}
