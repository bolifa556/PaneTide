// Device-only projects and bindings are tiny, versioned references. A deletion
// supersedes all edits of that project UUID, including edits from offline devices.
use super::*;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Record {
    at: u64,
    author: Uuid,
    data: Option<Item>,
}
impl Record {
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
    if (!project && Uuid::parse_str(id).is_err())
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
            Item::Binding { project: p } if !project && valid_project(p) => {}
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
        let msg = stream::Message::Reference { id, item };
        for peer in cfg.members {
            if Some(peer.as_str()) != except {
                if let Some(l) = self.best(&peer) {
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
