//! One encrypted exchange per requested operation. Only the two signed-in clients
//! hold the key. The SSH host forwards bytes and has no persistent dispatcher.
use super::*;
use crate::{
    profile::{Auth, Change, Device},
    ssh::quote,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, AeadCore, KeyInit, OsRng},
    XChaCha20Poly1305, XNonce,
};
use serde::de::DeserializeOwned;
use std::collections::HashMap;

#[derive(Serialize, Deserialize)]
struct Envelope {
    account: String,
    from: Uuid,
    from_route: Uuid,
    to: Uuid,
    to_route: Uuid,
    id: Uuid,
    time: u64,
    call: Option<Call>,
}
#[derive(Serialize, Deserialize)]
struct Answer {
    id: Uuid,
    result: Result<Value, String>,
}

fn seal<T: Serialize>(auth: &Auth, msg: &T) -> Result<String, String> {
    let cipher = XChaCha20Poly1305::new((&*auth.peer_key).into());
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let bytes = serde_json::to_vec(msg).map_err(|_| "设备消息无效")?;
    let mut packet = nonce.to_vec();
    packet.extend(
        cipher
            .encrypt(&nonce, bytes.as_ref())
            .map_err(|_| "设备消息加密失败")?,
    );
    Ok(STANDARD.encode(packet))
}
fn open<T: DeserializeOwned>(auth: &Auth, packet: &str) -> Result<T, String> {
    let bytes = STANDARD.decode(packet).map_err(|_| "设备消息无效")?;
    if bytes.len() < 40 {
        return Err("设备消息无效".into());
    }
    let cipher = XChaCha20Poly1305::new((&*auth.peer_key).into());
    let data = cipher
        .decrypt(XNonce::from_slice(&bytes[..24]), &bytes[24..])
        .map_err(|_| "设备验证失败")?;
    serde_json::from_slice(&data).map_err(|_| "设备消息无效".into())
}
fn route(auth: &Auth, d: &Device, call: Option<Call>) -> Envelope {
    let c = &auth.conn;
    Envelope {
        account: c.profile.account.clone(),
        from: c.device.id,
        from_route: c.device.route,
        to: d.id,
        to_route: d.route,
        id: Uuid::new_v4(),
        time: now(),
        call,
    }
}
pub(super) fn label(d: &Device) -> &str {
    &d.name
}
pub(super) fn resolve<'a>(c: &'a Connection, name: &str) -> Result<&'a Device, String> {
    let name = name.trim().to_lowercase();
    if name.is_empty() {
        return Err("请指定设备名称".into());
    }
    let mut matches = c
        .profile
        .devices
        .iter()
        .filter(|d| d.id.to_string() == name || d.name.to_lowercase() == name);
    let first = matches.next().ok_or("此账号没有该设备，请查询 devices")?;
    if matches.next().is_some() {
        return Err("设备重名，请在各设备的设备管理中修改本机名称".into());
    }
    Ok(first)
}
fn send(
    auth: &Auth,
    requests: &[Envelope],
    probe: bool,
) -> Result<Vec<Result<Value, String>>, String> {
    if requests.is_empty() {
        return Ok(Vec::new());
    }
    let items = requests
        .iter()
        .map(|r| Ok((r.to_route, seal(auth, r)?)))
        .collect::<Result<Vec<_>, String>>()?;
    let t = &auth.conn.target;
    let cmd = t.inside(&format!("python3 -c {}", quote(include_str!("forward.py"))));
    let bytes = json!({"probe":probe,"items":items})
        .to_string()
        .into_bytes();
    let output = t.run_bounded(&cmd, bytes, if probe { 12 } else { 154 })?;
    let replies: Vec<Option<String>> =
        serde_json::from_str(output.lines().last().unwrap_or("")).map_err(|_| "设备回应无效")?;
    if replies.len() != requests.len() {
        return Err("设备回应不完整".into());
    }
    Ok(replies
        .iter()
        .zip(requests)
        .map(|(reply, r)| {
            let answer: Answer = open(
                auth,
                reply
                    .as_deref()
                    .ok_or("目标设备未连接或未响应，请确认回连状态，勿重复写入")?,
            )?;
            if answer.id != r.id {
                return Err("目标设备回应不匹配".into());
            }
            answer.result
        })
        .collect())
}

pub(super) fn dispatch(auth: &Auth, device: &Device, call: Call) -> Result<Output, String> {
    let request = route(auth, device, Some(call));
    let result = send(auth, &[request], false)?.remove(0)?;
    serde_json::from_value(result).map_err(|_| "目标设备需更新 PaneTide".into())
}

