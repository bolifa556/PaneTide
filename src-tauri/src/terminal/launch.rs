use crate::profile::{Agent, Connection};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use uuid::Uuid;

pub fn stop_command(c: &Connection, chat_id: Uuid, owner: Uuid) -> Result<String, String> {
    let instance = c.chat(chat_id)?.instance;
    let mut scoped;
    let c = if c.instance == instance {
        c
    } else {
        scoped = c.clone();
        scoped.select_program(instance)?;
        &scoped
    };
    let payload = serialize(c, chat_id, owner, None, false, false, None)?;
    Ok(crate::runtime::command(&c.target, &payload))
}
pub(crate) fn launch_payload(
    c: &Connection,
    req: super::Open,
    owner: Uuid,
    bound: bool,
    structured: bool,
) -> Result<String, String> {
    serialize(c, req.chat_id, owner, Some(req), bound, structured, None)
}
pub(crate) fn peer_payload(
    c: &Connection,
    req: super::Open,
    owner: Uuid,
    structured: bool,
    viewer: Uuid,
) -> Result<String, String> {
    serialize(
        c,
        req.chat_id,
        owner,
        Some(req),
        false,
        structured,
        Some(viewer),
    )
}
fn serialize(
    c: &Connection,
    chat_id: Uuid,
    owner: Uuid,
    request: Option<super::Open>,
    bound: bool,
    structured: bool,
    viewer: Option<Uuid>,
) -> Result<String, String> {
    let stop = request.is_none();
    let fresh = request.is_some_and(|r| r.fresh);
    let takeover = !structured && request.is_some_and(|r| r.takeover);
    let restore_only = request.is_some_and(|r| r.restore_only);
    let chat = c
        .profile
        .chats
        .iter()
        .find(|h| h.id == chat_id && h.instance == c.instance && h.agent == c.agent)
        .ok_or("会话不属于当前入口")?;
    if !stop && structured != chat.structured {
        return Err("聊天接入类型不匹配，请使用创建时的入口".into());
    }
    let mut data = json!({
        "structured":structured,"canClaim":structured && !stop,"restoreOnly":restore_only,"owner": owner, "id": chat.id, "takeover": takeover, "stop": stop,
    });
    if let Some(req) = request.filter(|_| !structured) {
        data["channel"] = json!(req.channel_id);
    }
    if !stop && owner == c.device.route && !owner.is_nil() {
        data["device"] = json!(c.device.id);
        if structured {
            data["viewer"] = json!(viewer.unwrap_or(c.device.id));
        }
        data["previousRoute"] = json!(c.previous_route);
    }
    let isolated = c.target.runtime == crate::ssh::RuntimeKind::Managed;
    let published = !stop && c.is_published(c.instance);
    let remote = bound || isolated || published;
    if stop || c.agent != Agent::Codex {
        data["cwd"] = json!(chat.cwd);
        data["executable"] = json!(c.target.codex);
        data["agent"] = json!(c.agent);
        data["fresh"] = fresh.into();
        if structured && !stop {
            if c.agent == Agent::Claude {
                data["adapter"] = crate::claude::adapter(Some(&c.target), None, published)?;
            }
            if let Some(b) = &chat.branch {
                b.validate()?;
                data["branch"] = json!(b);
            }
            data["published"] = json!(published);
            data["remoteWorkspace"] = json!(bound || isolated);
            if published {
                data["workspaceScope"] = workspace_scope(c, chat, bound);
            }
            let mut prompt = crate::native::pt_hint();
            if remote {
                prompt.push_str(crate::native::BOUND_WORKSPACE);
            }
            if !c.profile.instructions.trim().is_empty() {
                prompt.push('\n');
                prompt.push_str(c.profile.instructions.trim());
            }
            data["context"] = json!(prompt);
        }
    } else {
        if let Some(project) = c
            .profile
            .projects
            .iter()
            .find(|p| Some(p.id) == chat.project_id)
        {
            data["project"] = json!({"name":project.name,"id":project.id,"remote":remote,"native":project.native.get(&c.instance)});
        }
        if chat.thread.is_none() {
            let mut description = format!(
                "PaneTide 用户 {}，服务器用户 {}。",
                c.profile.account, c.workspace
            );
            description.push_str(&crate::native::pt_hint());
            if remote {
                description.push_str(crate::native::BOUND_WORKSPACE);
            }
            if !c.profile.instructions.trim().is_empty() {
                description.push('\n');
                description.push_str(c.profile.instructions.trim());
            }
            data["context"] = description.into();
        }
        #[cfg(any(test, all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
        if c.profile.account.starts_with("panetideqa-") {
            data["testOwner"] = json!(c.profile.account);
        }

        data["thread"] = json!(chat.thread);
        if let Some(b) = &chat.branch {
            b.validate()?;
            data["branch"] = json!(b);
        }
        data["fresh"] = fresh.into();
        data["cwd"] = json!(chat.cwd);
        data["codex"] = json!(c.target.codex);
    }
    if !stop && isolated {
        data["workspaceAccount"] = json!(c.profile.account);
    }
    let payload = STANDARD.encode(serde_json::to_vec(&data).map_err(|e| e.to_string())?);
    Ok(payload)
}

pub(super) fn workspace_scope(
    c: &Connection,
    chat: &crate::profile::Chat,
    bound: bool,
) -> serde_json::Value {
    let scope = if bound {
        json!(["project", chat.project_id.unwrap_or(chat.id)])
    } else {
        json!(["folder", chat.cwd])
    };
    json!([c.profile.account, scope])
}
