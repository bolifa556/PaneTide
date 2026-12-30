//! Optional session-only PTYs. The host only needs an SSH shell and an
//! executable. No profile, tmux control bytes, persistent helper or bridge.
use crate::{
    blocking,
    servers::Scope,
    ssh::{check_path, quote, Target},
};
use serde_json::{json, Value};

#[derive(serde::Deserialize)]
pub struct Options {
    root: String,
    kind: String,
    path: Option<String>,
}
fn label(kind: &str) -> Option<&'static str> {
    if kind == "custom" {
        return Some("其他 CLI");
    }
    crate::profile::PROGRAMS
        .iter()
        .find_map(|(k, name)| (*k == kind).then_some(*name))
}
fn absolute(s: &str) -> Result<(), String> {
    check_path(s)?;
    if !s.starts_with('/') {
        return Err("请填写绝对路径".into());
    }
    Ok(())
}

fn script(o: &Options) -> Result<String, String> {
    let root = if o.root == "auto" {
        "\"$HOME\"".into()
    } else {
        absolute(&o.root)?;
        quote(&o.root)
    };
    let mut cmd = format!(
        r#"cd {root} || exit 1
printf '\nPANETIDE\t%s\t%s\n' "$(id -un)" "$(pwd -P)"
PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.opencode/bin"
"#
    );
    if let Some(path) = &o.path {
        absolute(path)?;
        if label(&o.kind).is_none() {
            return Err("未知程序类型".into());
        }
        cmd.push_str(&format!(
            "p={}\n[ -f \"$p\" ] && [ -x \"$p\" ] || exit 1\nprintf '{}\\t%s\\n' \"$p\"\n",
            quote(path),
            o.kind
        ));
    }
    cmd.push_str("exit 0");
    Ok(cmd)
}
fn probe(target: &Target, options: &Options) -> Result<Value, String> {
    let reply = target.run(&script(options)?, vec![])?;
    let (_, payload) = reply.rsplit_once("PANETIDE\t").ok_or("无法读取 SSH 用户")?;
    let mut lines = payload.lines();
    let (user, root) = lines
        .next()
        .and_then(|s| s.split_once('\t'))
        .ok_or("无法读取工作目录")?;
    absolute(root)?;
    let mut agents = vec![];
    for line in lines {
        if let Some((kind, path)) = line.split_once('\t') {
            if let Some(name) = label(kind) {
                absolute(path)?;
                agents.push(json!({"kind":kind,"name":name,"path":path,"version":"","problem":""}));
            }
        }
    }
    Ok(json!({"agents":agents,"root":root,"runtimeHome":root,"workspace":user}))
}
pub fn available(target: &Target) -> Result<Value, String> {
    probe(
        target,
        &Options {
            root: target.root.clone(),
            path: None,
            kind: String::new(),
        },
    )
}
#[tauri::command]
pub async fn direct_probe(
    state: Scope,
    mut target: Target,
    options: Options,
) -> Result<Value, String> {
    if state.local.is_none() {
        return Err("请从添加服务器进入".into());
    }
    blocking(move || {
        state.prepare_ssh(&mut target)?;
        probe(&target, &options)
    })
    .await
}
#[tauri::command]
pub async fn direct_open(
    state: Scope,
    mut target: Target,
    options: Options,
) -> Result<Value, String> {
    if state.local.is_none() {
        return Err("请从添加服务器进入".into());
    }
    blocking(move || {
        state.prepare_ssh(&mut target)?;
        let path = options.path.as_ref().ok_or("未选择程序")?;
        let result = probe(&target, &options)?;
        if result["agents"][0]["path"].as_str() != Some(path.as_str()) {
            return Err("程序路径不可用".into());
        }
        target.launcher.clear();
        target.root = result["root"].as_str().ok_or("无效目录")?.into();
        target.codex = path.clone();
        let active = state.session.lock().unwrap();
        let mut direct = state.direct.lock().unwrap();
        if active.is_some()
            || direct.is_some()
            || state.quitting.load(std::sync::atomic::Ordering::Acquire)
        {
            return Err("连接已变更".into());
        }
        *direct = Some((target, options.kind == "codex"));
        Ok(result)
    })
    .await
}
pub fn command(t: &Target) -> String {
    format!(
        r#"cd {} && PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.opencode/bin" exec {}"#,
        quote(&t.root),
        quote(&t.codex)
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(unix)]
    fn local_probe_and_native_process_use_the_same_directory() {
        let dir = std::env::temp_dir().join(format!("pane ' {}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let root = dir.canonicalize().unwrap().to_string_lossy().into_owned();
        let opts = Options {
            root: root.clone(),
            kind: "custom".into(),
            path: Some("/bin/pwd".into()),
        };
        let run = |code: String| {
            let result = std::process::Command::new("/bin/sh")
                .args(["-c", &code])
                .output()
                .unwrap();
            assert!(result.status.success());
            String::from_utf8(result.stdout).unwrap()
        };
        let output = run(script(&opts).unwrap());
        assert!(output.contains("custom\t/bin/pwd"));
        let actual = run(command(&Target {
            root: root.clone(),
            codex: "/bin/pwd".into(),
            ..Default::default()
        }));
        std::fs::remove_dir(dir).unwrap();
        assert_eq!(actual.trim(), root);
    }
    #[test]
    fn only_absolute_executables_and_quoted_paths() {
        let mut opts = Options {
            root: "auto".into(),
            kind: "custom".into(),
            path: Some("relative".into()),
        };
        assert!(script(&opts).is_err());
        opts.path = Some("/opt/it's a CLI".into());
        let code = script(&opts).unwrap();
        assert!(code.contains(&quote(opts.path.as_ref().unwrap())));
        assert!(!code.contains("python"));
        opts.kind = "bad".into();
        assert!(script(&opts).is_err());
    }
}