pub(super) fn availability(auth: &Auth) -> Result<HashMap<Uuid, Value>, String> {
    let queries = auth
        .conn
        .profile
        .devices
        .iter()
        .filter(|d| d.id != auth.conn.device.id && !d.route.is_nil())
        .map(|d| route(auth, d, None))
        .collect::<Vec<_>>();
    let mut result = HashMap::new();
    for batch in queries.chunks(24) {
        for (response, req) in send(auth, batch, true)?.into_iter().zip(batch) {
            result.insert(req.to, response.unwrap_or_else(|_| json!({"online":false})));
        }
    }
    Ok(result)
}

pub(super) fn detail(p: &Capabilities) -> Value {
    let plugins = catalog::available(p);
    json!({"online":p.online,"accepts":!plugins.is_empty(),"plugins":plugins})
}

pub(super) fn list(auth: &Auth, local: &Capabilities) -> Result<String, String> {
    let states = availability(auth)?;
    Ok(auth
        .conn
        .profile
        .devices
        .iter()
        .map(|d| {
            let status = if d.id == auth.conn.device.id {
                if local.online {
                    "当前"
                } else {
                    "未连接"
                }
            } else if states.get(&d.id).is_some_and(|s| s["online"] == true) {
                if states[&d.id]["accepts"] == true {
                    "在线"
                } else {
                    "在线，未允许跨设备"
                }
            } else {
                "未连接"
            };
            let plugins = if d.id == auth.conn.device.id {
                catalog::available(local)
            } else {
                states
                    .get(&d.id)
                    .and_then(|v| serde_json::from_value(v["plugins"].clone()).ok())
                    .unwrap_or_default()
            };
            let list = plugins
                .iter()
                .map(|p| p.name())
                .collect::<Vec<_>>()
                .join(", ");
            format!("{} · {status} {list}", label(d))
                .trim_end()
                .to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n"))
}
fn source<'a>(c: &'a Connection, r: &Envelope) -> Result<&'a Device, String> {
    if r.account != c.profile.account
        || c.device.id != r.to
        || c.device.route != r.to_route
        || r.from == r.to
    {
        return Err("目标设备或账号已变化".into());
    }
    c.profile
        .devices
        .iter()
        .find(|d| d.id == r.from && d.route == r.from_route && !d.route.is_nil())
        .ok_or("发送端已解除关联".into())
}

pub(super) fn receive(app: &AppHandle, owner: Uuid, packet: &str) -> Result<String, String> {
    let desktop = crate::servers::owner(app, owner)?;
    let mut auth = desktop.session.lock().unwrap().clone().ok_or("请先登录")?;
    let r: Envelope = open(&auth, packet)?;
    if r.time.abs_diff(now()) > 60_000 || owner != r.to_route || auth.conn.device.route != owner {
        return Err("连接已过期".into());
    }
    let caps = {
        let mut inner = desktop.bridge.0.lock().unwrap();
        let caps = inner.status();
        if !caps.online {
            return Err("回连未开启".into());
        }
        inner.seen.retain(|_, t| now().abs_diff(*t) <= 60_000);
        if inner.seen.len() >= 4096 || inner.seen.insert(r.id, r.time).is_some() {
            return Err("设备请求已失效".into());
        }
        caps
    };
    let result = (|| -> Result<Value, String> {
        auth.update(&Change::Refresh)?;
        let caller = source(&auth.conn, &r)?;
        let Some(call) = &r.call else {
            return Ok(detail(&caps));
        };
        if catalog::available(&caps).is_empty() {
            return Err("目标设备未允许同账号请求".into());
        }
        if call.args.get("device").is_some()
            || !auth
                .conn
                .profile
                .chats
                .iter()
                .any(|h| h.id == call.chat_id && !h.instance.is_nil() && !h.archived)
        {
            return Err("对话不属于当前账号".into());
        }
        let peer = Origin {
            id: caller.id,
            route: caller.route,
            name: label(caller).into(),
        };
        run_local(app, call.clone(), owner, Some(peer)).map(|out| json!(out))
    })();
    seal(&auth, &Answer { id: r.id, result })
}

// The macOS integration build simulates the sending computer with a separate,
// authenticated device ID. The receiving window is the real native client.
#[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
pub(crate) fn verify_remote(app: &AppHandle, expected: &str, allowed: bool) -> Result<(), String> {
    let desktop = crate::servers::entries(&app.state::<Desktop>())
        .into_iter()
        .next()
        .ok_or("no login")?;
    let c = desktop
        .session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or("no login")?
        .conn
        .clone();
    if c.profile.account != expected || !expected.starts_with("panetideqa-") {
        return Err("unexpected QA profile".into());
    }
    let other = desktop.data.join("other");
    let mut server = c.target.clone();
    server.launcher = "auto".into();
    let pending = crate::profile::authenticate(crate::profile::Login {
        target: server,
        account: expected.into(),
    })?;
    let mut sender =
        crate::profile::activate(&other, pending, crate::profile::Options::for_qa(&c))?;
    let sender_id = sender.conn.device.id;
    sender.update(&Change::RenameDevice {
        id: sender_id,
        name: "Test Mac A".into(),
    })?;
    let receiver = resolve(&sender.conn, "书房 Mac")?;
    if receiver.id != c.device.id {
        return Err("unexpected device name".into());
    }
    sender.update(&Change::RenameDevice {
        id: sender_id,
        name: "书房 Mac".into(),
    })?;
    if resolve(&sender.conn, "书房 Mac").is_ok() {
        return Err("未拒绝重名设备".into());
    }
    sender.update(&Change::RenameDevice {
        id: sender_id,
        name: "Test Mac A".into(),
    })?;
    let receiver = resolve(&sender.conn, "书房 Mac")?;
    let states = availability(&sender)?;
    if states[&receiver.id]["online"] != true || states[&receiver.id]["accepts"] != allowed {
        return Err("unexpected peer status".into());
    }
    let call = Call {
        chat_id: c.profile.chats[0].id,
        tool: "device_info".into(),
        args: json!({}),
    };
    let result = dispatch(&sender, receiver, call);
    if allowed {
        if !result?.text.contains("书房 Mac") {
            return Err("wrong peer file".into());
        }
    } else if !matches!(result,Err(e) if e.contains("未允许")) {
        return Err("peer should be blocked".into());
    }
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::{
        profile::{Account, Device},
        ssh::Target,
    };

    fn device(_model: &str, name: &str) -> Device {
        Device {
            plugins: vec![],
            id: Uuid::new_v4(),
            route: Uuid::new_v4(),
            name: name.into(),
            workspace: "dev".into(),
            last_seen: now(),
            platform: "macos".into(),
        }
    }
    pub(in crate::bridge) fn connection() -> Connection {
        let here = device("MacBook", "家中");
        let peer = device("MacBook", "公司");
        let profile = Account {
            instances: Default::default(),
            disabled: vec![],
            account: "alpha".into(),
            devices: vec![here.clone(), peer],
            projects: vec![],
            chats: vec![],
            version: 1,
            default_workspace: "/tmp".into(),
            choices: Default::default(),
            prompt_at: 0,
            instructions: String::new(),
        };
        Connection {
            public_agents: vec![],
            unavailable: vec![],
            instance: Uuid::nil(),
            previous_route: None,
            device: here,
            agent: crate::profile::Agent::Codex,
            profile,
            workspace: "dev".into(),
            runtime_home: "/tmp".into(),
            secondary: None,
            runtime_launcher: String::new(),
            signed_out: false,
            personal_workspace: "/tmp".into(),
            host_home: "/tmp".into(),
            host_system: None,
            versions: Default::default(),
            codex_version: "test".into(),
            catalog: None,
            target: Target::default(),
        }
    }
    #[test]
    fn plugin_choices_follow_the_account_device_and_server() {
        let mut c = connection();
        let file =
            |c: &Connection| super::super::preferences::file(std::path::Path::new("/tmp"), c);
        let actual = file(&c);
        c.device.route = Uuid::new_v4();
        assert_eq!(file(&c), actual);
        c.profile.account = "other".into();
        assert_ne!(file(&c), actual);
        c.profile.account = "alpha".into();
        c.target.host = "other.example".into();
        assert_ne!(file(&c), actual);
        c.target.host.clear();
        c.device.id = Uuid::new_v4();
        assert_ne!(file(&c), actual);
    }
    #[test]
    fn device_names_are_exact_and_scoped() {
        let c = connection();
        assert!(resolve(&c, "MacBook").is_err());
        assert!(resolve(&c, "").is_err());
        assert!(resolve(&c, "C").is_err());
        assert_eq!(resolve(&c, "公司").unwrap().id, c.profile.devices[1].id);
    }
    #[test]
    fn reject_cross_account_old_route_and_forgotten_device() {
        let mut c = connection();
        let sender = &c.profile.devices[1];
        let mut r = Envelope {
            account: "bravo".into(),
            from: sender.id,
            from_route: sender.route,
            to: c.device.id,
            to_route: c.device.route,
            id: Uuid::new_v4(),
            time: now(),
            call: None,
        };
        assert!(source(&c, &r).is_err());
        r.account = "alpha".into();
        assert!(source(&c, &r).is_ok());
        r.from_route = Uuid::new_v4();
        assert!(source(&c, &r).is_err());
        r.from_route = sender.route;
        c.profile.devices.pop();
        assert!(source(&c, &r).is_err());
    }
}
