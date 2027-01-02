// SSH profiles are authoritative for membership. Never resolve by path or title.
use crate::profile::{Account, Agent, Change, Connection, Project};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
pub struct NativeProject {
    pub id: Uuid,
    pub name: String,
}
pub type Projects = HashMap<Uuid, Option<NativeProject>>;
fn apply(c: &Connection, command: Value) -> Result<Option<Uuid>, String> {
    let mut req = json!({"codex":c.target.codex,"command":command});
    if command["action"] == "remove" {
        req["owned"] = json!(c
            .profile
            .chats
            .iter()
            .filter(|h| h.agent == Agent::Codex && h.instance == c.instance)
            .map(|h| (h.id, h.thread))
            .collect::<HashMap<_, _>>());
    }
    let output = c.target.run_bounded(
        &crate::runtime::command(&c.target, "native-edit"),
        req.to_string().into_bytes(),
        22,
    )?;
    serde_json::from_str(output.lines().last().unwrap_or(""))
        .map_err(|_| "未收到 Codex 确认，请刷新".into())
}
fn ensure(c: &Connection, p: &mut Project) -> Result<(), String> {
    if p.native.contains_key(&c.instance) {
        return Ok(());
    }
    let id = apply(
        c,
        json!({"action":"create","id":p.id,"name":p.name,"path":p.path}),
    )?
    .ok_or("原生项目创建失败")?;
    p.native.insert(c.instance, id);
    Ok(())
}
pub fn push(c: &Connection, change: &Change, next: &mut Account) -> Result<(), String> {
    if c.instance.is_nil() || c.agent != Agent::Codex {
        return Ok(());
    }
    let prior = |id: Uuid| c.profile.projects.iter().find(|p| p.id == id);
    let chat = |id: Uuid| {
        c.profile
            .chats
            .iter()
            .find(|h| h.id == id && h.agent == c.agent && h.instance == c.instance)
    };
    match change {
        Change::Project { project } => {
            let p = next
                .projects
                .iter_mut()
                .find(|p| p.id == project.id)
                .ok_or("项目不存在")?;
            if let Some(old) = prior(p.id) {
                if p.name == old.name {
                    return Ok(());
                }
                let command = json!({"action":"update","id":p.id,"name":p.name,"expected":old.name,"before":old.path,"previous":old.native.get(&c.instance)});
                if let Some(native) = apply(c, command)? {
                    p.native.insert(c.instance, native);
                }
            } else {
                ensure(c, p)?
            }
        }
        Change::RemoveProject { id, native: true } => {
            let p = prior(*id).ok_or("项目不存在")?;
            apply(
                c,
                json!({"action":"remove","id":id,"expected":p.name,"before":p.path,"previous":p.native.get(&c.instance)}),
            )?;
        }
        Change::Move { id, project, .. } => {
            let h = chat(*id).ok_or("对话不存在")?;
            if let Some(pid) = project {
                ensure(
                    c,
                    next.projects
                        .iter_mut()
                        .find(|p| p.id == *pid)
                        .ok_or("项目不存在")?,
                )?;
            }
            apply(
                c,
                json!({"action":"move","chat":id,"thread":h.thread,"id":project}),
            )?;
        }
        Change::Chat { chat: new } => {
            let h = chat(new.id).ok_or("对话不存在")?;
            if h.name != new.name {
                apply(
                    c,
                    json!({"action":"rename","chat":h.id,"thread":h.thread,"name":new.name}),
                )?;
            }
            if h.archived != new.archived {
                apply(
                    c,
                    json!({"action":if new.archived{"archive"}else{"unarchive"},"chat":h.id,"thread":h.thread}),
                )?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[derive(Clone)]
pub struct Index {
    pub origin: Uuid,
    pub projects: Projects,
    pub found: HashMap<Uuid, crate::terminal::Found>,
}

pub fn pull(
    c: &Connection,
    a: &mut Account,
    origin: Uuid,
    projects: &Projects,
    found: &HashMap<Uuid, crate::terminal::Found>,
) -> Result<(), String> {
    let active = c.codex_ids(origin);
    let Some(primary) = c
        .programs()
        .find_map(|(id, _, _)| active.contains(&id).then_some(id))
    else {
        return Ok(());
    };
    for (key, record) in projects {
        let Some(p) = a.projects.iter_mut().find(|p| p.id == *key) else {
            continue;
        };
        if let Some(record) = record {
            if p.native
                .iter()
                .any(|(k, id)| active.contains(k) && *id != record.id)
            {
                continue;
            }
            if !p.native.keys().any(|k| active.contains(k)) {
                p.native.insert(primary, record.id);
            }
            if crate::profile::validate_label(&record.name).is_ok() {
                p.name.clone_from(&record.name)
            }
        } else {
            let before = p.native.len();
            p.native.retain(|id, _| !active.contains(id));
            if before == p.native.len() || !p.native.is_empty() {
                continue;
            }
            a.projects.retain(|p| p.id != *key);
            for h in &mut a.chats {
                if h.project_id == Some(*key) {
                    h.project_id = None;
                }
            }
        }
    }
    a.chats.retain(|h| {
        !found.get(&h.id).is_some_and(|entry| {
            entry.missing
                && entry.source.is_some()
                && h.native_source == entry.source
                && h.thread == Some(entry.thread)
                && active.contains(&h.instance)
                && h.agent == Agent::Codex
        })
    });
    for h in a
        .chats
        .iter_mut()
        .filter(|h| h.agent == Agent::Codex && active.contains(&h.instance))
    {
        let Some(entry) = found.get(&h.id) else {
            continue;
        };
        if entry.missing || h.thread.is_some_and(|id| id != entry.thread) {
            continue;
        }
        let old = h.clone();
        h.thread = Some(entry.thread);
        h.native_source.clone_from(&entry.source);
        if crate::profile::validate_label(&entry.name).is_ok() {
            h.name.clone_from(&entry.name)
        }
        h.archived = entry.archived;
        if entry.membership && !h.linked_workspace && h.project_id != entry.project {
            if let Some(target) = entry.project {
                if a.projects.iter().any(|p| {
                    p.id == target && p.path == h.cwd && p.native.keys().any(|k| active.contains(k))
                }) {
                    h.project_id = Some(target)
                }
            } else {
                h.project_id = None;
            }
        }
        if old.thread != h.thread
            || old.archived != h.archived
            || old.project_id != h.project_id
            || old.name != h.name
        {
            h.updated = crate::profile::now()
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{profile::Auth, terminal::Found};
    #[test]
    fn same_index_merges_registered_codex_chats_behind_a_different_primary() {
        let root = Uuid::new_v4();
        let mut c =
            Auth::shared_fixture(Default::default(), root, Uuid::new_v4(), Uuid::new_v4()).conn;
        c.agent = Agent::Opencode;
        c.profile.chats[0].agent = c.agent;
        let mut found = HashMap::new();
        let project = Uuid::new_v4();
        let project_record = NativeProject {
            id: Uuid::new_v4(),
            name: "workspace".into(),
        };
        c.profile.projects.push(Project {
            id: project,
            name: "old".into(),
            path: "/tmp/project".into(),
            native: Default::default(),
            pinned: false,
        });
        for n in 0..3 {
            let mut h = c.profile.chats[0].clone();
            h.id = Uuid::new_v4();
            h.cwd = "/tmp/project".into();
            h.agent = Agent::Codex;
            h.instance = Uuid::new_v4();
            c.profile
                .instances
                .insert(format!("host/Codex:/test/{n}/codex"), h.instance);
            if n == 2 {
                c.profile.disabled.push(h.instance)
            }
            c.profile.chats.push(h);
        }
        for h in &c.profile.chats {
            found.insert(
                h.id,
                Found {
                    thread: Uuid::new_v4(),
                    source: Some("first".into()),
                    name: format!("title-{}", h.id),
                    membership: true,
                    project: Some(project),
                    archived: false,
                    missing: false,
                },
            );
        }
        let mut account = c.profile.clone();
        pull(
            &c,
            &mut account,
            c.instance,
            &HashMap::from([(project, Some(project_record))]),
            &found,
        )
        .unwrap();
        for (i, h) in account.chats.iter().enumerate() {
            if (1..=2).contains(&i) {
                assert_eq!(h.name, found[&h.id].name);
                assert_eq!(h.thread, Some(found[&h.id].thread));
                assert_eq!(h.project_id, Some(project));
            } else {
                assert_eq!(h, &c.profile.chats[i]);
            }
        }
        assert!(!account.projects[0].native.contains_key(&root));
    }
    #[test]
    fn only_indexed_ids_from_the_current_agent_are_merged() {
        let id = Uuid::new_v4();
        let mut c =
            Auth::shared_fixture(Default::default(), Uuid::new_v4(), id, Uuid::new_v4()).conn;
        let pid = Uuid::new_v4();
        let foreign = Uuid::new_v4();
        let mut other = c.profile.chats[0].clone();
        other.id = foreign;
        other.instance = Uuid::new_v4();
        c.profile.chats.push(other.clone());
        c.profile.projects.push(Project {
            id: pid,
            name: "Before".into(),
            path: "/tmp/fixture".into(),
            native: Default::default(),
            pinned: false,
        });
        let mut a = c.profile.clone();
        let project = NativeProject {
            id: Uuid::new_v4(),
            name: "After".into(),
        };
        let projects = HashMap::from([
            (pid, Some(project.clone())),
            (Uuid::new_v4(), Some(project)),
        ]);
        let mut entry = Found {
            thread: Uuid::new_v4(),
            name: "changed".into(),
            source: Some("test".into()),
            missing: false,
            archived: true,
            membership: true,
            project: Some(pid),
        };
        let set = |e: &Found| {
            HashMap::from([
                (foreign, e.clone()),
                (id, e.clone()),
                (Uuid::new_v4(), e.clone()),
            ])
        };
        pull(&c, &mut a, c.instance, &projects, &set(&entry)).unwrap();
        assert_eq!(a.projects.len(), 1);
        assert_eq!(a.projects[0].name, "After");
        assert_eq!(a.chats.len(), 2);
        assert_eq!(a.chats[1], other);
        assert!(a.chats[0].archived);
        assert_eq!(a.chats[0].project_id, None);
        assert_eq!(a.chats[0].cwd, "/tmp");
        a.projects[0].path = "/tmp".into();
        pull(&c, &mut a, c.instance, &projects, &set(&entry)).unwrap();
        assert_eq!(a.chats[0].project_id, Some(pid));
        a.default_workspace = "/tmp/new".into();
        entry.project = None;
        entry.archived = false;
        pull(
            &c,
            &mut a,
            c.instance,
            &HashMap::from([(pid, None)]),
            &set(&entry),
        )
        .unwrap();
        assert!(a.projects.is_empty());
        assert!(!a.chats[0].archived);
        assert_eq!(a.chats[0].project_id, None);
        assert_eq!(a.chats[0].cwd, "/tmp");
        entry.missing = true;
        entry.source = Some("different".into());
        pull(&c, &mut a, c.instance, &HashMap::new(), &set(&entry)).unwrap();
        assert_eq!(a.chats.len(), 2);
        entry.source = Some("test".into());
        pull(&c, &mut a, c.instance, &HashMap::new(), &set(&entry)).unwrap();
        assert_eq!(a.chats, vec![other]);
    }
}

pub(crate) type Searches =
    std::sync::Arc<std::sync::Mutex<HashMap<(Uuid, Uuid), std::sync::mpsc::Sender<()>>>>;

// No caller-provided path or native ID. Resolve both membership and runtime
// under the same connection lock, then perform the bounded read outside it.
#[tauri::command]
pub async fn search_dialogue(
    state: crate::servers::Scope,
    route: Uuid,
    chats: Vec<Uuid>,
    query: String,
    offset: Option<usize>,
    ticket: Option<Uuid>,
    archived: Option<bool>,
    progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    if query.is_empty() {
        if let Some(ticket) = ticket {
            if let Some(pending) = state.searches.lock().unwrap().remove(&(route, ticket)) {
                let _ = pending.send(());
            }
        }
        return Ok(json!({}));
    }
    crate::blocking(move || {
        if query.trim().is_empty() || query.len() > 384 || chats.len() > 512 {
            return Ok(json!({}));
        }
        let (target, ids) = {
            let guard = state.session.lock().unwrap();
            let c = &guard
                .as_ref()
                .filter(|s| s.conn.device.route == route)
                .ok_or("连接已变更")?
                .conn;
            let allowed: HashMap<_, _> = c
                .profile
                .chats
                .iter()
                .filter(|h| h.structured && h.agent == Agent::Codex)
                .filter_map(|h| Some((h.id, (h.instance, h.thread?))))
                .collect();
            let Some(instance) = chats.iter().find_map(|id| allowed.get(id).map(|p| p.0)) else {
                return Ok(json!({}));
            };
            let ids: Vec<_> = chats
                .iter()
                .filter_map(|id| {
                    let (actual, thread) = allowed.get(id)?;
                    (*actual == instance).then_some((*id, *thread))
                })
                .collect();
            (c.target_for(instance)?, ids)
        };
        use std::io::Write;
        let cmd=target.command(&crate::runtime::command(&target,"search"))?;
        let payload=json!({"query":query,"ids":ids,"offset":offset.unwrap_or(0),"codex":target.codex,"archived":archived.unwrap_or(false)}).to_string();
        // The remote runtime reads one 64 KiB control line, including UUIDs.
        if payload.len() >= 65536 {return Err("搜索范围过大".into())}
        let (cancel,signal)=std::sync::mpsc::channel();
        let key=(route,ticket.unwrap_or_else(Uuid::new_v4));
        state.searches.lock().unwrap().insert(key,cancel);
        let result=crate::ssh::execute_reporting(cmd,move|mut pipe|{
            if writeln!(pipe,"{payload}").is_ok() && signal.recv_timeout(std::time::Duration::from_secs(9)).is_ok(){
                let _=writeln!(pipe,"cancel");
            }
        },9,Some(progress));
        state.searches.lock().unwrap().remove(&key);
        if state.pool.owner()!=route{return Err("连接已变更".into())}
        let raw=result?;
        serde_json::from_str(raw.lines().last().unwrap_or(""))
            .map_err(|_| "无法搜索远程消息".into())
    })
    .await
}
