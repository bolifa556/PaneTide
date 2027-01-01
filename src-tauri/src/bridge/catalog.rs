//! The installed command catalog drives both discovery and dispatch. The host
//! never sends code, executable paths or approval rules to the device.
use super::{Call, Capabilities};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Plugin {
    Terminal,
    Browser,
    Desktop,
}

impl Plugin {
    pub const ALL: [Plugin; 3] = [Self::Terminal, Self::Browser, Self::Desktop];
    pub fn name(self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Browser => "browser",
            Self::Desktop => "desktop",
        }
    }
    pub fn manifest(self) -> &'static str {
        match self {
            Self::Terminal => include_str!("../plugins/terminal.txt"),
            Self::Browser => include_str!("../plugins/browser.txt"),
            Self::Desktop => include_str!("../plugins/desktop.txt"),
        }
    }
    pub fn command(self, op: &str) -> Option<&'static str> {
        self.manifest()
            .lines()
            .find(|line| !line.starts_with('#') && line.split_ascii_whitespace().next() == Some(op))
    }
    pub fn from_op(op: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.command(op).is_some())
    }
    pub fn parse(name: &str) -> Result<Self, String> {
        Self::ALL
            .into_iter()
            .find(|p| p.name() == name)
            .ok_or("未知插件".into())
    }
}

#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    #[default]
    Ask,
    Read,
    Control,
    Block,
}

#[derive(Default, Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    pub terminal_policy: super::policy::Mode,
    pub browser: String,
    pub browsers: std::collections::BTreeSet<String>,
    #[serde(alias = "sshEnabled")]
    pub terminal_enabled: bool,
    pub foreground: bool,
    pub capture: bool,
    pub sites: BTreeMap<String, Access>,
    pub apps: BTreeMap<String, Access>,
}
impl Options {
    pub fn defaults(_plugin: Plugin) -> Self {
        Self::default()
    }
}

pub(crate) fn validate(call: &Call) -> Result<Option<Plugin>, String> {
    let op = call.tool.as_str();
    let args = call.args.as_object().ok_or("参数必须是对象")?;
    let plugin = Plugin::from_op(op);
    let line = match op {
        "terminal_connect" => "terminal_connect mode ?command ?cwd",
        "help" => "help ?plugin",
        "devices" | "device_info" => op,
        _ => plugin
            .and_then(|p| p.command(op))
            .ok_or("未知操作，请查询 help")?,
    };
    let fields = || line.split_ascii_whitespace().skip(1);
    if fields().any(|f| !f.starts_with('?') && !args.contains_key(f))
        || args.iter().any(|(key, value)| {
            !(matches!(plugin, Some(Plugin::Browser | Plugin::Desktop))
                && key == "_ptTitle"
                && value.as_str().is_some_and(|s| s.chars().count() <= 60))
                && !(plugin == Some(Plugin::Browser) && key == "browser")
                && !fields().any(|f| f.trim_start_matches('?') == key)
                || !value.as_str().is_some_and(|s| {
                    s.len() <= 32_768
                        && !s.chars().any(|c| {
                            (c.is_control() && !matches!(c, '\n' | '\t'))
                                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                        })
                })
        })
    {
        return Err(format!("参数错误，使用 {line}，值均为字符串"));
    }
    Ok(plugin)
}

pub(super) fn available(caps: &Capabilities) -> Vec<Plugin> {
    caps.installed
        .iter()
        .filter_map(|(&p, opts)| (p != Plugin::Terminal || opts.terminal_enabled).then_some(p))
        .collect()
}
pub(super) fn help(caps: &Capabilities, call: &Call) -> Result<String, String> {
    let installed = available(caps);
    if let Some(name) = call.args["plugin"].as_str() {
        let p = Plugin::parse(name)?;
        if !installed.contains(&p) {
            return Err("目标设备未提供此插件".into());
        }
        if p == Plugin::Terminal {
            return Ok("pt list [--json]\npt chat ID [KEYWORD] [--tools] [--last N] [--before N | --turn N | --cursor CURSOR]\npt chat ID --meta\npt chat ID --send MESSAGE [--request UUID]\npt chat ID --wait [--request UUID [--after CURSOR]] [--also ID] [--timeout 0..120]\npt [@NAME] [COMMAND]\npt cp [-r] [@NAME:]SOURCE [@NAME:]DEST\n@workspace: selects the project's directory. Existing files are never overwritten.".into());
        }
        return Ok(p.manifest().trim().to_owned());
    }
    let shell = if installed.contains(&Plugin::Terminal) {
        "[@NAME] [COMMAND] | "
    } else {
        ""
    };
    let names = installed
        .iter()
        .map(|p| p.name())
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!(
        "pt list [--json] | pt chat ID [KEYWORD] [--tools] | pt chat ID --meta | pt chat ID --send MESSAGE | pt chat ID --wait [--timeout 0..120] | pt cp [-r] [@NAME:]SOURCE [@NAME:]DEST | pt {shell}pt [@NAME] <plugin> help. Available: {}.",
        if names.is_empty() { "none" } else { &names }
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn call(tool: &str, args: serde_json::Value) -> Call {
        Call {
            chat_id: uuid::Uuid::new_v4(),
            tool: tool.into(),
            args,
        }
    }
    #[test]
    fn closed_catalog() {
        for (op, args) in [
            ("files_read", json!({"path":"secret"})),
            ("terminal_connect", json!({"command":"ls"})),
            ("browser_click", json!({"ref":"@1","more":true})),
            ("help", json!({"plugin":"x\u{202e}"})),
            ("desktop_open", json!({"app":4})),
            ("browser_", json!({})),
        ] {
            assert!(validate(&call(op, args)).is_err());
        }
        for p in Plugin::ALL {
            for line in p.manifest().lines().filter(|l| !l.starts_with('#')) {
                let mut parts = line.split_ascii_whitespace();
                let op = parts.next().unwrap();
                let fields = parts
                    .filter(|f| !f.starts_with('?'))
                    .map(|k| (k.to_owned(), json!("a")))
                    .collect();
                assert_eq!(
                    validate(&call(op, serde_json::Value::Object(fields))).unwrap(),
                    Some(p)
                );
            }
        }
    }
    #[test]
    fn discovery_is_live_and_peer_specific() {
        let mut c = Capabilities::default();
        let q = call("help", json!({}));
        assert!(help(&c, &q).unwrap().ends_with("none."));
        c.installed.insert(
            Plugin::Desktop,
            Options {
                ..Options::default()
            },
        );
        c.installed.insert(Plugin::Browser, Options::default());
        assert!(help(&c, &q).unwrap().contains("browser"));
        c.installed.insert(
            Plugin::Terminal,
            Options {
                terminal_enabled: true,
                ..Default::default()
            },
        );
        assert!(help(&c, &q).unwrap().contains("[COMMAND]"));
        let q = call("help", json!({"plugin":"browser"}));
        assert!(help(&c, &q).is_ok());
        assert!(help(&c, &q).unwrap().contains("browser_read"));
        c.installed.remove(&Plugin::Browser);
        assert!(help(&c, &q).is_err());
    }
}
