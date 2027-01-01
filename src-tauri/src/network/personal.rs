// Device-only projects and bindings are tiny, versioned references. A deletion
// supersedes all edits of that project UUID, including edits from offline devices.
use super::*;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Record {
    at: u64,
    author: Uuid,
    data: Option<Item>,
}
// Only display/identity fields from a verified SSH connection may cross this
// boundary. In particular this is not an SSH Target and cannot authorize a login.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Registration {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub alias: String,
    pub account: String,
    pub directory: String,
    pub programs: BTreeMap<Uuid, String>,
}
impl Registration {
    pub fn id(&self) -> String {
        format!(
            "server:{}",
            json!([
                self.account,
                "ssh",
                self.host.to_lowercase(),
                self.port,
                self.user
            ])
        )
    }
    fn valid(&self, s: &station::Settings) -> bool {
        s.username.as_ref() == Some(&self.account)
            && crate::ssh::safe_host(&self.host)
            && self.port != 0
            && !self.user.is_empty()
            && self.user.len() <= 128
            && !self.user.starts_with('-')
            && self
                .user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-$".contains(&b))
            && self.alias.len() <= 256
            && self.directory.len() <= 4096
            && !self
                .alias
                .chars()
                .chain(self.directory.chars())
                .any(char::is_control)
            && self.programs.len() <= 128
            && self
                .programs
                .iter()
                .all(|(id, kind)| !id.is_nil() && station::PROGRAMS.iter().any(|(k, _)| *k == kind))
    }
}
impl Record {
    pub(super) fn server(&self) -> Option<&Registration> {
        if let Some(Item::Server { server }) = &self.data {
            Some(server)
        } else {
            None
        }
    }

