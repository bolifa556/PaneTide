mod programs;
use programs::registration;
pub mod remember;
use crate::ssh::{check_path, quote, Target};
use rand_core::OsRng;
use rand_core::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Deserialize)]
pub struct Login {
    #[serde(skip)]
    pub account: String,
    pub target: Target,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugins: Vec<String>,
    #[serde(default)]
    pub route: Uuid,
    pub id: Uuid,
    pub name: String,
    pub workspace: String,
    pub last_seen: u64,
    pub platform: String,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Project {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub native: std::collections::BTreeMap<Uuid, Uuid>,
    pub id: Uuid,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub pinned: bool,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Branch {
    pub source: Uuid,
    pub turn: Option<String>,
}
impl Branch {
    pub fn validate(&self) -> Result<(), String> {
        if self.source.is_nil()
            || self.turn.as_deref().is_some_and(|v| {
                v.is_empty()
                    || v.len() > 128
                    || !v
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b))
            })
        {
            return Err("无效的分支起点".into());
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<Branch>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub structured: bool,
    #[serde(default)]
    pub instance: Uuid,
    pub agent: Agent,
    pub id: Uuid,
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub linked_workspace: bool,
    pub name: String,
    pub created: u64,
    pub updated: u64,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub thread: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transfer: Option<Value>,
    #[serde(default)]
    pub custom_name: bool,
}
// Only instance / chat identifiers and the last confirmed public turn are
// carried by the index, never executable paths or a provider session dump.
pub(crate) fn validate_transfer(id: Uuid, t: &Value) -> Result<(), String> {
    let err = "对话接续信息无效";
    let uuid = |v: &Value| {
        v.as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .filter(|k| !k.is_nil())
            .ok_or(err)
    };
    let root = uuid(&t["root"])?;
    if t.to_string().len() > 65536 {
        return Err(err.into());
    }
    if id != root {
        if t.as_object().is_none_or(|obj| obj.len() != 1) {
            return Err(err.into());
        }
        return Ok(());
    }
    let active = uuid(&t["active"])?;
    let mut keys = std::collections::HashSet::new();
    let mut ids = std::collections::HashSet::new();
    if t["revision"].as_u64().unwrap_or(0) == 0 {
        return Err(err.into());
    }
    for member in t["sessions"].as_array().ok_or(err)? {
        let key = member["key"]
            .as_str()
            .filter(|k| !k.is_empty() && k.len() < 1024 && !k.chars().any(char::is_control))
            .ok_or(err)?;
        if !keys.insert(key) || !ids.insert(uuid(&member["id"])?) {
            return Err(err.into());
        }
        if !member["agent"]
            .as_str()
            .and_then(Agent::from_id)
            .is_some_and(|a| a.structured())
        {
            return Err(err.into());
        }
        for field in ["lastReply", "lastQuestion", "lastMessage"] {
            if !member[field].is_null()
                && !member[field]
                    .as_str()
                    .is_some_and(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err(err.into());
            }
        }
    }
    if !ids.contains(&active) || !ids.contains(&root) {
        return Err(err.into());
    }
    Ok(())
}
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Account {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub instances: std::collections::BTreeMap<String, Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled: Vec<Uuid>,
    pub version: u64,
    pub account: String,
    pub devices: Vec<Device>,
    pub projects: Vec<Project>,
    #[serde(default, rename = "defaultWorkspace")]
    pub default_workspace: String,
    pub chats: Vec<Chat>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub choices: crate::choices::Choices,
    #[serde(default)]
    pub prompt_at: u64,
    pub instructions: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    profile: Account,
    #[serde(default, rename = "linkKey")]
    link_key: Option<[u8; 32]>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_system: Option<HostSystem>,
    #[serde(skip)]
    pub versions: std::collections::BTreeMap<Uuid, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub public_agents: Vec<Publication>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unavailable: Vec<Uuid>,
    pub instance: Uuid,
    pub agent: Agent,
    pub target: Target,
    pub profile: Account,
    pub device: Device,
    #[serde(skip)]
    pub previous_route: Option<Uuid>,
    pub codex_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog: Option<Value>,
    pub workspace: String,
    pub runtime_home: String,
    // The SSH account's configured environment is stable across anchor changes.
    pub runtime_launcher: String,
    // Per SSH login, shared by clones. The primary HOME is already prepared.
    // Check the other one only on first use and allow retry after a failure.
    #[serde(skip)]
    pub(crate) secondary: Option<(bool, std::sync::Arc<std::sync::Mutex<bool>>)>,
    pub signed_out: bool,
    pub personal_workspace: String,
    pub host_home: String,
}
#[derive(Clone)]
pub struct Auth {
    initial_quotas: std::collections::HashMap<Uuid, Value>,
    pub(crate) sync_stamp: Option<(u64, std::collections::HashMap<Uuid, String>)>,
    pub peer_key: zeroize::Zeroizing<[u8; 32]>,
    pub conn: Connection,
    pub(crate) storage: Target,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct HostSystem {
    name: String,
    arch: String,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Remote {
    #[serde(default)]
    host_system: Option<HostSystem>,
    #[serde(default)]
    host_quotas: std::collections::HashMap<String, Value>,
    #[serde(default)]
    host_agents: Vec<Publication>,
    #[serde(default)]
    launcher_missing: bool,
    #[serde(default)]
    delta: bool,
    #[serde(default)]
    removed: Vec<Uuid>,
    host_home: String,
    workspace: String,
    launcher: String,
    profile: Option<Stored>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    launcher: String,
    root: String,
    kind: Agent,
    path: Option<String>,
    #[serde(default)]
    native: bool,
}
impl Options {
    pub fn server(t: &Target) -> Self {
        Self {
            launcher: t.launcher.clone(),
            root: "auto".into(),
            kind: Agent::Codex,
            path: None,
            native: false,
        }
    }
}
include!(concat!(env!("OUT_DIR"), "/agents.rs"));
#[derive(Clone, Serialize, Deserialize)]
pub struct Publication {
    #[serde(default)]
    pub native: bool,
    pub kind: Agent,
    pub path: String,
    pub environment: String,
    pub managed: bool,
}
#[derive(Serialize, Deserialize)]
struct Candidate {
    kind: Agent,
    name: String,
    path: String,
    version: String,
    problem: String,
    #[serde(default)]
    native: bool,
    #[serde(default, rename = "signedOut")]
    signed_out: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    #[serde(default, skip_serializing)]
    quota_snapshot: std::collections::HashMap<String, Value>,
    #[serde(default)]
    public_agents: Vec<Publication>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_error: Option<String>,
    runtime_home: String,
    root: String,
    agents: Vec<Candidate>,
    #[serde(default)]
    runtime: crate::ssh::RuntimeKind,
}
#[derive(Clone)]
pub struct Pending {
    peer_key: zeroize::Zeroizing<[u8; 32]>,
    target: Target,
    account: String,
    remote: Remote,
}
impl Pending {
    pub fn runtime(&self) -> Target {
        self.target.clone()
    }

    pub fn runtime_for(&self, launcher: &str) -> Result<Target, String> {
        let mut t = self.runtime();
        if launcher != "auto" {
            t.launcher = launcher.to_owned();
            if let Some(rest) = launcher.strip_prefix("~/") {
                t.launcher = format!("{}/{}", self.remote.host_home, rest)
            }
            if !t.launcher.is_empty() {
                check_path(&t.launcher)?;
                if !t.launcher.starts_with('/') {
                    return Err("启动器请使用绝对路径或 ~/ 开头的路径".into());
                }
            }
        }
        t.runtime = crate::ssh::RuntimeKind::detect(&t.launcher, &self.remote.host_home);
        Ok(t)
    }
    pub fn detect(&self, options: &Options) -> Result<(Target, Probe), String> {
        let default = self.runtime_for(&options.launcher)?;
        let registry = self.remote.profile.as_ref().map(|s| &s.profile);
        let target = if options.native {
            default.host_runtime()?
        } else {
            default.clone()
        };
        let mut probe = probe_programs(&target, registry, options, options.path.is_none())?;
        // Selecting a program inside a private launcher still makes published
        // programs from the SSH host available. Use the login snapshot rather
        // than probing the other runtime again on every selection.
        if !options.native && options.path.is_some() && !target.launcher.is_empty() {
            probe
                .public_agents
                .extend(self.remote.host_agents.iter().cloned().map(|mut p| {
                    p.native = true;
                    p
                }));
        }
        Ok((
            target,
            Probe {
                runtime: default.runtime,
                ..probe
            },
        ))
    }
}
fn probe_programs(
    t: &Target,
    registry: Option<&Account>,
    options: &Options,
    inventory: bool,
) -> Result<Probe, String> {
    check_path(&options.root)?;
    if let Some(path) = &options.path {
        check_path(path)?;
    }
    let read = |t: &Target, native: bool| -> Result<Probe, String> {
        let prefix = programs::scope(&t.launcher);
        let registered = registry
            .map(|a| a.registered(&prefix, false))
            .unwrap_or_default();
        let hidden: Vec<_> = registry
            .into_iter()
            .flat_map(|a| a.registered(&prefix, true))
            .map(|(_, p)| p)
            .collect();
        let body = json!({"kind":options.kind,"path":options.path,"registered":registered,"hidden":hidden,"inventory":inventory,
            "root":if native!=options.native {"auto"}else{&options.root}});
        let command = t.inside(&format!(
            "python3 -I -c {}",
            quote(agent_script!(
                "publications.py",
                "quota_cache.py",
                "probe.py"
            ))
        ));
        let output = t.run(&command, body.to_string().into_bytes())?;
        let mut result: Probe = serde_json::from_str(output.lines().last().unwrap_or_default())
            .map_err(|_| "无法识别远程启动环境")?;
        for published in &mut result.public_agents {
            published.native = native
        }
        for agent in &mut result.agents {
            agent.native = native;
        }
        Ok(result)
    };
    // A startup failure must leave the program picker usable, including
    // during the first association. Never substitute a different executable
    // when the user picked one, or change a chat's registered environment.
    let listing = !options.native && options.path.is_none() && !t.launcher.is_empty();
    let mut probe = match read(t, options.native) {
        Ok(result) => result,
        Err(error) if listing => Probe {
            quota_snapshot: Default::default(),
            public_agents: vec![],
            runtime_error: Some(error),
            runtime_home: "~".into(),
            root: options.root.clone(),
            agents: vec![],
            runtime: t.runtime,
        },
        Err(e) => return Err(e),
    };
    if listing {
        if let Ok(host) = read(&t.host_runtime()?, true) {
            probe.agents.extend(host.agents);
            probe.public_agents.extend(host.public_agents);
        }
    }
    probe.runtime = t.runtime;
    Ok(probe)
}
pub(crate) fn available(c: &Connection) -> Result<Value, String> {
    let t = c.environment(false)?;
    let result = probe_programs(
        &t,
        Some(&c.profile),
        &Options {
            launcher: t.launcher.clone(),
            root: "auto".into(),
            kind: c.agent,
            path: None,
            native: false,
        },
        false,
    )?;
    serde_json::to_value(result).map_err(|_| "无法读取 Agent 列表".into())
}

pub fn device_id(dir: &Path) -> Result<Uuid, String> {
    let path = dir.join("device-id");
    if path.exists() {
        return fs::read_to_string(path)
            .map_err(|e| e.to_string())?
            .trim()
            .parse()
            .map_err(|_| "无法读取本机设备标识".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let id = Uuid::new_v4();
    fs::write(&path, id.to_string()).map_err(|e| e.to_string())?;
    Ok(id)
}
pub fn local_name() -> String {
    #[cfg(target_os = "macos")]
    {
        static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        NAME.get_or_init(|| {
            extern "C" {
                fn panetide_computer_name(dst: *mut u8, len: usize) -> bool;
            }
            let mut name = [0u8; 512];
            // The function copies a UTF-8 string into this live, bounded buffer.
            if unsafe { panetide_computer_name(name.as_mut_ptr(), name.len()) } {
                String::from_utf8_lossy(&name)
                    .trim_end_matches('\0')
                    .trim()
                    .chars()
                    .take(60)
                    .collect()
            } else {
                "macOS".into()
            }
        })
        .clone()
    }
    #[cfg(not(target_os = "macos"))]
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| std::env::consts::OS.to_string())
}
pub fn new_server_form() -> Value {
    json!({"deviceId":"","deviceName":local_name(),"localUser":std::env::var("USER").unwrap_or_default(),"hosts":crate::ssh::hosts(),"last":null})
}
pub fn boot(dir: &Path) -> Result<Value, String> {
    let last = fs::read(dir.join("last.json"))
        .ok()
        .and_then(|s| serde_json::from_slice::<Value>(&s).ok());
    Ok(
        json!({"deviceId":device_id(dir)?,"deviceName":local_name(),"localUser":std::env::var("USER").unwrap_or_default(),"hosts":crate::ssh::hosts(),"last":last}),
    )
}
pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 48
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
}
pub(crate) fn validate_label(s: &str) -> Result<(), String> {
    if s.trim().is_empty() || s.chars().any(char::is_control) || s.chars().count() > 128 {
        return Err("请输入有效的名称（最多 128 字）".into());
    }
    Ok(())
}
fn validate(a: &Account) -> Result<(), String> {
    if !valid_name(&a.account)
        || a.instructions.len() > 8192
        || !a.default_workspace.starts_with('/')
    {
        return Err("入口配置无效".into());
    }
    check_path(&a.default_workspace)?;
    for project in &a.projects {
        validate_label(&project.name)?;
        check_path(&project.path)?
    }
    for chat in &a.chats {
        validate_label(&chat.name)?;
        check_path(&chat.cwd)?;
        if !chat.cwd.starts_with('/') {
            return Err("对话路径无效".into());
        }
        if chat
            .project_id
            .is_some_and(|id| !a.projects.iter().any(|p| p.id == id))
        {
            return Err("会话缺少关联项目".into());
        }
    }
    Ok(())
}
pub(crate) fn data_cmd(target: &Target, mut request: Value) -> Result<String, String> {
    use std::io::Read;
    const LIMIT: u64 = 32 * 1024 * 1024;
    request["index"] = true.into();
    request["compressed"] = true.into();
    let io = if request["discover"] == true {
        agent_script!("publications.py", "quota_cache.py", "profile_io.py")
    } else {
        include_str!("profile_io.py")
    };
    let body = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    if body.len() as u64 > LIMIT {
        return Err("工作区索引已达到大小限制".into());
    }
    let mut payload = Vec::new();
    if body.len() > 65536 {
        flate2::read::ZlibEncoder::new(body.as_slice(), flate2::Compression::fast())
            .read_to_end(&mut payload)
            .map_err(|e| e.to_string())?;
    } else {
        payload = body
    }
    let text = target.run(&format!("python3 -c {}", quote(io)), payload)?;
    decode_index(text)
}
pub(crate) fn decode_index(text: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Read;
    const LIMIT: u64 = 32 * 1024 * 1024;
    if let Some(data) = text.lines().last().and_then(|s| s.strip_prefix("z:")) {
        let bytes = STANDARD.decode(data).map_err(|_| "索引传输不完整")?;
        let mut out = String::new();
        flate2::read::ZlibDecoder::new(bytes.as_slice())
            .take(LIMIT + 1)
            .read_to_string(&mut out)
            .map_err(|_| "索引解压失败")?;
        if out.len() as u64 > LIMIT {
            return Err("索引过大".into());
        }
        return Ok(out);
    }
    Ok(text)
}
fn read_remote(t: &Target, name: &str) -> Result<Remote, String> {
    let text = data_cmd(
        t,
        json!({"account":name,"launcher":t.launcher,"discover":true}),
    )?;
    serde_json::from_str(text.lines().last().unwrap_or_default())
        .map_err(|_| "无法解析服务器配置，请确认远端 Python 3 和 profile.json".into())
}
fn write_remote(
    t: &Target,
    mut a: Account,
    key: &[u8; 32],
    base: Option<&Account>,
    purged: Option<Uuid>,
) -> Result<Option<Account>, String> {
    validate(&a)?;
    let version = a.version;
    a.version = version.checked_add(1).ok_or("版本号无效")?;
    let mut record = Stored {
        profile: a.clone(),
        link_key: Some(*key),
    };
    let mut removed = vec![];
    let prior = base.filter(|p| p.version == version);
    if let Some(p) = prior {
        let mut old: std::collections::HashMap<_, _> = p.chats.iter().map(|h| (h.id, h)).collect();
        record
            .profile
            .chats
            .retain(|h| old.remove(&h.id) != Some(h));
        removed.extend(old.into_keys());
    }
    let out = data_cmd(
        t,
        json!({"account":a.account,"launcher":t.launcher,"expected":version,"write":record,"removed":removed,"purged":purged,"patch":prior.is_some()}),
    )?;
    let reply: Value =
        serde_json::from_str(out.lines().last().unwrap_or_default()).map_err(|_| "远程保存失败")?;
    if reply["conflict"] == true {
        return Ok(None);
    }
    if reply["ok"] != true {
        return Err("远程保存未确认".into());
    }
    Ok(Some(a))
}
fn account_key(remote: &Remote, account: &str) -> Result<zeroize::Zeroizing<[u8; 32]>, String> {
    let mut key = zeroize::Zeroizing::new([0u8; 32]);
    if let Some(stored) = remote.profile.as_ref() {
        if stored.profile.account != account {
            return Err("账号与配置目录不符".into());
        }
        if let Some(secret) = stored.link_key {
            return Ok(zeroize::Zeroizing::new(secret));
        }
    }
    OsRng.fill_bytes(key.as_mut());
    Ok(key)
}
pub fn authenticate(request: Login) -> Result<Pending, String> {
    if !valid_name(&request.account) {
        return Err("入口名限 1–48 个汉字、字母、数字、横线或下划线".into());
    }
    let mut target = request.target.clone();
    check_path(&target.codex)?;
    check_path(&target.root)?;
    if !target.launcher.is_empty() {
        check_path(&target.launcher)?
    }
    target.start_login()?;
    let remote = read_remote(&target, &request.account)?;
    target.launcher = remote.launcher.clone();
    let peer_key = account_key(&remote, &request.account)?;
    Ok(Pending {
        peer_key,
        target,
        account: request.account.clone(),
        remote,
    })
}
#[cfg(test)]
pub fn connect(dir: &Path, request: Login) -> Result<Auth, String> {
    let mut auth = test_login(dir, request)?;
    if auth.conn.profile.chats.is_empty() {
        auth.seed_terminal()?;
    }
    Ok(auth)
}
#[cfg(test)]
fn test_login(dir: &Path, request: Login) -> Result<Auth, String> {
    let pending = authenticate(request)?;
    let options = Options {
        launcher: "auto".into(),
        root: pending.target.root.clone(),
        kind: Agent::Codex,
        path: std::env::var("PANETIDE_QA_PROGRAM").ok(),
        native: false,
    };
    let (_, probe) = pending.detect(&options)?;
    let path = probe
        .agents
        .into_iter()
        .find(|a| a.kind == Agent::Codex)
        .ok_or("未检测到 Codex")?
        .path;
    activate(
        dir,
        pending,
        Options {
            path: Some(path),
            ..options
        },
    )
}
pub fn activate(dir: &Path, pending: Pending, options: Options) -> Result<Auth, String> {
    activate_inner(dir, pending, options, false)
}

// A remembered program is only a starting point. Never reuse its identity
// for a different executable, even when both happen to be called Codex.
fn restore_host(
    pending: &Pending,
    options: &mut Options,
) -> Result<(Target, Probe, Vec<Uuid>), String> {
    let base = pending.runtime_for(&options.launcher)?;
    options.native = !base.launcher.is_empty();
    options.root = "auto".into();
    options.path = None;
    let launcher = base.launcher.clone();
    let host = if options.native {
        base.host_runtime()?
    } else {
        base
    };
    let account = &pending
        .remote
        .profile
        .as_ref()
        .ok_or("服务器账号不可用")?
        .profile;
    let mut probe = probe_programs(&host, Some(account), options, true)?;
    let unavailable = choose_host(account, options, &mut probe, &launcher);
    Ok((host, probe, unavailable))
}

fn choose_host(
    account: &Account,
    options: &mut Options,
    probe: &mut Probe,
    launcher: &str,
) -> Vec<Uuid> {
    let usable = |a: &Candidate| {
        a.problem.is_empty()
            && a.native == options.native
            && !account
                .instances
                .get(&registration(
                    a.kind,
                    &a.path,
                    if a.native { "" } else { launcher },
                ))
                .is_some_and(|id| account.disabled.contains(id))
    };
    let unavailable = account
        .programs()
        .filter_map(|(id, kind, path)| {
            let native = !launcher.is_empty() && account.on_host(id);
            let found = account.instances.get(&registration(
                kind,
                path,
                if native { "" } else { launcher },
            )) == Some(&id)
                && probe.agents.iter().any(|a| {
                    a.native == native
                        && a.kind == kind
                        && a.path == path
                        && (a.problem.is_empty() || a.signed_out)
                });
            (!found).then_some(id)
        })
        .collect();
    let selected = probe
        .agents
        .iter()
        .enumerate()
        .filter(|(_, a)| usable(a))
        .min_by_key(|(_, a)| a.kind != options.kind)
        .map(|(i, _)| i);
    let agent = selected.map(|i| probe.agents.swap_remove(i));
    probe.agents.clear();
    if let Some(a) = agent {
        options.kind = a.kind;
        options.path = Some(a.path.clone());
        probe.agents.push(a);
    }
    unavailable
}

fn activate_inner(
    dir: &Path,
    mut pending: Pending,
    mut options: Options,
    restoring: bool,
) -> Result<Auth, String> {
    let inventory = options.path.is_none();
    let runtime_launcher = pending.runtime_for(&options.launcher)?.launcher;
    if let Some(stored) = &mut pending.remote.profile {
        stored.profile.migrate_programs(&runtime_launcher);
    }
    let missing = pending.remote.launcher_missing && runtime_launcher == pending.remote.launcher;
    let detected = if missing && pending.remote.profile.is_some() {
        None
    } else {
        Some(pending.detect(&options))
    };
    let (mut target, mut env, unavailable, recovered) = match detected {
        Some(Ok((mut target, mut env))) if inventory => {
            // A server owns the connection. A compatible program is only an
            // optional native index anchor, never a prerequisite for login.
            if env.runtime_error.is_some() {
                target = target.host_runtime()?;
                options.native = true;
                env.runtime_home.clone_from(&pending.remote.host_home);
                env.root.clone_from(&pending.remote.host_home);
            }
            let unavailable = if let Some(stored) = &pending.remote.profile {
                choose_host(&stored.profile, &mut options, &mut env, &runtime_launcher)
            } else {
                let chosen = env.agents.iter().position(|a| a.native == options.native);
                let anchor = chosen.map(|i| env.agents.swap_remove(i));
                env.agents = anchor.into_iter().collect();
                vec![]
            };
            (target, env, unavailable, false)
        }
        Some(Ok((target, env)))
            if !restoring
                || env
                    .agents
                    .last()
                    .is_some_and(|a| a.problem.is_empty() || a.signed_out) =>
        {
            (target, env, vec![], false)
        }
        Some(Err(e)) if !restoring => return Err(e),
        _ => {
            let (target, env, ids) = restore_host(&pending, &mut options)?;
            (target, env, ids, true)
        }
    };
    let agent = env.agents.pop();
    if let Some(agent) = &agent {
        let returning = agent.signed_out
            && pending.remote.profile.as_ref().is_some_and(|s| {
                let a = &s.profile;
                a.instances
                    .get(&registration(agent.kind, &agent.path, &target.launcher))
                    .is_some_and(|id| !a.disabled.contains(id))
            });
        let needs_login = agent.kind == Agent::Qoder
            && agent.signed_out
            && !env
                .public_agents
                .iter()
                .any(|p| p.native == options.native && p.path == agent.path && p.managed);
        if !agent.problem.is_empty() && !returning && !needs_login {
            return Err(agent.problem.clone());
        }
    } else if !recovered && !inventory {
        return Err("未找到 Agent".into());
    }
    let kind = agent.as_ref().map_or(options.kind, |a| a.kind);
    let signed_out = agent.as_ref().is_some_and(|a| a.signed_out);
    let Pending {
        mut peer_key,
        remote,
        account: name,
        target: storage,
        ..
    } = pending;
    let mut saved = target.clone();
    saved.root = options.root;
    saved.launcher = options.launcher;
    saved.codex = agent.as_ref().map(|a| a.path.clone()).unwrap_or_default();
    target.root = env.root.clone();
    target.codex.clone_from(&saved.codex);
    let mut device = Device {
        plugins: vec![],
        route: Uuid::new_v4(),
        id: device_id(dir)?,
        workspace: remote.workspace.clone(),
        name: {
            let base = dir
                .parent()
                .filter(|p| p.ends_with("connections"))
                .and_then(Path::parent)
                .unwrap_or(dir);
            let settings: crate::station::Settings =
                crate::station::read(&base.join("personal.json"))?;
            if settings.name.is_empty() {
                local_name()
            } else {
                settings.name
            }
        },
        last_seen: now(),
        platform: std::env::consts::OS.to_string(),
    };
    device.plugins = crate::bridge::installed(dir);
    let startup = crate::runtime::ensure(
        &target,
        &name,
        agent.is_some() && kind == Agent::Codex && !signed_out,
    )?;
    let personal_workspace = crate::runtime::personal(&target, &name, startup.personal)?;
    let initial = if saved.root == "auto" {
        personal_workspace.clone()
    } else {
        crate::runtime::verify(&target, &env.root)?
    };
    let mut account = remote
        .profile
        .map(|s| s.profile)
        .unwrap_or_else(|| Account {
            instances: Default::default(),
            disabled: vec![],
            version: 0,
            account: name.clone(),
            devices: vec![],
            projects: vec![],
            chats: vec![],
            choices: Default::default(),
            prompt_at: 0,
            instructions: String::new(),
            default_workspace: initial.clone(),
        });
    let mut conflicts = 0;
    let mut previous_route;
    let mut instance;
    let profile = loop {
        for published in &env.public_agents {
            if check_path(&published.path).is_ok() && published.path.starts_with('/') {
                account
                    .instances
                    .entry(registration(
                        published.kind,
                        &published.path,
                        if published.native {
                            ""
                        } else {
                            &runtime_launcher
                        },
                    ))
                    .or_insert_with(Uuid::new_v4);
            }
        }
        instance = Uuid::nil();
        if agent.is_some() {
            instance = *account
                .instances
                .entry(registration(kind, &target.codex, &target.launcher))
                .or_insert_with(Uuid::new_v4);
            if restoring && account.disabled.contains(&instance) {
                return Err("该 Agent 已移除，请重新连接".into());
            }
            account.disabled.retain(|id| *id != instance);
            if !recovered {
                for chat in &mut account.chats {
                    if chat.agent == kind && chat.instance.is_nil() {
                        chat.instance = instance;
                    }
                }
            }
        }
        if account.default_workspace.is_empty() {
            account.default_workspace = initial.clone();
        }
        for chat in &mut account.chats {
            if chat.cwd.is_empty() {
                chat.cwd = account
                    .projects
                    .iter()
                    .find(|p| Some(p.id) == chat.project_id)
                    .map(|p| p.path.clone())
                    .unwrap_or_else(|| account.default_workspace.clone());
            }
        }
        // Connecting a program only updates its registration and device.
        // The first explicit NewChat carries the local draft's UUID.
        // Capture only the route this login actually replaced, including CAS retries.
        previous_route = account
            .devices
            .iter()
            .find(|d| d.id == device.id)
            .map(|d| d.route)
            .filter(|r| !r.is_nil());
        account.devices.retain(|d| d.id != device.id);
        account.devices.push(device.clone());
        if let Some(updated) = write_remote(&storage, account, &peer_key, None, None)? {
            break updated;
        }
        conflicts += 1;
        if conflicts > 3 {
            return Err("其他设备正在更新配置，请稍后重试".into());
        }
        // A second computer can log in during the runtime probe. Merge only this device
        // into the new revision and use the winning device-link key.
        let stored = read_remote(&storage, &name)?
            .profile
            .filter(|s| s.profile.account == name)
            .ok_or("PaneTide 账户已改变，请重新登录")?;
        if let Some(key) = stored.link_key {
            *peer_key = key;
        }
        account = stored.profile;
        account.migrate_programs(&runtime_launcher);
    };
    let last = json!({"account":name,"target":saved,"agent":kind,"native":options.native});
    if !recovered {
        fs::write(dir.join("last.json"), last.to_string()).map_err(|e| e.to_string())?;
    }
    // Match full registrations in the correct runtime only after the profile
    // write succeeds. The UI receives UUIDs, never cache paths or raw records.
    let mut host_quotas = remote.host_quotas;
    let mut initial_quotas = std::collections::HashMap::new();
    for (id, agent_kind, path) in profile.programs() {
        if unavailable.contains(&id) || (signed_out && id == instance) {
            continue;
        }
        let native = !runtime_launcher.is_empty() && profile.on_host(id);
        let cached = if native == options.native {
            &mut env.quota_snapshot
        } else if native {
            &mut host_quotas
        } else {
            continue;
        };
        let key = format!("{}:{path}", format!("{agent_kind:?}").to_ascii_lowercase());
        if let Some(data) = cached.remove(&key) {
            let value = crate::quota::display(data);
            if value["meters"].is_array() {
                initial_quotas.insert(id, value);
            }
        }
    }
    let versions = profile
        .programs()
        .filter_map(|(id, kind, path)| {
            let native = !runtime_launcher.is_empty() && profile.on_host(id);
            let found = env.agents.iter().find(|row| {
                row.kind == kind
                    && row.path == path
                    && row.native == native
                    && !row.version.is_empty()
            })?;
            Some((id, found.version.clone()))
        })
        .collect();
    Ok(Auth {
        initial_quotas,
        sync_stamp: None,
        peer_key,
        storage,
        conn: Connection {
            public_agents: env.public_agents,
            secondary: (!runtime_launcher.is_empty())
                .then(|| (!options.native, Default::default())),
            runtime_launcher,
            signed_out,
            unavailable,
            instance,
            previous_route,
            agent: kind,
            target,
            profile,
            device,
            catalog: startup.catalog,
            codex_version: agent
                .filter(|a| !a.version.is_empty())
                .map(|a| format!("{} {}", a.name, a.version))
                .unwrap_or_default(),
            workspace: remote.workspace,
            runtime_home: env.runtime_home,
            personal_workspace,
            host_home: remote.host_home,
            host_system: remote.host_system.filter(|s| {
                !s.name.is_empty()
                    && s.name.len() <= 384
                    && s.arch.len() <= 64
                    && !s.name.chars().chain(s.arch.chars()).any(char::is_control)
            }),
            versions,
        },
    })
}

#[derive(Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Change {
    #[serde(skip_deserializing)]
    RegisterProgram {
        kind: Agent,
        native: bool,
        path: String,
    },
    #[serde(skip_deserializing)]
    RemoveProgram {
        instance: Uuid,
    },
    Project {
        project: Project,
    },
    Chat {
        chat: Chat,
    },
    RemoveProject {
        id: Uuid,
        #[serde(default)]
        native: bool,
    },
    Workspace {
        path: String,
    },
    Move {
        id: Uuid,
        project: Option<Uuid>,
    },
    NewChat {
        chat: Chat,
    },
    #[serde(skip_deserializing)]
    Delete {
        id: Uuid,
        native: bool,
    },
    Split {
        chat: Chat,
        source: Uuid,
    },
    Preferences {
        choices: crate::choices::Choices,
        prompt: Option<(u64, String)>,
    },
    Instructions {
        text: String,
    },
    RenameDevice {
        id: Uuid,
        name: String,
    },
    Forget {
        id: Uuid,
    },
    #[serde(skip_deserializing)]
    Titles {
        names: std::collections::HashMap<Uuid, String>,
    },
    #[serde(skip_deserializing)]
    Link {
        indices: Vec<crate::server_sync::Index>,
    },
    #[serde(skip_deserializing)]
    Plugins {
        names: Vec<String>,
    },
    Refresh,
}
// Explicit pre-existing TUI fixture for the isolated PTY and window tests.
// Do not turn a login into an implicit chat creation, even on an empty account.
#[cfg(any(test, all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
impl Auth {
    pub fn seed_terminal(&mut self) -> Result<(), String> {
        if !self.conn.profile.account.starts_with("panetideqa-") {
            return Err("仅限独立测试账户".into());
        }
        let chat = Chat {
            instance: self.conn.instance,
            agent: self.conn.agent,
            id: Uuid::new_v4(),
            project_id: None,
            cwd: self.conn.profile.default_workspace.clone(),
            linked_workspace: false,
            name: format!("测试终端 {}", self.conn.profile.chats.len() + 1),
            created: now(),
            updated: now(),
            thread: None,
            structured: false,
            branch: None,
            native_source: None,
            transfer: None,
            pinned: false,
            custom_name: false,
            archived: false,
        };
        self.update(&Change::NewChat { chat }).map(|_| ())
    }
}
#[cfg(test)]
impl Auth {
    pub(crate) fn shared_fixture(target: Target, instance: Uuid, id: Uuid, route: Uuid) -> Self {
        let device = Device {
            id: Uuid::new_v4(),
            route,
            plugins: vec![],
            name: "fixture".into(),
            platform: "macos".into(),
            workspace: "fixture".into(),
            last_seen: now(),
        };
        let profile = Account {
            account: "fixture".into(),
            version: 1,
            devices: vec![device.clone()],
            projects: vec![],
            instances: Default::default(),
            disabled: vec![],
            choices: Default::default(),
            prompt_at: 0,
            instructions: String::new(),
            default_workspace: "/tmp".into(),
            chats: vec![Chat {
                instance,
                agent: Agent::Codex,
                id,
                project_id: None,
                cwd: "/tmp".into(),
                linked_workspace: false,
                name: "fixture".into(),
                created: now(),
                updated: now(),
                pinned: false,
                archived: false,
                thread: None,
                structured: false,
                branch: None,
                native_source: None,
                transfer: None,
                custom_name: false,
            }],
        };
        Self {
            initial_quotas: Default::default(),
            sync_stamp: None,
            peer_key: Default::default(),
            storage: target.clone(),
            conn: Connection {
                public_agents: vec![],
                unavailable: vec![],
                secondary: None,
                runtime_launcher: target.launcher.clone(),
                signed_out: false,
                device,
                profile,
                target,
                instance,
                agent: Agent::Codex,
                previous_route: None,
                codex_version: String::new(),
                catalog: None,
                workspace: "fixture".into(),
                runtime_home: "/tmp".into(),
                personal_workspace: "/tmp".into(),
                host_home: "/tmp".into(),
                host_system: None,
                versions: Default::default(),
            },
        }
    }
}
impl Auth {
    pub fn connection_reply(&mut self) -> Value {
        let mut reply = json!(self.visible());
        if !self.initial_quotas.is_empty() {
            reply["quotaSnapshot"] = json!(std::mem::take(&mut self.initial_quotas));
        }
        reply
    }

    pub fn visible(&self) -> Connection {
        let mut c = self.conn.clone();
        self.conn.limit_chats(&mut c.profile);
        c
    }

    fn route_change(&self, change: &Change) -> Result<Uuid, String> {
        Ok(match change {
            Change::NewChat { chat } => {
                let id = if chat.instance.is_nil() {
                    self.conn.instance
                } else {
                    chat.instance
                };
                if self.conn.program(id)?.0 != chat.agent {
                    return Err("Agent 与已登记的实例不匹配".into());
                }
                id
            }
            Change::Split { source, .. } => self.conn.chat(*source)?.instance,
            Change::Project {
                project: Project { id, .. },
            }
            | Change::RemoveProject { id, .. } => {
                let record = self.conn.profile.projects.iter().find(|p| p.id == *id);
                self.conn
                    .programs()
                    .find(|(key, kind, _)| {
                        *kind == Agent::Codex && record.is_some_and(|p| p.native.contains_key(key))
                    })
                    .map_or(self.conn.instance, |(key, _, _)| key)
            }
            Change::Chat { chat } => self.conn.chat(chat.id)?.instance,
            Change::Move { id, .. } | Change::Delete { id, .. } => self.conn.chat(*id)?.instance,
            _ => self.conn.instance,
        })
    }
    pub fn update(&mut self, c: &Change) -> Result<Account, String> {
        let id = self.route_change(c)?;
        self.update_for(id, c)
    }
    pub fn update_for(&mut self, id: Uuid, c: &Change) -> Result<Account, String> {
        // Reuse the account revision and the SSH master. Only the projection
        // used for the single native operation changes, even on failure.
        let mut result = if id == self.conn.instance {
            self.merge(c)?
        } else {
            let kind = self.conn.program(id)?.0;
            let target = self.conn.prepared_target(id)?;
            let previous = (
                std::mem::replace(&mut self.conn.instance, id),
                std::mem::replace(&mut self.conn.agent, kind),
                std::mem::replace(&mut self.conn.target, target),
            );
            let merged = self.merge(c);
            (self.conn.instance, self.conn.agent, self.conn.target) = previous;
            merged?
        };
        if let Some(local) = result.devices.iter().find(|d| d.id == self.conn.device.id) {
            self.conn.device = local.clone();
        }
        self.conn.limit_chats(&mut result);
        Ok(result)
    }
    fn merge(&mut self, c: &Change) -> Result<Account, String> {
        for attempt in 0..4 {
            let mut a = if attempt == 0 && !matches!(c, Change::Refresh) {
                self.conn.profile.clone()
            } else {
                let current = &self.conn.profile;
                let text = data_cmd(
                    &self.storage,
                    json!({
                        "account":current.account, "launcher":self.storage.launcher,
                        "known": (attempt == 0).then_some(current.version), "linkKey":*self.peer_key,
                        "device":self.conn.device.id, "route":self.conn.device.route,
                    }),
                )?;
                let line = text.lines().last().unwrap_or_default();
                if attempt == 0 && line == r#"{"unchanged":true}"# {
                    return Ok(current.clone());
                }
                let response =
                    serde_json::from_str::<Remote>(line).map_err(|_| "无法解析服务器工作区索引")?;
                let mut stored = response.profile.ok_or("PaneTide 账户不存在")?;
                if response.delta {
                    let mut changed: std::collections::HashSet<_> =
                        stored.profile.chats.iter().map(|h| h.id).collect();
                    changed.extend(response.removed);
                    stored.profile.chats.extend(
                        current
                            .chats
                            .iter()
                            .filter(|h| !changed.contains(&h.id))
                            .cloned(),
                    );
                }
                if stored.link_key != Some(*self.peer_key)
                    || stored.profile.account != self.conn.profile.account
                {
                    return Err("账号已改变，请重新登录".into());
                }
                stored.profile.migrate_programs(&self.conn.runtime_launcher);
                stored.profile
            };
            if !a
                .devices
                .iter()
                .any(|d| d.id == self.conn.device.id && d.route == self.conn.device.route)
            {
                return Err("本机已解除关联，请重新登录".into());
            }
            if a.disabled.contains(&self.conn.instance)
                && matches!(
                    c,
                    Change::NewChat { .. }
                        | Change::Split { .. }
                        | Change::Chat { .. }
                        | Change::Move { .. }
                )
            {
                return Err("此 Agent 已移除".into());
            }
            match c {
                Change::RegisterProgram { kind, path, native } => {
                    let id = *a
                        .instances
                        .entry(registration(
                            *kind,
                            path,
                            if *native {
                                ""
                            } else {
                                &self.conn.runtime_launcher
                            },
                        ))
                        .or_insert_with(Uuid::new_v4);
                    if self.conn.profile.instances.values().any(|k| *k == id)
                        && !a.disabled.contains(&id)
                    {
                        return Err("此程序已添加".into());
                    }
                    a.disabled.retain(|old| *old != id);
                }
                Change::RemoveProgram { instance } => {
                    if !a.instances.values().any(|id| id == instance) {
                        return Err("程序已移除".into());
                    }
                    if !a.disabled.contains(instance) {
                        a.disabled.push(*instance);
                    }
                }
                Change::Project { project } => {
                    let mut project = project.clone();
                    if let Some(old) = a.projects.iter_mut().find(|p| p.id == project.id) {
                        if old.path != project.path {
                            return Err("项目工作区已固定，请新建项目".into());
                        }
                        old.name = project.name;
                        old.pinned = project.pinned;
                    } else {
                        project.native.clear();
                        project.path = crate::runtime::verify(&self.conn.target, &project.path)?;
                        a.projects.push(project)
                    }
                }
                Change::RemoveProject { id, .. } => {
                    a.projects.retain(|p| p.id != *id);
                    for h in &mut a.chats {
                        if h.project_id == Some(*id) {
                            h.project_id = None
                        }
                    }
                }
                Change::Workspace { path } => {
                    a.default_workspace = crate::runtime::verify(&self.conn.target, path)?
                }
                Change::Move { id, project } => {
                    let next = project
                        .map(|pid| {
                            a.projects
                                .iter()
                                .find(|p| p.id == pid)
                                .map(|p| p.path.as_str())
                                .ok_or("项目不存在")
                        })
                        .transpose()?;
                    let chat = a
                        .chats
                        .iter_mut()
                        .find(|h| {
                            h.id == *id
                                && h.instance == self.conn.instance
                                && h.agent == self.conn.agent
                        })
                        .ok_or("对话不存在")?;
                    if chat.linked_workspace || next.is_some_and(|path| path != chat.cwd) {
                        return Err("只能移到同一工作区的项目".into());
                    }
                    if chat.project_id != *project {
                        chat.project_id = *project;
                        chat.updated = now();
                    }
                }
                Change::Delete { id, .. } => {
                    a.chats.retain(|h| {
                        h.id != *id
                            || h.instance != self.conn.instance
                            || h.agent != self.conn.agent
                    });
                }
                Change::NewChat { chat } | Change::Split { chat, .. } | Change::Chat { chat } => {
                    let mut chat = chat.clone();
                    chat.agent = self.conn.agent;
                    if chat.structured && !chat.agent.structured() {
                        return Err("当前 Agent 不支持结构化聊天".into());
                    }
                    chat.instance = self.conn.instance;
                    if let Some(transfer) = &chat.transfer {
                        if !chat.structured {
                            return Err("此 Agent 不支持切换对话".into());
                        }
                        validate_transfer(chat.id, transfer)?;
                    }
                    chat.updated = now();
                    if let Some(old) = a.chats.iter_mut().find(|item| item.id == chat.id) {
                        if !matches!(c, Change::Chat { .. }) {
                            return Err("对话编号重复".into());
                        }
                        if old.instance != chat.instance || old.agent != chat.agent {
                            return Err("会话属于其他 Agent".into());
                        }
                        if old.custom_name && !chat.custom_name {
                            chat.name.clone_from(&old.name);
                            chat.custom_name = true;
                        }
                        chat.structured = old.structured;
                        chat.thread = old.thread;
                        if chat.transfer.is_none() {
                            chat.transfer.clone_from(&old.transfer)
                        }
                        if let (Some(old), Some(new)) = (&old.transfer, &chat.transfer) {
                            if old["root"] != new["root"]
                                || old != new
                                    && new["revision"].as_u64()
                                        != Some(old["revision"].as_u64().unwrap_or_default() + 1)
                            {
                                return Err("对话已在另一台设备切换，请刷新".into());
                            }
                        }
                        chat.branch.clone_from(&old.branch);
                        chat.native_source.clone_from(&old.native_source);
                        chat.cwd = old.cwd.clone();
                        chat.project_id = old.project_id;
                        chat.linked_workspace = old.linked_workspace;
                        chat.created = old.created;
                        *old = chat;
                    } else {
                        if matches!(c, Change::Chat { .. }) {
                            return Err("对话已删除，请刷新列表".into());
                        }
                        chat.thread = None;
                        if let Some(branch) = chat.branch.as_ref() {
                            branch.validate()?;
                            if !chat.structured
                                || (chat.agent != Agent::Codex
                                    && (!matches!(chat.agent, Agent::Claude | Agent::Antigravity)
                                        || !branch
                                            .turn
                                            .as_deref()
                                            .is_some_and(|v| v.starts_with("acp:"))))
                                || !matches!(c,Change::Split{source,..} if *source==branch.source)
                            {
                                return Err("不能从此对话创建分支".into());
                            }
                        }
                        chat.native_source = None;
                        chat.cwd = if let Change::Split { source, .. } = c {
                            let src = a
                                .chats
                                .iter()
                                .find(|h| {
                                    h.id == *source
                                        && h.instance == chat.instance
                                        && h.agent == chat.agent
                                        && (chat.branch.is_none() || h.structured)
                                        && !h.archived
                                })
                                .ok_or("来源对话不可用")?;
                            chat.project_id = src.project_id;
                            chat.linked_workspace = src.linked_workspace;
                            src.cwd.clone()
                        } else if let Some(id) = chat.project_id {
                            a.projects
                                .iter()
                                .find(|p| p.id == id)
                                .ok_or("项目不存在")?
                                .path
                                .clone()
                        } else {
                            a.default_workspace.clone()
                        };
                        chat.created = now();
                        a.chats.push(chat)
                    }
                }
                Change::Preferences { choices, prompt } => {
                    crate::choices::merge(&mut a.choices, choices)?;
                    if let Some((at, text)) = prompt {
                        if *at > now() + 300000
                            || text.chars().count() > 1900
                            || text.contains('\0')
                        {
                            return Err("个人提示词无效".into());
                        }
                        if (*at, text) > (a.prompt_at, &a.instructions) {
                            a.prompt_at = *at;
                            a.instructions = text.clone();
                        }
                    }
                }
                Change::Instructions { text } => a.instructions = text.to_owned(),
                Change::RenameDevice { id, name } => {
                    let name = name.trim();
                    validate_label(name)?;
                    if *id != self.conn.device.id || name.chars().count() > 40 {
                        return Err("只能修改本机的设备名称，最多 40 字".into());
                    }
                    a.devices
                        .iter_mut()
                        .find(|d| d.id == *id)
                        .ok_or("设备不存在")?
                        .name = name.to_owned();
                }
                Change::Forget { id } => {
                    if *id == self.conn.device.id {
                        return Err("不能移除当前设备".into());
                    }
                    a.devices.retain(|d| d.id != *id)
                }
                Change::Titles { names } => {
                    for chat in &mut a.chats {
                        if chat.instance == self.conn.instance
                            && chat.agent == self.conn.agent
                            && !chat.archived
                            && !chat.custom_name
                        {
                            if let Some(title) =
                                names.get(&chat.id).filter(|s| validate_label(s).is_ok())
                            {
                                chat.name.clone_from(title);
                            }
                        }
                    }
                }
                Change::Link { indices } => {
                    if attempt > 0 {
                        self.conn.profile = a.clone();
                        return Ok(a);
                    }
                    for index in indices {
                        crate::server_sync::pull(
                            &self.conn,
                            &mut a,
                            index.origin,
                            &index.projects,
                            &index.found,
                        )?;
                    }
                    if a.chats == self.conn.profile.chats
                        && a.projects == self.conn.profile.projects
                    {
                        return self.merge(&Change::Refresh);
                    }
                }
                Change::Plugins { names } => {
                    let local = a
                        .devices
                        .iter_mut()
                        .find(|d| d.id == self.conn.device.id)
                        .ok_or("本机已解除关联")?;
                    local.plugins.clone_from(names);
                }
                Change::Refresh => {
                    validate(&a)?;
                    self.conn.profile = a.clone();
                    return Ok(a);
                }
            }
            if attempt == 0 {
                validate(&a)?;
                crate::server_sync::push(&self.conn, c, &mut a)?;
            }
            if let Some(written) = write_remote(
                &self.storage,
                a,
                &self.peer_key,
                Some(&self.conn.profile),
                match c {
                    Change::Delete { id, native: true } => Some(*id),
                    _ => None,
                },
            )? {
                if let Some(me) = written.devices.iter().find(|d| d.id == self.conn.device.id) {
                    self.conn.device.name.clone_from(&me.name);
                }
                self.conn.profile = written.clone();
                return Ok(written);
            }
        }
        Err("多台设备正在同时修改配置，请稍后重试".into())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_identity_survives_direct_login_and_relay() {
        for agent in [Agent::Antigravity, Agent::Qoder, Agent::Codex] {
            let host = Uuid::new_v4();
            let duplicate = Uuid::new_v4();
            let chat = Uuid::new_v4();
            let path = "/opt/agents/cli";
            let mut c = Auth::shared_fixture(
                Target {
                    codex: path.into(),
                    ..Default::default()
                },
                host,
                chat,
                Uuid::new_v4(),
            )
            .conn;
            c.agent = agent;
            c.profile.chats[0].agent = agent;
            c.profile.chats[0].structured = true;
            let mut other = c.profile.chats[0].clone();
            other.id = Uuid::new_v4();
            other.instance = duplicate;
            let other_id = other.id;
            c.profile.chats.push(other);
            let key = registration(agent, path, "");
            c.profile.instances.insert(key.clone(), host);
            c.profile
                .instances
                .insert(format!("{agent:?}:{path}"), duplicate);
            c.profile.choices=serde_json::from_value(json!({
              "default":{"at":10,"author":host,"program":format!("ssh:{duplicate}")},
              format!("agent:ssh:{duplicate}"):{"at":9,"author":host,"program":format!("ssh:{duplicate}"),"settings":{"access":"full"}}
            })).unwrap();
            c.profile.migrate_programs("");
            c.profile.migrate_programs("");
            assert_eq!(c.profile.instances.len(), 1);
            assert_eq!(c.profile.instances[&key], host);
            assert_eq!(c.profile.choices["default"].program, format!("ssh:{host}"));
            assert!(c.profile.choices.contains_key(&format!("agent:ssh:{host}")));
            let mut probe: Probe =
                serde_json::from_value(json!({"runtimeHome":"/tmp","root":"/tmp","agents":[
                   {"kind":agent,"name":"Agent","version":"","path":path,"problem":""}
                ]}))
                .unwrap();
            let mut options = Options::server(&c.target);
            c.unavailable = choose_host(&c.profile, &mut options, &mut probe, "");
            assert!(c.unavailable.is_empty());
            assert_eq!(options.kind, agent);
            c.public_agents.push(Publication {
                kind: agent,
                path: path.into(),
                managed: true,
                native: false,
                environment: String::new(),
            });
            for id in [chat, other_id] {
                assert_eq!(c.chat(id).unwrap().instance, host);
                let req = crate::terminal::Open {
                    chat_id: id,
                    channel_id: Uuid::new_v4(),
                    rows: 24,
                    cols: 80,
                    takeover: false,
                    fresh: false,
                    restore_only: false,
                };
                assert!(
                    crate::terminal::launch_payload(&c, req, c.device.route, false, true).is_ok()
                );
            }
            assert_eq!(c.programs().count(), 1);
            assert!(c.is_published(host));
            assert!(c.target_for(host).unwrap().launcher.is_empty());
            c.runtime_launcher = "/opt/runtime/enter".into();
            c.public_agents[0].native = true;
            assert!(c.is_published(host));
            assert!(c.target_for(host).unwrap().launcher.is_empty());
        }
    }
    #[test]
    fn launcher_switch_does_not_retarget_old_chats() {
        let path = "/opt/bin/codex";
        let mut c = Auth::shared_fixture(
            Target::default(),
            Uuid::nil(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        )
        .conn;
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        c.profile.instances.insert(format!("Codex:{path}"), a);
        c.profile.migrate_programs("/launch/a");
        c.profile
            .instances
            .insert(registration(Agent::Codex, path, "/launch/b"), b);
        c.runtime_launcher = "/launch/b".into();
        assert!(c.target_for(a).is_err());
        assert_eq!(c.target_for(b).unwrap().launcher, "/launch/b");
        c.runtime_launcher = "/launch/a".into();
        assert!(c.target_for(b).is_err());
        assert_eq!(c.target_for(a).unwrap().launcher, "/launch/a");
        c.runtime_launcher.clear();
        assert_eq!(c.programs().count(), 0);
    }
    #[test]
    fn missing_launcher_keeps_history_separate_from_public_programs() {
        let old = Uuid::new_v4();
        let public = Uuid::new_v4();
        let mut c =
            Auth::shared_fixture(Target::default(), old, Uuid::new_v4(), Uuid::new_v4()).conn;
        let path = "/bin/codex";
        c.profile
            .instances
            .insert(registration(Agent::Codex, path, "/missing/bin/enter"), old);
        c.profile
            .instances
            .insert(registration(Agent::Codex, path, ""), public);
        let mut options = Options {
            launcher: "auto".into(),
            root: "auto".into(),
            path: None,
            native: true,
            kind: Agent::Codex,
        };
        let mut probe: Probe = serde_json::from_value(json!({
            "root":"/tmp", "runtimeHome":"/tmp", "agents":[
                {"kind":"codex","path":path,"native":true,"problem":"","version":"1","name":"Codex"}
            ]
        }))
        .unwrap();
        c.unavailable = choose_host(&c.profile, &mut options, &mut probe, "/missing/bin/enter");
        c.instance = public;
        c.target.codex = options.path.take().unwrap();
        c.runtime_launcher = "/missing/bin/enter".into();
        assert_eq!(c.unavailable, vec![old]);
        assert_eq!(c.programs().count(), 1);
        assert!(c.target_for(old).is_err());
        assert!(c.target_for(public).unwrap().launcher.is_empty());
        let mut visible = c.profile.clone();
        c.limit_chats(&mut visible);
        assert_eq!(visible.chats[0].instance, old);
        c.profile.disabled.push(public);
        c.instance = Uuid::nil();
        c.unavailable = choose_host(&c.profile, &mut options, &mut probe, "/missing/bin/enter");
        assert!(probe.agents.is_empty());
        assert!(options.path.is_none());
        assert_eq!(c.programs().count(), 0);
        assert!(c.program(Uuid::nil()).is_err());
    }
    #[test]
    fn independent_programs_share_ssh_without_crossing_chat_owners() {
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let anchor = Uuid::new_v4();
        let target = Target {
            codex: "/usr/bin/codex".into(),
            ..Default::default()
        };
        let mut auth = Auth::shared_fixture(target, first, anchor, Uuid::new_v4());
        auth.conn
            .profile
            .instances
            .insert("host/Codex:/usr/bin/codex".into(), first);
        auth.conn
            .profile
            .instances
            .insert("host/Qoder:/opt/More Tools/qoder".into(), second);
        let mut q = auth.conn.chat(anchor).unwrap().clone();
        q.id = Uuid::new_v4();
        q.agent = Agent::Qoder;
        q.instance = second;
        q.structured = true;
        auth.conn.profile.chats.push(q.clone());
        assert_eq!(
            auth.route_change(&Change::NewChat { chat: q.clone() })
                .unwrap(),
            second
        );
        assert_eq!(
            auth.route_change(&Change::Delete {
                id: q.id,
                native: false
            })
            .unwrap(),
            second
        );
        assert_eq!(
            auth.route_change(&Change::Split {
                chat: q.clone(),
                source: anchor
            })
            .unwrap(),
            first
        );
        assert_eq!(auth.visible().profile.chats.len(), 2);
        let mut c = auth.conn.clone();
        c.select_program(second).unwrap();
        assert_eq!(c.agent, Agent::Qoder);
        assert_eq!(c.target.codex, "/opt/More Tools/qoder");
        assert_eq!(c.device.route, auth.conn.device.route);
        assert_eq!(auth.conn.target.codex, "/usr/bin/codex");
        let request = crate::terminal::Open {
            chat_id: q.id,
            channel_id: Uuid::new_v4(),
            rows: 24,
            cols: 80,
            takeover: false,
            fresh: false,
            restore_only: false,
        };
        assert!(
            crate::terminal::launch_payload(&auth.conn, request, c.device.route, false, true)
                .is_err()
        );
        assert!(crate::terminal::launch_payload(&c, request, c.device.route, false, true).is_ok());
        q.agent = Agent::Codex;
        assert!(auth
            .route_change(&Change::NewChat { chat: q.clone() })
            .is_err());
        assert!(auth.conn.target_for(Uuid::new_v4()).is_err());
        auth.conn.profile.disabled.push(second);
        assert!(auth.conn.chat(q.id).is_err());
        assert!(auth.conn.target_for(second).is_err());
        assert_eq!(auth.visible().profile.chats.len(), 1);
        assert_eq!(auth.visible().profile.chats[0].id, anchor);
    }

    #[test]
    fn published_host_does_not_own_the_private_program_at_the_same_path() {
        let private = Uuid::new_v4();
        let host = Uuid::new_v4();
        let path = "/opt/tools/codex";
        let t = Target {
            codex: path.into(),
            launcher: "/usr/bin/enter".into(),
            ..Default::default()
        };
        let mut auth = Auth::shared_fixture(t, private, Uuid::new_v4(), Uuid::new_v4());
        let c = &mut auth.conn;
        c.profile
            .instances
            .insert(registration(Agent::Codex, path, ""), host);
        c.profile
            .instances
            .insert(registration(Agent::Codex, path, "/usr/bin/enter"), private);
        c.public_agents.push(Publication {
            kind: Agent::Codex,
            path: path.into(),
            managed: true,
            environment: "Shared".into(),
            native: true,
        });
        assert!(c.is_published(host));
        assert!(!c.is_published(private));
        assert!(!c.same_environment(host, private));
        assert!(c.target_for(host).unwrap().launcher.is_empty());
        assert_eq!(c.target_for(private).unwrap().launcher, "/usr/bin/enter");
    }
    #[test]
    fn valid_account_names() {
        assert!(valid_name("设计-A_1"));
        assert!(!valid_name("../root"));
        assert!(!valid_name(""));
        assert!(!valid_name("a;b"));
    }
}

#[cfg(test)]
pub(crate) mod live {
    use super::*;
    pub fn request(name: &str, _password: &str, _create: bool) -> Login {
        let alias = std::env::var("PANETIDE_TEST_HOST")
            .expect("set PANETIDE_TEST_HOST to a trusted SSH alias");
        let mut t = crate::ssh::hosts()
            .into_iter()
            .find(|host| host.alias == alias)
            .expect("alias missing");
        t.root = "auto".into();
        t.launcher = "auto".into();
        t.codex = "codex".into();
        Login {
            account: name.into(),
            target: t,
        }
    }
    pub fn cleanup(auth: &Auth) {
        let account = &auth.conn.profile.account;
        assert!(account.starts_with("panetideqa-") && valid_name(account));
        crate::runtime::cleanup(&auth.conn);
        let path = "~/.panetide/users";
        auth.conn
            .target
            .run(
                &format!("cd {path}/{account} && rm -f -- profile.json index.db && cd .. && rmdir {account}"),
                Vec::new(),
            )
            .unwrap();
    }
    #[test]
    #[ignore = "checks directories and project snapshots in a disposable SSH workspace"]
    fn personal_directories() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(&name);
        let mut auth = connect(&dir, request(&name, &Uuid::new_v4().to_string(), true)).unwrap();
        let root = auth.conn.personal_workspace.clone();
        assert_eq!(auth.conn.profile.default_workspace, root);
        let mut chat = auth.conn.profile.chats[0].clone();
        assert!(chat.project_id.is_none());
        let folder = "资料 2026";
        let listing =
            crate::runtime::directories(&auth.conn.target, json!({"path":root,"create":folder}))
                .unwrap();
        assert_eq!(listing["folders"][0], folder);
        assert!(crate::runtime::directories(
            &auth.conn.target,
            json!({"path":root,"create":folder})
        )
        .is_err());
        assert!(crate::runtime::directories(
            &auth.conn.target,
            json!({"path":root,"create":"../oops"})
        )
        .is_err());
        let child = format!("{root}/{folder}");
        let mut project = Project {
            native: Default::default(),
            id: Uuid::new_v4(),
            path: child.clone(),
            name: "示范项目".into(),
            pinned: false,
        };
        auth.update(&Change::Project {
            project: project.clone(),
        })
        .unwrap();
        chat.id = Uuid::new_v4();
        chat.project_id = Some(project.id);
        auth.update(&Change::NewChat { chat: chat.clone() })
            .unwrap();
        let source = chat.id;
        project.path = root.clone();
        assert!(auth.update(&Change::Project { project }).is_err());
        chat.id = Uuid::new_v4();
        auth.update(&Change::Split {
            source,
            chat: chat.clone(),
        })
        .unwrap();
        chat.id = Uuid::new_v4();
        let a = auth.update(&Change::NewChat { chat }).unwrap();
        assert_eq!(
            a.chats.iter().map(|h| h.cwd.as_str()).collect::<Vec<_>>(),
            vec![&root, &child, &child, &child]
        );
        auth.conn
            .target
            .run(&format!("rmdir -- {}", quote(&child)), vec![])
            .unwrap();
        cleanup(&auth);
        fs::remove_dir_all(dir).unwrap()
    }
    #[test]
    #[ignore = "requires an explicitly selected OpenSSH profile"]
    fn profile_roundtrip() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let pw = Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(&name);
        println!("Disposable account {}", name);
        let mut a = test_login(&dir, request(&name, &pw, true)).unwrap();
        assert_eq!(a.conn.profile.devices.len(), 1);
        assert!(a.conn.profile.chats.is_empty());
        let mut b = test_login(&dir.join("other"), request(&name, &pw, false)).unwrap();
        assert_eq!(b.conn.profile.devices.len(), 2);
        assert!(b.conn.profile.chats.is_empty());
        a.seed_terminal().unwrap();
        assert_eq!(b.update(&Change::Refresh).unwrap().chats.len(), 1);
        assert_ne!(a.conn.device.id, b.conn.device.id);
        assert_eq!(a.conn.workspace, b.conn.workspace);
        a.update(&Change::Instructions {
            text: "中文测试".into(),
        })
        .unwrap();
        let mut chat = b.conn.profile.chats[0].clone();
        chat.name = "模拟第二台设备".into();
        b.update(&Change::Chat { chat }).unwrap();
        let updated = a.update(&Change::Refresh).unwrap();
        assert_eq!(updated.instructions, "中文测试");
        assert_eq!(updated.chats[0].name, "模拟第二台设备");
        assert_eq!(updated.devices.len(), 2);
        // passwordLogin describes the SSH method. Check the actual fields
        // and secret values without printing credentials on assertion failure.
        let public = serde_json::to_value(&a.conn).unwrap();
        assert!(public["target"]["passwordLogin"].is_boolean());
        let wire = public.to_string();
        assert!(!wire.contains(&pw));
        assert!(!wire.contains(&serde_json::to_string(&*a.peer_key).unwrap()));
        for key in [
            "password",
            "passwordHash",
            "passphrase",
            "linkKey",
            "peerKey",
            "privateKey",
        ] {
            assert!(
                !wire.contains(&format!("\"{key}\":")),
                "unexpected field {key}"
            );
        }
        let next = std::thread::scope(|scope| {
            let third =
                scope.spawn(|| connect(&dir.join("third"), request(&name, &pw, false)).unwrap());
            let fourth =
                scope.spawn(|| connect(&dir.join("fourth"), request(&name, &pw, false)).unwrap());
            [third.join().unwrap(), fourth.join().unwrap()]
        });
        let updated = a.update(&Change::Refresh).unwrap();
        assert_eq!(updated.devices.len(), 4);
        assert_eq!(updated.instructions, "中文测试");
        assert_eq!(updated.chats[0].name, "模拟第二台设备");
        for session in next {
            assert!(updated
                .devices
                .iter()
                .any(|d| d.id == session.conn.device.id));
        }
        println!(
            "{} / {} · workspace {} · 4 device IDs with simultaneous login · revision {}",
            a.conn.codex_version, a.conn.target.root, a.conn.workspace, updated.version
        );
        let deleted = a
            .update(&Change::Delete {
                id: updated.chats[0].id,
                native: false,
            })
            .unwrap();
        assert!(deleted.chats.is_empty());
        let reopened = test_login(&dir, request(&name, &pw, false)).unwrap();
        assert!(reopened.conn.profile.chats.is_empty());
        println!("No conversations on first login, second device login or reopen after deleting the last chat");
        cleanup(&reopened);
        fs::remove_dir_all(dir).unwrap()
    }
}

#[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
impl Options {
    pub(crate) fn for_qa(c: &Connection) -> Self {
        Self {
            kind: Agent::Codex,
            root: "auto".into(),
            launcher: "auto".into(),
            path: Some(c.target.codex.clone()),
            native: false,
        }
    }
}

#[tauri::command]
pub async fn register_program(
    state: crate::servers::Scope,
    route: Uuid,
    kind: Agent,
    path: String,
    native: Option<bool>,
) -> Result<Connection, String> {
    crate::blocking(move || {
        let native = native.unwrap_or_default();
        check_path(&path)?;
        if !path.starts_with('/') {
            return Err("请选择完整程序路径".into());
        }
        let conn = {
            let guard = state.session.lock().unwrap();
            let c = &guard
                .as_ref()
                .filter(|a| a.conn.device.route == route)
                .ok_or("服务器连接已改变")?
                .conn;
            c.clone()
        };
        let mut target = conn.environment(native)?;
        target.codex.clone_from(&path);
        let probe = probe_programs(
            &target,
            None,
            &Options {
                launcher: target.launcher.clone(),
                root: "auto".into(),
                kind,
                path: Some(path.clone()),
                native,
            },
            false,
        )?;
        let program = probe
            .agents
            .into_iter()
            .find(|a| a.kind == kind && a.path == path)
            .ok_or("未找到所选程序")?;
        if !program.problem.is_empty() {
            return Err(program.problem);
        }
        conn.prepare_home(&target, native)?;
        let mut guard = state.session.lock().unwrap();
        let auth = guard
            .as_mut()
            .filter(|a| a.conn.device.route == route)
            .ok_or("服务器连接已改变")?;
        let key = registration(kind, &path, &target.launcher);
        auth.update(&Change::RegisterProgram { kind, path, native })?;
        if let Some(id) = auth.conn.profile.instances.get(&key) {
            auth.conn.unavailable.retain(|old| old != id);
        }
        refresh_anchor(&state, auth)?;
        Ok(auth.visible())
    })
    .await
}

pub(crate) fn refresh_anchor(state: &crate::Desktop, auth: &mut Auth) -> Result<(), String> {
    let node = state.node()?;
    node.register_server(&auth.conn);
    node.broadcast_servers();
    if !auth.conn.instance.is_nil() && !auth.conn.profile.disabled.contains(&auth.conn.instance) {
        return Ok(());
    }
    let next = auth.conn.programs().next().map(|v| v.0);
    if let Some(id) = next {
        auth.conn.select_program(id)?;
        auth.sync_stamp = None;
    } else {
        auth.conn.instance = Uuid::nil();
        auth.conn.target.codex.clear();
        auth.conn.codex_version.clear();
        auth.conn.catalog = None;
        auth.conn.signed_out = false;
        auth.sync_stamp = None;
    }
    let file = state.data.join("last.json");
    if file.exists() {
        let mut last: Value = crate::station::read(&file)?;
        last["target"]["codex"] = json!(auth.conn.target.codex);
        last["native"] = json!(auth.conn.native_channel(auth.conn.instance));
        last["agent"] = json!(auth.conn.agent);
        crate::station::save(&file, &last)?;
    }
    Ok(())
}
#[tauri::command]
pub async fn remove_program(
    state: crate::servers::Scope,
    instance: Uuid,
) -> Result<Connection, String> {
    crate::blocking(move || {
        let mut active = state.session.lock().unwrap();
        let a = active.as_mut().ok_or("服务器未连接")?;
        if a.conn
            .profile
            .chats
            .iter()
            .any(|h| h.instance == instance && state.pool.connected(h.id))
            || state.node()?.serving_program(instance)
        {
            return Err("请先关闭此 Agent 的终端和共享连接".into());
        }
        a.update(&Change::RemoveProgram { instance })?;
        refresh_anchor(&state, a)?;
        Ok(a.visible())
    })
    .await
}
// Save the next login key only. Never tear down live terminals to change authentication.
#[tauri::command]
pub async fn change_ssh_key(
    state: crate::servers::Scope,
    route: Uuid,
    path: String,
) -> Result<(), String> {
    crate::blocking(move || {
        let mut current = state.session.lock().unwrap();
        let active = current
            .as_mut()
            .filter(|a| a.conn.device.route == route)
            .ok_or("连接已变化")?;
        let file = state.data.join("last.json");
        let mut last: Value =
            serde_json::from_slice(&fs::read(&file).map_err(|_| "无法读取连接记录")?)
                .map_err(|_| "连接记录无效")?;
        let mut saved: Target =
            serde_json::from_value(last["target"].clone()).map_err(|_| "连接记录无效")?;
        saved.password_login = false;
        saved.explicit_key = !path.is_empty();
        saved.identity.clone_from(&path);
        saved.login_args(false)?;
        last["target"] = json!(saved);
        let options = Options {
            kind: active.conn.agent,
            root: saved.root,
            launcher: saved.launcher,
            path: (!saved.codex.is_empty()).then_some(saved.codex),
            native: active.conn.native_channel(active.conn.instance),
        };
        let mut updated = active.clone();
        updated.storage.identity.clone_from(&path);
        updated.storage.password_login = false;
        updated.storage.explicit_key = !path.is_empty();
        updated.conn.target.identity.clone_from(&path);
        updated.conn.target.password_login = false;
        updated.conn.target.explicit_key = !path.is_empty();
        let temp = state.data.join(format!("last-{}.tmp", Uuid::new_v4()));
        let result = (|| {
            crate::station::save(&temp, &last)?;
            remember::save(&state.data, &updated, options.clone())?;
            if let Err(e) = fs::rename(&temp, &file) {
                remember::save(&state.data, active, options)?;
                return Err(format!("无法保存密钥路径 · {e}"));
            }
            *active = updated;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    })
    .await
}

#[tauri::command]
pub async fn server_launcher(
    state: crate::servers::Scope,
    route: Uuid,
    value: Option<String>,
) -> Result<String, String> {
    crate::blocking(move || {
        let guard = state.session.lock().unwrap();
        let active = guard
            .as_ref()
            .filter(|a| a.conn.device.route == route)
            .ok_or("连接已变化")?;
        let file = state.data.join("last.json");
        let mut last: Value = crate::station::read(&file)?;
        let old: Target =
            serde_json::from_value(last["target"].clone()).map_err(|_| "连接记录无效")?;
        let Some(next) = value else {
            return Ok(old.launcher);
        };
        if next != "auto" && !next.is_empty() {
            check_path(&next)?;
            if !next.starts_with('/') && !next.starts_with("~/") {
                return Err("请输入绝对路径或以 ~/ 开头的路径".into());
            }
        }
        let previous = Options::server(&old);
        let mut options = previous.clone();
        options.launcher = next.clone();
        last["target"]["launcher"] = json!(next);
        remember::save(&state.data, active, options)?;
        if let Err(e) = crate::station::save(&file, &last) {
            remember::save(&state.data, active, previous)?;
            return Err(e);
        }
        Ok(next)
    })
    .await
}
