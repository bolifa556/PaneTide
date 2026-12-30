//! Device choices live in this machine's app data. They never travel with
//! profile.json, remote tool requests, or the SSH agent environment.
use super::{
    catalog::{Options, Plugin},
    Capabilities, Connection, Uuid,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub(super) const VERSION: &str = env!("CARGO_PKG_VERSION");

fn compatible_version(version: &str) -> bool {
    // 0.8.0 was the last separate built-in package revision. A future
    // installation must never be silently downgraded by an older app.
    fn numbers(v: &str) -> Option<[u32; 3]> {
        let mut parts = v.split('.');
        let v = [
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        ];
        parts.next().is_none().then_some(v)
    }
    version == "0.8.0"
        || version == VERSION
        || matches!((numbers(version),numbers(VERSION)),(Some(old),Some(current)) if old >= [0,25,0] && old < current)
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Component {
    // An install that still needs native confirmation can resume across launches.
    // It must not grant access or appear in a remote catalogue.
    #[serde(default)]
    pub pending: bool,
    pub version: String,
    pub commands: String,
    pub options: Options,
}
impl Component {
    pub fn new(kind: Plugin) -> Self {
        Self {
            pending: false,
            version: VERSION.into(),
            commands: kind.manifest().into(),
            options: Options::defaults(kind),
        }
    }
    pub fn verified(&self, kind: Plugin) -> bool {
        !self.pending && self.intact(kind)
    }
    pub fn intact(&self, kind: Plugin) -> bool {
        self.version == VERSION && self.commands == kind.manifest()
    }
}
#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Preferences {
    pub packages: BTreeMap<Plugin, Component>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginState {
    #[serde(flatten)]
    pub active: Capabilities,
    pub link: bool,

    pub version: &'static str,
    pub outdated: Vec<Plugin>,
    pub preparing: BTreeMap<Plugin, Options>,
    pub sync_pending: bool,
    pub browser_fault: Option<String>,
}

impl Preferences {
    pub fn plugins(&self) -> Vec<String> {
        self.packages
            .iter()
            .filter(|(kind, data)| data.verified(**kind))
            .map(|(kind, _)| kind.name().to_owned())
            .collect()
    }
    pub fn state(&self, online: bool) -> PluginState {
        let mut installed = BTreeMap::new();
        let mut outdated = vec![];
        for (kind, data) in &self.packages {
            if data.verified(*kind) {
                installed.insert(*kind, data.options.clone());
            } else if !data.intact(*kind) {
                outdated.push(*kind)
            }
        }
        PluginState {
            version: VERSION,
            outdated,
            preparing: BTreeMap::new(),
            sync_pending: false,
            browser_fault: None,
            link: !installed.is_empty(),

            active: Capabilities { online, installed },
        }
    }
}

// Session routes change after each login. Permission grants intentionally
// follow the persistent local device, the remote account and the SSH target.
pub(super) fn file(data: &Path, c: &Connection) -> PathBuf {
    scope(data, &c.device, &c.profile.account, &c.target, &c.host_home)
}
pub(super) fn scope(
    data: &Path,
    d: &crate::profile::Device,
    account: &str,
    t: &crate::ssh::Target,
    home: &str,
) -> PathBuf {
    let scope = serde_json::json!([
        d.id,
        account,
        t.host,
        t.port,
        t.user,
        d.workspace,
        t.launcher,
        home
    ]);
    let key: String = Sha256::digest(scope.to_string().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    data.join("plugins-v2").join(key)
}

fn component_file(dir: &Path, kind: Plugin) -> PathBuf {
    dir.join(format!("{}.json", kind.name()))
}
pub(super) fn load(dir: &Path) -> Result<Preferences, String> {
    read(dir, false)
}

// Only the package manager writes upgrades, under its installation lock.
// SSH readers can resolve the same permission snapshot without any disk writes.
pub(super) fn read(dir: &Path, refresh: bool) -> Result<Preferences, String> {
    // A legacy .json grant for WebKit or a file picker must never confer
    // authority over a local shell, a logged-in browser or Accessibility.
    let mut prefs = Preferences::default();
    if dir.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
        return Err("插件目录无效".into());
    }
    for kind in Plugin::ALL {
        let path = component_file(dir, kind);
        let mut component = match path.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(info) if info.is_file() && info.len() < 65536 => {
                fs::read(path).ok().and_then(|bytes| {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if info.uid() != unsafe { libc::geteuid() } || info.mode() & 0o022 != 0 {
                            return None;
                        }
                    }
                    let c: Component = serde_json::from_slice(&bytes).ok()?;
                    if !compatible_version(&c.version)
                        || c.commands != kind.manifest()
                        || crate::local_tools::validate_options(kind, &c.options).is_err()
                    {
                        return None;
                    }
                    Some(c)
                })
            }
            _ => None,
        };
        let upgrade = component.as_mut().is_some_and(|c| {
            if c.version == VERSION {
                return false;
            }
            c.version = VERSION.into();
            true
        });
        // A damaged file is visible for removal but never confers any permissions.
        prefs.packages.insert(
            kind,
            component.unwrap_or_else(|| Component {
                pending: false,
                version: String::new(),
                commands: String::new(),
                options: Options::defaults(kind),
            }),
        );
        if refresh && upgrade {
            save(dir, kind, &prefs)?;
        }
    }
    Ok(prefs)
}