    pub(crate) fn path_on(&self, id: &str) -> Option<&str> {
        match &self.data {
            Some(Item::Project { device, path, .. }) if device.to_string() == id => Some(path),
            _ => None,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum Item {
    Server {
        server: Registration,
    },
    Project {
        device: Uuid,
        path: String,
        name: String,
        #[serde(default)]
        pinned: bool,
    },
    Binding {
        project: String,
    },
}
fn valid_project(id: &str) -> bool {
    id.strip_prefix("local-")
        .is_some_and(|s| Uuid::parse_str(s).is_ok())
}
pub(crate) fn merge(s: &mut station::Settings, id: &str, next: &Record) -> Result<bool, String> {
    let project = valid_project(id);
    let server = id.starts_with("server:") && id.len() <= 1024;
    if (!project && !server && Uuid::parse_str(id).is_err())
        || next.at > profile::now() + 300000
        || next.at == 0
    {
        return Err("无效的项目变更".into());
    }
    if let Some(data) = &next.data {
        match data {
            Item::Project { path, name, .. }
                if project
                    && crate::platform::absolute(path)
                    && path.len() <= 2048
                    && !name.trim().is_empty()
                    && name.len() <= 512
                    && !path.chars().chain(name.chars()).any(char::is_control) => {}
            Item::Binding { project: p } if !project && !server && valid_project(p) => {}
            Item::Server { server: row } if server && row.valid(s) && row.id() == id => {}
            _ => return Err("无效的项目引用".into()),
        }
    }
    if let Some(old) = s.references.get(id) {
        if let (
            Some(Item::Project { device, path, .. }),
            Some(Item::Project {
                device: new_device,
                path: new_path,
                ..
            }),
        ) = (&old.data, &next.data)
        {
            if device != new_device || path != new_path {
                return Err("项目工作区已固定，请新建项目".into());
            }
        }
        if project && old.data.is_none() && next.data.is_some() {
            return Ok(false);
        }
        if !(project && old.data.is_some() && next.data.is_none())
            && (old.at, old.data.is_none(), old.author)
                >= (next.at, next.data.is_none(), next.author)
        {
            return Ok(false);
        }
    } else if s.references.len() >= 16384 {
        return Err("项目索引已满".into());
    }
    Arc::make_mut(&mut s.references).insert(id.into(), next.clone());
    Ok(true)
}
impl Node {
    pub(super) fn record_server(&self, c: &profile::Connection) -> Result<(), String> {
        let cfg = self.station.config();
        if cfg.username.as_ref() != Some(&c.profile.account) {
            return Ok(());
        }
        let mut row = Registration {
            account: c.profile.account.clone(),
            host: c.target.host.clone(),
            port: c.target.port,
            user: c.workspace.clone(),
            alias: c.target.alias.clone(),
            directory: c.profile.default_workspace.clone(),
            programs: c
                .programs()
                .filter_map(|(id, agent, _)| {
                    let kind = json!(agent);
                    station::PROGRAMS
                        .iter()
                        .find(|(k, _)| *k == kind)
                        .map(|(k, _)| (id, k.to_string()))
                })
                .collect(),
        };
        let key = row.id();
        if let Some(prev) = cfg.references.get(&key).and_then(Record::server) {
            if !prev.alias.is_empty() {
                row.alias.clone_from(&prev.alias)
            }
            if prev == &row {
                return Ok(());
            }
        }
        self.personal_change(key, Some(Item::Server { server: row }))
    }
    pub(crate) fn rename_server(&self, id: String, alias: String) -> Result<(), String> {
        let mut server = self
            .station
            .config()
            .references
            .get(&id)
            .and_then(Record::server)
            .ok_or("服务器未登记")?
            .clone();
        server.alias = alias;
        self.personal_change(id, Some(Item::Server { server }))?;
        self.changed();
        Ok(())
    }
    pub fn personal_change(&self, id: String, data: Option<Item>) -> Result<(), String> {
        let author = Uuid::parse_str(&self.station.id).map_err(|_| "设备标识无效")?;
        let mut next = Record {
            at: profile::now(),
            author,
            data,
        };
        self.station.update(|s| {
            if let Some(prev) = s.references.get(&id) {
                next.at = next.at.max(prev.at + 1)
            }
            if !merge(s, &id, &next)? {
                return Err("项目已删除".into());
            }
            Ok(())
        })?;
        self.replicate(id, next, None);
        Ok(())
    }
    fn replicate(&self, id: String, item: Record, except: Option<&str>) {
        let cfg = self.station.config();
        let server = id.starts_with("server:");
        let msg = stream::Message::Reference { id, item };
        for peer in cfg.members {
            if Some(peer.as_str()) != except {
                if let Some(l) = self.best(&peer) {
                    if server && !l.server_directory {
                        continue;
                    }
                    let _ = l.send(&msg);
                }
            }
        }
    }
    pub(super) fn receive_reference(
        &self,
        link: &Link,
        id: String,
        item: Record,
    ) -> Result<(), String> {
        let mut changed = false;
        self.station.update(|s| {
            if s.members.contains(&link.peer) {
                changed = merge(s, &id, &item)?
            }
            Ok(())
        })?;
        if changed {
            self.replicate(id, item, Some(&link.peer));
            self.changed()
        }
        Ok(())
    }
    pub(super) fn sync_references(&self, link: &Link) {
        let s = self.station.config();
        if !s.members.contains(&link.peer) {
            return;
        }
        let path = link.clone();
        tokio::spawn(async move {
            for (id, item) in s.references.iter() {
                if id.starts_with("server:") && !path.server_directory {
                    continue;
                }
                let msg = stream::Message::Reference {
                    id: id.clone(),
                    item: item.clone(),
                };
                if path.enqueue(&msg).await.is_err() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_project_edits_cannot_revive_a_deletion() {
        let mut s = station::Settings::default();
        let id = format!("local-{}", Uuid::new_v4());
        let mut item = Record {
            at: 10,
            author: Uuid::new_v4(),
            data: Some(Item::Project {
                device: Uuid::new_v4(),
                name: "project".into(),
                path: "/home/test/project".into(),
                pinned: false,
            }),
        };
        assert!(merge(&mut s, &id, &item).unwrap());
        let mut moved = item.clone();
        moved.at += 1;
        if let Some(Item::Project { path, .. }) = &mut moved.data {
            *path = "/other".into();
        }
        assert!(merge(&mut s, &id, &moved).is_err());
        assert!(merge(
            &mut s,
            &id,
            &Record {
                at: 11,
                data: None,
                ..item.clone()
            }
        )
        .unwrap());
        item.at = 20;
        assert!(!merge(&mut s, &id, &item).unwrap());
        assert!(merge(&mut s, "invalid", &item).is_err());
    }
}
