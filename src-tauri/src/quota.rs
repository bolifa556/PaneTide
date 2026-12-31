use crate::{blocking, servers, ssh::quote, station::Station, Desktop};
use serde_json::{json, Value};
const SCRIPT: &str = concat!(
    include_str!("quota_cache.py"),
    "\n",
    include_str!("quota.py")
);
fn parse(s: &str) -> Value {
    display(serde_json::from_str(s.lines().last().unwrap_or("")).unwrap_or(Value::Null))
}
pub(crate) fn display(mut data: Value) -> Value {
    let mut out = json!({});
    for field in ["name", "email", "plan", "poolId"] {
        if let Some(v) = data[field]
            .as_str()
            .filter(|s| s.len() <= 254 && !s.chars().any(char::is_control))
        {
            out[field] = json!(v)
        }
    }
    if let Some(age) = data["ageMs"].as_u64().filter(|age| *age < 31 * 86_400_000) {
        out["ageMs"] = json!(age)
    }
    if data["remaining"].as_u64().is_some_and(|n| n <= 100) {
        out["remaining"] = data["remaining"].take()
    }
    if let Some(meters) = data["meters"].as_array() {
        let valid: Vec<_> = meters
            .iter()
            .take(32)
            .filter_map(|m| {
                let period = m["period"].as_str()?;
                let remaining = m["remaining"].as_u64()?;
                if !matches!(period, "month" | "week" | "5h" | "plan") || remaining > 100 {
                    return None;
                }
                let mut v = json!({"period":period,"remaining":remaining});
                if period == "plan" {
                    let left = m["credits"].as_f64()?;
                    let total = m["total"].as_f64()?;
                    if total <= 0.0 || total > 1e12 || !(0.0..=total).contains(&left) {
                        return None;
                    }
                    v["credits"] = left.into();
                    v["total"] = total.into();
                }
                if let Some(name) = m["group"]
                    .as_str()
                    .filter(|s| s.len() <= 256 && !s.chars().any(char::is_control))
                {
                    v["group"] = name.into()
                }
                if let Some(t) = m["resetsAt"].as_u64().filter(|t| *t < 4102444800) {
                    v["resetsAt"] = t.into()
                }
                Some(v)
            })
            .collect();
        if !valid.is_empty() {
            out["meters"] = json!(valid)
        }
    }
    out
}

#[tauri::command]
pub async fn server_quota(
    state: servers::Scope,
    route: uuid::Uuid,
    instance: Option<uuid::Uuid>,
) -> Result<Value, String> {
    blocking(move || {
        let (t, kind) = {
            let guard = state.session.lock().unwrap();
            let conn = &guard
                .as_ref()
                .filter(|a| a.conn.device.route == route)
                .ok_or("连接已变更")?
                .conn;
            let id = instance.unwrap_or(conn.instance);
            let kind = conn.program(id)?.0;
            (conn.target_for(id)?, kind)
        };
        remote(&t, kind)
    })
    .await
}

pub(crate) fn remote(t: &crate::ssh::Target, kind: crate::profile::Agent) -> Result<Value, String> {
    if !kind.account_info() {
        return Err("此 Agent 不支持额度查询".into());
    }
    let cmd = t.inside(&format!(
        "python3 -I -c {} {} '' {}",
        quote(SCRIPT),
        quote(&t.codex),
        format!("{kind:?}").to_ascii_lowercase()
    ));
    Ok(parse(&t.run_bounded(&cmd, vec![], 52)?))
}
pub(crate) fn local(st: &Station, key: &str) -> Result<Value, String> {
    let info = st.info(false);
    let p = info
        .agents
        .iter()
        .find(|a| {
            a.key == key
                && a.problem.is_empty()
                && crate::profile::Agent::from_id(&a.kind)
                    .is_some_and(crate::profile::Agent::account_info)
        })
        .ok_or("程序未注册")?;
    let out = crate::platform::python_command()
        .args(["-I", "-c", SCRIPT, &p.path])
        .arg(&st.dir)
        .arg(&p.kind)
        .env("PATH", crate::station::tool_path(&st.dir, None))
        .output()
        .map_err(|e| e.to_string())?;
    Ok(parse(&String::from_utf8_lossy(&out.stdout)))
}
#[tauri::command]
pub async fn device_quota(
    state: tauri::State<'_, Desktop>,
    device: String,
    key: String,
) -> Result<Value, String> {
    let node = state.node()?;
    blocking(move || {
        if device == node.station.id {
            return local(&node.station, &key);
        }
        if !node.station.config().members.contains(&device) {
            return Ok(json!({}));
        }
        // The peer already owns the approved SSH session. Reuse the
        // per-instance access check and never send program paths over the link.
        let (tool, args) = if key.starts_with("ssh:") {
            ("station_index", json!({"program":key,"op":"quota"}))
        } else {
            ("agent_quota", json!({"key":key}))
        };
        let result = node.request(
            uuid::Uuid::nil(),
            &device,
            crate::bridge::Call {
                tool: tool.into(),
                args,
                chat_id: uuid::Uuid::nil(),
            },
        )?;
        Ok(parse(&result.text))
    })
    .await
}
