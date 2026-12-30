//! Reach a second verified installation on the same login using its existing
//! private reverse socket. No port, key, process or service is installed on
//! the SSH host for discovery. The host only handles encrypted bytes.
use super::*;
use crate::profile::{Auth, Device};
use std::{io::Write, os::unix::net::UnixStream, process::Stdio};
use tokio::process::Command;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hello {
    station: String,
    device: Uuid,
    route: Uuid,
}

pub(crate) fn enabled(d: &Desktop) -> bool {
    let slot = d
        .data
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_default();
    d.node()
        .is_ok_and(|n| !n.station.config().no_relay.contains(&slot))
}
fn peer(auth: &Auth, id: Uuid, route: Uuid) -> bool {
    let c = &auth.conn;
    !route.is_nil()
        && id != c.device.id
        && c.profile
            .devices
            .iter()
            .any(|d| d.id == id && d.route == route)
}
fn authentication(a: &Auth, device: Uuid) -> secure::Auth {
    secure::Auth::Account {
        key: a.peer_key.clone(),
        device: device.to_string(),
        owner: a.conn.device.route,
    }
}
pub fn accept(
    app: &tauri::AppHandle,
    mut stream: UnixStream,
    owner: Uuid,
    hello: Hello,
) -> Result<(), String> {
    if hello.station != "v1" {
        return Err("未知设备版本".into());
    }
    let desktop = crate::servers::owner(app, owner)?;
    let auth = desktop
        .session
        .lock()
        .unwrap()
        .clone()
        .ok_or("设备未登录")?;
    if !enabled(&desktop)
        || !peer(&auth, hello.device, hello.route)
        || auth.conn.device.route != owner
        || !desktop.bridge.has_station_route()
    {
        return Err("此设备未关联".into());
    }
    let node = desktop.node()?;
    let auth = authentication(&auth, hello.device);
    stream.write_all(b"1").map_err(|e| e.to_string())?;
    stream.set_nonblocking(true).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn(async move {
        if let Ok(stream) = tokio::net::UnixStream::from_std(stream) {
            let (r, w) = stream.into_split();
            let _ = node
                .link(
                    r,
                    w,
                    false,
                    PathKind::Server(owner),
                    auth,
                    Some(hello.device.to_string()),
                )
                .await;
        }
    });
    Ok(())
}
pub fn sync(d: &Desktop) {
    if !enabled(d) || crate::background::hidden(d) {
        return;
    }
    let Ok(node) = d.node() else { return };
    let session = d.session.lock().unwrap();
    let Some(auth) = session.as_ref() else { return };
    if !d.bridge.has_station_route() {
        return;
    }
    let current = &auth.conn.device;
    for remote in &auth.conn.profile.devices {
        if current.id >= remote.id
            || remote.route.is_nil()
            || (node
                .station
                .config()
                .members
                .contains(&remote.id.to_string())
                && node
                    .best(&remote.id.to_string())
                    .is_some_and(|link| matches!(link.kind, PathKind::Lan | PathKind::Direct)))
            || node.connected(&remote.id.to_string(), PathKind::Server(current.route))
        {
            continue;
        }
        let key = (current.route, remote.route);
        let mut last = node.retries.lock().unwrap();
        last.retain(|_, t| t.elapsed() < Duration::from_secs(90));
        if last.contains_key(&key) || last.len() >= 16 {
            continue;
        }
        last.insert(key, Instant::now());
        drop(last);
        let n = node.clone();
        let remote = remote.clone();
        let credentials = authentication(auth, remote.id);
        let target = auth.conn.target.clone();
        let local = current.clone();
        tauri::async_runtime::spawn(async move {
            if dial(&n, credentials, target, local, remote).await.is_ok() {
                n.retries.lock().unwrap().remove(&key);
            }
        });
    }
}
async fn dial(
    node: &Arc<Node>,
    auth: secure::Auth,
    t: crate::ssh::Target,
    local: Device,
    device: Device,
) -> Result<(), String> {
    let cmd = t.inside(&format!(
        "python3 -c {} {} {} {}",
        crate::ssh::quote(include_str!("transport.py")),
        device.route,
        local.id,
        local.route
    ));
    let mut proc = Command::from(t.command(&cmd)?);
    let mut child = proc
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let r = child.stdout.take().unwrap();
    let w = child.stdin.take().unwrap();
    node.link(
        r,
        w,
        true,
        PathKind::Server(local.route),
        auth,
        Some(device.id.to_string()),
    )
    .await?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}
pub fn disconnect(d: &Desktop) {
    if let Some(n) = d.network.get() {
        let owner = d.pool.owner();
        n.unpublish_server(owner);
        n.remove_jump(owner);
        n.revoke_tunnels(Some(owner));
        let paths = n.links.lock().unwrap();
        for link in paths
            .values()
            .flatten()
            .filter(|l| l.kind == PathKind::Server(owner))
        {
            link.close()
        }
    }
}
