use super::{Account, Agent, Chat, Connection};
use crate::ssh::{check_path, Target};
use uuid::Uuid;

// The default environment keeps its original keys. The alternate environment
// is explicit even when the executable has the very same absolute path.
// Never infer an execution target from a path, display name or current chat.
pub(super) const HOST: &str = "host/";
pub(super) fn registration(kind: Agent, path: &str, native: bool) -> String {
    format!("{}{kind:?}:{path}", if native { HOST } else { "" })
}
impl Account {
    pub fn on_host(&self, instance: Uuid) -> bool {
        self.instances
            .iter()
            .any(|(key, id)| *id == instance && key.starts_with(HOST))
    }
    pub(super) fn registered(&self, native: bool) -> Vec<(&str, &str)> {
        self.instances
            .iter()
            .filter(|(label, id)| !self.disabled.contains(id) && label.starts_with(HOST) == native)
            .filter_map(|(label, _)| label.trim_start_matches(HOST).split_once(':'))
            .collect()
    }
    pub fn programs(&self) -> impl Iterator<Item = (Uuid, Agent, &str)> {
        self.instances
            .iter()
            .filter(|(_, id)| !self.disabled.contains(id))
            .filter_map(|(label, id)| {
                let (kind, path) = label.strip_prefix(HOST).unwrap_or(label).split_once(':')?;
                if !path.starts_with('/') || check_path(path).is_err() || id.is_nil() {
                    return None;
                }
                let agent = Agent::from_id(kind)?;
                Some((*id, agent, path))
            })
    }
}
impl Connection {
    pub fn programs(&self) -> impl Iterator<Item = (Uuid, Agent, &str)> {
        (!self.instance.is_nil() && !self.profile.disabled.contains(&self.instance))
            .then_some((self.instance, self.agent, self.target.codex.as_str()))
            .into_iter()
            .chain(
                self.profile
                    .programs()
                    .filter(|(id, _, _)| *id != self.instance && !self.unavailable.contains(id)),
            )
    }
    pub fn codex_ids(&self, origin: Uuid) -> std::collections::HashSet<Uuid> {
        self.programs()
            .filter_map(|(id, k, _)| {
                (k == Agent::Codex && self.same_environment(id, origin)).then_some(id)
            })
            .collect()
    }
    // One SSH owner can host many programs. A chat may name a registered UUID,
    // never send the executable to use for launching or deleting a conversation.
    pub fn program(&self, id: Uuid) -> Result<(Agent, &str), String> {
        if id.is_nil() || self.unavailable.contains(&id) {
            return Err("原 Agent 暂不可用，请在设备管理中检查运行环境".into());
        }
        if id == self.instance && !self.profile.disabled.contains(&id) {
            return Ok((self.agent, &self.target.codex));
        }
        self.profile
            .programs()
            .find(|(key, _, _)| *key == id)
            .map(|(_, kind, path)| (kind, path))
            .ok_or_else(|| "此 Agent 已移除，或不属于当前服务器".into())
    }
    pub fn chat(&self, id: Uuid) -> Result<&Chat, String> {
        let item = self
            .profile
            .chats
            .iter()
            .find(|chat| chat.id == id)
            .ok_or("对话已移除或不属于此账号")?;
        if self.program(item.instance)?.0 != item.agent {
            return Err("会话与程序类型不一致".into());
        }
        Ok(item)
    }
    pub fn is_published(&self, id: Uuid) -> bool {
        self.program(id).is_ok_and(|(kind, path)| {
            self.public_agents.iter().any(|p| {
                p.managed
                    && p.native == self.profile.on_host(id)
                    && p.kind == kind
                    && p.path == path
            })
        })
    }
    pub fn same_environment(&self, a: Uuid, b: Uuid) -> bool {
        if self.profile.on_host(a) != self.profile.on_host(b) {
            return false;
        }
        if self.is_published(a) || self.is_published(b) {
            return a == b;
        }
        true
    }
    pub fn environment(&self, native: bool) -> Result<Target, String> {
        let mut t = self.target.clone();
        t.launcher.clone_from(&self.runtime_launcher);
        t.runtime = crate::ssh::RuntimeKind::detect(&t.launcher, &self.host_home);
        if native {
            t = t.host_runtime()?;
        }
        Ok(t)
    }
    pub fn target_for(&self, id: Uuid) -> Result<Target, String> {
        let mut target = self.environment(self.profile.on_host(id))?;
        target.codex = self.program(id)?.1.to_owned();
        Ok(target)
    }
    pub(crate) fn prepare_home(&self, target: &Target, native: bool) -> Result<(), String> {
        if let Some((other, state)) = &self.secondary {
            if *other == native {
                let mut ready = state.lock().unwrap();
                if !*ready {
                    crate::runtime::ensure(target, &self.profile.account, false)?;
                    *ready = true;
                }
            }
        }
        Ok(())
    }
    pub(crate) fn prepared_target(&self, id: Uuid) -> Result<Target, String> {
        let target = self.target_for(id)?;
        self.prepare_home(&target, self.profile.on_host(id))?;
        Ok(target)
    }
    pub fn select_program(&mut self, id: Uuid) -> Result<(), String> {
        let kind = self.program(id)?.0;
        if id != self.instance {
            self.target = self.prepared_target(id)?;
            self.instance = id;
            self.agent = kind;
            self.catalog = None;
            self.codex_version.clear();
            self.signed_out = false;
        }
        Ok(())
    }
    pub(super) fn limit_chats(&self, account: &mut Account) {
        let mut allowed: std::collections::HashMap<_, _> =
            account.programs().map(|(id, k, _)| (id, k)).collect();
        if !account.disabled.contains(&self.instance) {
            allowed.insert(self.instance, self.agent);
        }
        account
            .chats
            .retain(|h| allowed.get(&h.instance) == Some(&h.agent))
    }
}
