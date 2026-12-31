//! Only selection values travel between installations. No executable paths or credentials.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
pub type Choices = BTreeMap<String, Choice>;
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Choice {
    at: u64,
    author: uuid::Uuid,
    pub program: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    settings: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    fields: BTreeMap<String, String>,
}
pub(crate) fn redirect(rows: &mut Choices, old: uuid::Uuid, id: uuid::Uuid) {
    let from = format!("ssh:{old}");
    let to = format!("ssh:{id}");
    for row in rows.values_mut() {
        if row.program == from {
            row.program.clone_from(&to);
            // Supersede copies of the same selection still cached on a peer.
            row.at = row.at.saturating_add(1)
        }
    }
    if let Some(value) = rows.remove(&format!("agent:{from}")) {
        rows.entry(format!("agent:{to}"))
            .and_modify(|prev| {
                if *prev < value {
                    *prev = value.clone()
                }
            })
            .or_insert(value);
    }
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.:".contains(&c))
}
pub fn merge(dst: &mut Choices, src: &Choices) -> Result<bool, String> {
    let mut changed = false;
    let limit = crate::profile::now() + 300_000;
    for (key, row) in src {
        let prefs = key.strip_prefix("agent:") == Some(&row.program[..]);
        if key.len() > 270
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-.:".contains(&c))
            || !(prefs || key == "default" || key.starts_with("project:"))
            || row.at == 0
            || row.at > limit
            || !(row.program.is_empty() && key == "default"
                || valid(&row.program)
                    && (row.program.starts_with("ssh:") || row.program.starts_with("device:")))
            || !prefs && (!row.fields.is_empty() || !row.settings.is_empty())
            || serde_json::to_vec(row).unwrap().len() > 48 * 1024
            || row.fields.len() > 32
            || row.settings.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "model" | "mode" | "effort" | "access" | "speed" | "tier"
                )
            })
            || row
                .fields
                .iter()
                .chain(&row.settings)
                .any(|(k, v)| !valid(k) || v.len() > 512 || v.chars().any(char::is_control))
        {
            return Err("对话配置无效".into());
        }
        if dst.get(key).is_none_or(|old| row > old) {
            dst.insert(key.clone(), row.clone());
            changed = true;
        }
    }
    if changed && (dst.len() > 2048 || serde_json::to_vec(dst).unwrap().len() > 512 * 1024) {
        return Err("对话配置过大".into());
    }
    Ok(changed)
}
#[test]
fn merged_order_and_field_filter() {
    let make = |at| {
        serde_json::from_value::<Choices>(
            serde_json::json!({"default":{"program":"ssh:a","at":at,"author":uuid::Uuid::nil()}}),
        )
        .unwrap()
    };
    let mut dst = make(2);
    assert!(!merge(&mut dst, &make(1)).unwrap());
    assert!(merge(&mut dst, &make(3)).unwrap());
    assert_eq!(dst, make(3));
    let mut bad = make(4);
    bad.get_mut("default").unwrap().program = "/private/path".into();
    assert!(merge(&mut dst, &bad).is_err());
}