pub(super) fn save(dir: &Path, kind: Plugin, prefs: &Preferences) -> Result<(), String> {
    let path = component_file(dir, kind);
    if dir.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
        return Err("插件目录无效".into());
    }
    let Some(data) = prefs.packages.get(&kind) else {
        match fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err("无法卸载插件".into()),
            _ => {}
        }
        let _ = fs::remove_dir(dir);
        return Ok(());
    };
    let bytes = serde_json::to_vec(data).map_err(|_| "无法写入组件")?;
    if bytes.len() >= 65536 {
        return Err("配置过大，请减少授权条目".into());
    }
    let save = || -> std::io::Result<()> {
        let parent = path.parent().expect("plugin directory");
        fs::create_dir_all(parent)?;
        if !parent.symlink_metadata()?.is_dir() {
            return Err(std::io::Error::other("invalid directory"));
        }
        let tmp = parent.join(format!(".{}.tmp", Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut f = options.open(&tmp)?;
        let result = (|| {
            f.write_all(&bytes)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&tmp, path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    };
    save().map_err(|e| format!("无法保存本机插件设置 · {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn a_known_manifest_updates_once_without_expanding_any_permission() {
        use std::os::unix::fs::MetadataExt;
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let mut prefs = Preferences::default();
        let mut old = Component::new(Plugin::Terminal);
        old.version = "0.8.0".into();
        old.options.terminal_enabled = true;
        old.options.terminal_policy = super::super::policy::Mode::Ask;
        prefs.packages.insert(Plugin::Terminal, old.clone());
        let path = component_file(&root, Plugin::Terminal);
        save(&root, Plugin::Terminal, &prefs).unwrap();
        let before = fs::metadata(&path).unwrap().ino();
        assert_eq!(load(&root).unwrap().plugins(), ["terminal"]);
        assert_eq!(before, fs::metadata(&path).unwrap().ino());
        let upgraded = read(&root, true).unwrap();
        assert_eq!(upgraded.plugins(), ["terminal"]);
        assert_eq!(upgraded.packages[&Plugin::Terminal].options, old.options);
        let after = fs::metadata(&path).unwrap().ino();
        assert_ne!(after, before);
        read(&root, true).unwrap();
        assert_eq!(after, fs::metadata(&path).unwrap().ino());
        for kind in [Plugin::Browser, Plugin::Desktop] {
            assert!(!component_file(&root, kind).exists());
        }
        for version in ["0.1.0", "99.3.0", "0.25.0-unknown", ""] {
            old.version = version.into();
            prefs.packages.insert(Plugin::Terminal, old.clone());
            save(&root, Plugin::Terminal, &prefs).unwrap();
            let content = fs::read(&path).unwrap();
            assert!(read(&root, true).unwrap().plugins().is_empty());
            assert_eq!(fs::read(&path).unwrap(), content);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn real_install_verify_revoke_and_legacy_isolation() {
        let temp = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let dir = temp.join("example");
        fs::create_dir_all(&dir).unwrap();
        let path = temp.join("local");
        fs::write(
            path.with_extension("json"),
            br#"{"link":true,"files":true,"browser":true}"#,
        )
        .unwrap();
        let mut prefs = load(&path).unwrap();
        assert!(prefs.plugins().is_empty());
        prefs
            .packages
            .insert(Plugin::Terminal, Component::new(Plugin::Terminal));
        save(&path, Plugin::Terminal, &prefs).unwrap();
        let file = component_file(&path, Plugin::Terminal);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        let damaged = component_file(&path, Plugin::Browser);
        fs::write(&damaged, b"{").unwrap();
        let isolated = load(&path).unwrap();
        assert_eq!(isolated.plugins(), ["terminal"]);
        assert_eq!(isolated.state(true).outdated, [Plugin::Browser]);
        save(&path, Plugin::Browser, &prefs).unwrap();
        let mut restored = load(&path).unwrap();
        assert_eq!(restored.plugins(), ["terminal"]);
        restored
            .packages
            .get_mut(&Plugin::Terminal)
            .unwrap()
            .commands
            .push_str("unknown");
        save(&path, Plugin::Terminal, &restored).unwrap();
        assert!(load(&path).unwrap().plugins().is_empty());
        assert_eq!(
            load(&path).unwrap().state(true).outdated,
            [Plugin::Terminal]
        );
        restored.packages.clear();
        save(&path, Plugin::Terminal, &restored).unwrap();
        assert!(!file.exists() && !path.exists());
        fs::remove_dir_all(temp).unwrap();
    }
}
