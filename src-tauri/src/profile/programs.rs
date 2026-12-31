use super::{Account, Agent, Chat, Connection};
use crate::ssh::{check_path, Target};
use uuid::Uuid;

// Identity follows the resolved environment, even when the host is the default.
// The launcher is server-local. Never include a client slot, SSH alias or relay.
pub(super) const HOST: &str = "host/";
pub(super) fn scope(launcher: &str) -> String {
    if launcher.is_empty() {
        return HOST.to_owned();
    }
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use sha2::{Digest, Sha256};
    format!(
        "env-{}/",
        URL_SAFE_NO_PAD.encode(Sha256::digest(launcher.as_bytes()))
    )
}
pub(super) fn registration(kind: Agent, path: &str, launcher: &str) -> String {
    format!("{}{kind:?}:{path}", scope(launcher))
}
impl Account {
    // Before 0.39.1 an unqualified key meant "default". Resolve it once,
    // retaining the explicit host UUID, including its disabled state.
    pub(super) fn migrate_programs(&mut self, launcher: &str) {
        let prefix = scope(launcher);
        let legacy: Vec<_> = self
            .instances
            .keys()
            .filter(|key| {
                key.split_once(':').is_some_and(|(kind, path)| {
                    Agent::from_id(kind).is_some() && path.starts_with('/')
                })
            })
            .cloned()
            .collect();
        for key in legacy {
            let old = self.instances.remove(&key).unwrap();
            let id = *self
                .instances
                .entry(format!("{prefix}{key}"))
                .or_insert(old);
            if old == id {
                continue;
            }
            for h in &mut self.chats {
                if h.instance == old {
                    h.instance = id;
                }
            }
            for project in &mut self.projects {
                if let Some(native) = project.native.remove(&old) {
                    project.native.entry(id).or_insert(native);
                }
            }
            self.disabled.retain(|v| *v != old);
            crate::choices::redirect(&mut self.choices, old, id);
        }
    }
    pub fn on_host(&self, instance: Uuid) -> bool {
        self.instances
            .iter()
            .any(|(key, id)| *id == instance && key.starts_with(HOST))
    }
    pub(super) fn registered(&self, prefix: &str, disabled: bool) -> Vec<(&str, &str)> {
        self.instances
            .iter()
            .filter(|(_, id)| self.disabled.contains(id) == disabled)
            .filter_map(|(label, _)| label.strip_prefix(prefix)?.split_once(':'))
            .collect()
    }
    pub fn programs(&self) -> impl Iterator<Item = (Uuid, Agent, &str)> {
        self.entries().map(|(_, id, k, p)| (id, k, p))
    }
    fn entries(&self) -> impl Iterator<Item = (&str, Uuid, Agent, &str)> {
        self.instances
            .iter()
            .filter(|(_, id)| !self.disabled.contains(id))
            .filter_map(|(label, id)| {
                let (environment, spec) = label.split_once('/')?;
                let (kind, path) = spec.split_once(':')?;
                if !path.starts_with('/') || check_path(path).is_err() || id.is_nil() {
                    return None;
                }
                Some((environment, *id, Agent::from_id(kind)?, path))
            })
    }
}
impl Connection {
    // "native" means the alternate host channel, which only exists with a launcher.
    pub fn native_channel(&self, id: Uuid) -> bool {
        !self.runtime_launcher.is_empty() && self.profile.on_host(id)
    }
    pub fn programs(&self) -> impl Iterator<Item = (Uuid, Agent, &str)> {
        let scope = scope(&self.runtime_launcher);
        (!self.instance.is_nil() && !self.profile.disabled.contains(&self.instance))
            .then_some((self.instance, self.agent, self.target.codex.as_str()))
            .into_iter()
            .chain(
                self.profile
                    .entries()
                    .filter(move |(env, id, _, _)| {
                        *id != self.instance
                            && !self.unavailable.contains(id)
                            && (*env == "host" || *env == scope.trim_end_matches('/'))
                    })
                    .map(|(_, id, k, p)| (id, k, p)),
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
        self.programs()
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
                p.managed && p.native == self.native_channel(id) && p.kind == kind && p.path == path
            })
        })
    }
    pub fn same_environment(&self, a: Uuid, b: Uuid) -> bool {
        if self.native_channel(a) != self.native_channel(b) {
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
        let mut target = self.environment(self.native_channel(id))?;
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
        self.prepare_home(&target, self.native_channel(id))?;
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
        let current = scope(&self.runtime_launcher);
        account
            .instances
            .retain(|key, _| key.starts_with(HOST) || key.starts_with(&current));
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
