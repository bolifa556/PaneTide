//! The only bootstrap step that cannot assume Python is present. Paths are
//! arguments to fixed scripts. No user login profile or global PATH is edited.
use crate::{
    agent_setup::{self, Destination},
    blocking,
    profile::Agent,
    runtime::Browse,
    servers::Scope,
    ssh::{self, check_path, quote, Target},
    Desktop,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::process::Command;
use uuid::Uuid;

const CHECK: &str = r#"
base=$1
[ -n "$base" ] || base="$HOME/.panetide"
if [ -d "$base/toolchain" ] && [ ! -L "$base/toolchain" ]; then PATH="$base/toolchain:$PATH"; export PATH; fi
py=0; mux=1; node=0; manager=none
pyver=; nodepath=; muxpath=; muxver=
python=$(command -v python3 2>/dev/null || true)
if [ "$python" = /usr/bin/python3 ] && [ "$(uname -s)" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then python=; fi
if [ -n "$python" ]; then
  pyver=$("$python" -I -B -c 'import sys,ssl,sqlite3;print(".".join(map(str,sys.version_info[:3])));sys.exit(sys.version_info < (3,9))' 2>/dev/null) && py=1
fi
case "$2" in
  codex|qoder|dsh|claude)
    if [ -n "$3" ] && [ -x "${3%/*}/.panetide-node" ]; then
        nodepath="${3%/*}/.panetide-node"
        node=$("$nodepath" --version 2>/dev/null)
    else
        nodepath=$(command -v node 2>/dev/null || true)
        node=$(node --version 2>/dev/null)
    fi ;;
esac
printf '\nPT_COMPONENT\tPython\t%s\t%s' "$pyver" "$python"
[ -z "$nodepath" ] || printf '\nPT_COMPONENT\tNode.js\t%s\t%s' "$node" "$nodepath"
[ -z "$muxpath" ] || printf '\nPT_COMPONENT\ttmux\t%s\t%s' "${muxver#tmux }" "$muxpath"
printf '\nPT_SETUP\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$py" "$mux" "$node" "$manager" "$(id -u)" "$(uname -s)" "$(uname -m)" "$HOME"
"#;

#[derive(Clone, Serialize, Debug)]
pub struct Report {
    route: Uuid,
    pub home: String,
    pub directory: String,
    pub missing: Vec<String>,
    components: Vec<Value>,
    command: Option<String>,
    #[serde(skip)]
    platform: String,
    #[serde(skip)]
    python: bool,
    #[serde(skip)]
    node: bool,
    #[serde(skip)]
    tmux: bool,
}

fn runtime(
    state: &Desktop,
    target: Option<&Target>,
    script: &str,
    args: &[&str],
    timeout: u64,
) -> Result<String, String> {
    if let Some(t) = target {
        let mut command = format!("sh -c {} panetide", quote(script));
        for arg in args {
            command.push(' ');
            command.push_str(&quote(arg));
        }
        t.run_bounded(&t.inside(&command), vec![], timeout)
    } else {
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg(script)
            .arg("panetide")
            .args(args)
            .env("PATH", crate::station::tool_path(state.tools(), None))
            .current_dir(dirs::home_dir().ok_or("找不到系统用户目录")?);
        ssh::execute(command, |_| {}, timeout)
    }
}
fn base<'a>(state: &'a Desktop, target: Option<&Target>) -> Result<&'a str, String> {
    if target.is_some() {
        return Ok("");
    }
    state
        .tools()
        .to_str()
        .ok_or_else(|| "本机目录名称无效".into())
}
fn parse(output: &str, kind: Option<Agent>, route: Uuid, root: &str) -> Result<Report, String> {
    let fields: Vec<_> = output.lines().last().unwrap_or("").split('\t').collect();
    let ["PT_SETUP", python, tmux, node, manager, user, os, arch, home] = fields.as_slice() else {
        return Err("无法读取环境信息".into());
    };
    let uid = user.parse::<u32>().map_err(|_| "无法确认运行用户")?;
    if !matches!(*python, "0" | "1") || !matches!(*tmux, "0" | "1") || !home.starts_with('/') {
        return Err("环境检测未完成".into());
    }
    check_path(home)?;
    let parts: Vec<u32> = node
        .trim_start_matches('v')
        .split('.')
        .take(3)
        .map(|p| p.parse::<u32>().unwrap_or(0))
        .collect();
    let version = match parts.as_slice() {
        [x, y, z] => (*x, *y, *z),
        _ => (0, 0, 0),
    };
    let node = match kind {
        Some(Agent::Codex) => version.0 < 18,
        Some(Agent::Claude) => version.0 < 22,
        Some(Agent::Qoder) => version < (20, 9, 0),
        Some(Agent::Dsh) => !(version.0 == 24 && version >= (24, 22, 3) || version >= (26, 13, 1)),
        _ => false,
    };
    let python = *python == "0";
    let tmux = *tmux == "0" && kind.is_some_and(|v| !v.structured());
    let mut missing = vec![];
    if python {
        missing.push("Python 3".into())
    }
    if node {
        missing.push("Node.js".into())
    }
    if tmux {
        missing.push("tmux".into())
    }
    // Only the persistent native SSH terminal uses tmux. Python and Node
    // are always installed under a user-chosen parent without sudo.
    let command = if tmux {
        let sudo = if uid == 0 { "" } else { "sudo -n " };
        match *manager {
            "/usr/bin/apt-get" => Some(format!("{sudo}{manager} install --no-remove -y tmux")),
            "/usr/bin/dnf" | "/usr/bin/yum" => Some(format!("{sudo}{manager} install -y tmux")),
            "/sbin/apk" => Some(format!("{sudo}{manager} add tmux")),
            "/opt/homebrew/bin/brew" | "/usr/local/bin/brew" if uid != 0 => {
                Some(format!("{manager} install tmux"))
            }
            _ => None,
        }
    } else {
        None
    };
    let arch = match *arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        v => v,
    };
    let platform = format!("{}-{}", os.to_ascii_lowercase(), arch);
    let directory = if root.is_empty() {
        format!("{home}/.panetide/environment")
    } else {
        format!("{root}/environment")
    };
    let components = output
        .lines()
        .filter_map(|line| {
            let mut fields = line.strip_prefix("PT_COMPONENT\t")?.splitn(3, '\t');
            let name = fields.next()?;
            let version = fields.next()?.trim_start_matches('v');
            let path = fields.next()?;
            if !matches!(name, "Python" | "Node.js" | "tmux")
                || !path.starts_with('/')
                || check_path(path).is_err()
                || version.is_empty()
                || version.len() > 48
                || !version
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
            {
                return None;
            }
            let source = if path.ends_with("/.panetide-node") {
                "程序自带"
            } else if path.contains("/toolchain/") {
                "PaneTide"
            } else {
                "现有环境"
            };
            Some(json!({"name":name,"version":version,"path":path,"source":source}))
        })
        .take(3)
        .collect();
    Ok(Report {
        components,
        route,
        home: home.to_string(),
        directory,
        missing,
        command,
        platform,
        python,
        node,
        tmux,
    })
}
pub(crate) fn inspect(
    state: &Desktop,
    target: Option<&Target>,
    kind: Option<Agent>,
    route: Uuid,
    program: Option<&str>,
) -> Result<Report, String> {
    let root = base(state, target)?;
    #[cfg(windows)]
    if target.is_none() {
        let mut components = vec![];
        for (name, path) in [
            ("Python", crate::platform::python()),
            ("Node.js", crate::platform::node()),
        ] {
            let mut cmd = Command::new(&path);
            crate::platform::hidden(&mut cmd);
            let out = cmd
                .arg("--version")
                .stdin(std::process::Stdio::null())
                .output()
                .map_err(|e| format!("缺少 {name}，请完整解压 PaneTide · {e}"))?;
            let version = String::from_utf8_lossy(&out.stdout);
            let version = version
                .trim()
                .trim_start_matches("Python ")
                .trim_start_matches('v');
            if !out.status.success() || version.is_empty() {
                return Err(format!("无法读取 {name} 版本，请检查安装包"));
            }
            components.push(json!({"name":name,"version":version,"source":"PaneTide","path":path}));
        }
        return Ok(Report {
            route,
            home: dirs::home_dir()
                .ok_or("用户目录不可用")?
                .display()
                .to_string(),
            directory: std::path::Path::new(root)
                .join("environment")
                .display()
                .to_string(),
            missing: vec![],
            components,
            command: None,
            platform: "windows-x64".into(),
            python: false,
            node: false,
            tmux: false,
        });
    }
    let name = match kind {
        Some(Agent::Claude) => "claude",
        Some(Agent::Codex) => "codex",
        Some(Agent::Qoder) => "qoder",
        Some(Agent::Dsh) => "dsh",
        _ => "",
    };
    let out = runtime(
        state,
        target,
        CHECK,
        &[root, name, program.unwrap_or("")],
        20,
    )?;
    parse(&out, kind, route, root)
}
pub(crate) fn host(state: &Desktop, target: &Target, route: Uuid) -> Result<Report, String> {
    inspect(state, Some(target), None, route, None)
}
fn install_python(
    state: &Desktop,
    target: Option<&Target>,
    report: &Report,
    parent: &str,
) -> Result<(), String> {
    let manifest: Value =
        serde_json::from_str(agent_setup::RELEASES).map_err(|_| "安装清单无效")?;
    let python = &manifest["python"];
    let entry = &python["targets"][&report.platform];
    let version = python["version"].as_str().ok_or("未知的 Python 版本")?;
    let url = entry[0]
        .as_str()
        .ok_or("不支持此系统，请先安装 Python 3.9 或更新版本")?;
    let digest = entry[1].as_str().ok_or("缺少 Python 安装包摘要")?;
    let root = if target.is_some() {
        format!("{}/.panetide", report.home)
    } else {
        base(state, target)?.to_owned()
    };
    let result = runtime(
        state,
        target,
        include_str!("bootstrap_python.sh"),
        &[&root, parent, version, url, digest],
        600,
    )?;
    if result.lines().last() != Some(format!("PT_PYTHON_READY {version}").as_str()) {
        return Err("Python 运行环境自检未通过".into());
    }
    Ok(())
}

fn prepare(
    state: &Desktop,
    target: Option<&Target>,
    report: &Report,
    confirm: &[String],
    directory: Option<&str>,
    command: Option<&str>,
) -> Result<(), String> {
    if report.missing.is_empty() {
        return Ok(());
    }
    if confirm != report.missing || report.command.as_deref() != command {
        return Err("依赖已变化，请重新检测".into());
    }
    if report.tmux && command.is_none() {
        return Err("请先在服务器安装 tmux".into());
    }
    if report.node || report.python {
        let parent = directory.ok_or("请选择环境位置")?;
        check_path(parent)?;
        if !parent.starts_with('/')
            || parent == "/"
            || parent.contains(':')
            || parent.split('/').any(|s| s == "..")
        {
            return Err("请选择有效的环境目录".into());
        }
        if report.python {
            install_python(state, target, report, parent)?
        }
        if report.node {
            agent_setup::private_node(state, target, parent)?
        }
    }
    if let (Some(t), Some(cmd)) = (target, &report.command) {
        t.run_bounded(&t.inside(cmd), vec![], 600)?;
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub struct Confirmation {
    missing: Vec<String>,
    directory: Option<String>,
    command: Option<String>,
}
#[tauri::command]
pub async fn program_environment(
    state: Scope,
    destination: Destination,
    kind: Option<Agent>,
    program: Option<String>,
    confirm: Option<Confirmation>,
) -> Result<Report, String> {
    blocking(move || {
        let _lock = state.setup.try_lock().map_err(|_| "正在处理设备环境")?;
        let t = destination.resolve(&state)?;
        if let Some(path) = &program {
            check_path(path)?;
            if !crate::platform::program_path(path, t.is_some()) {
                return Err("请选择完整的程序路径".into());
            }
        }
        let check = || {
            inspect(
                &state,
                t.as_ref(),
                kind,
                destination.route,
                program.as_deref(),
            )
        };
        let report = check()?;
        if let Some(c) = confirm {
            destination.resolve(&state)?;
            prepare(
                &state,
                t.as_ref(),
                &report,
                &c.missing,
                c.directory.as_deref(),
                c.command.as_deref(),
            )?;
            destination.resolve(&state)?;
            return check();
        }
        Ok(report)
    })
    .await
}

#[tauri::command]
pub async fn environment_setup(
    state: Scope,
    confirm: Option<Confirmation>,
    route: Option<Uuid>,
) -> Result<Report, String> {
    blocking(move || {
        let _guard = state
            .setup
            .try_lock()
            .map_err(|_| "正在处理这台服务器的环境")?;
        let (t, kind, owner) = {
            let active = state.session.lock().unwrap();
            if let Some(a) = active.as_ref() {
                (
                    a.conn.target.clone(),
                    (!a.conn.instance.is_nil()).then_some(a.conn.agent),
                    a.conn.device.route,
                )
            } else {
                let (t, codex) = state
                    .direct
                    .lock()
                    .unwrap()
                    .clone()
                    .ok_or("请重新连接服务器")?;
                (t, codex.then_some(Agent::Codex), state.pool.owner())
            }
        };
        let check = || inspect(&state, Some(&t), kind, owner, Some(&t.codex));
        let report = check()?;
        if let Some(c) = confirm {
            if route != Some(owner)
                || state.pool.owner() != owner
                || state.quitting.load(std::sync::atomic::Ordering::Acquire)
            {
                return Err("连接已变化，请重新检测".into());
            }
            prepare(
                &state,
                Some(&t),
                &report,
                &c.missing,
                c.directory.as_deref(),
                c.command.as_deref(),
            )?;
            return check();
        }
        Ok(report)
    })
    .await
}

// Works even before the first interpreter is installed. No project operations
// or file reads go through this picker. A name is always a single component.
const FOLDERS: &str = r#"
set -e
umask 077
case "$1" in "~") d="$HOME";; "~/"*) d="$HOME/${1#??}";; *) d="$1";; esac
if [ "${3:-}" = 1 ] && [ -z "$2" ]; then
  while [ ! -r "$d" ] || [ ! -x "$d" ] || [ ! -d "$d" ]; do
    d=${d%/*}
    if [ -z "$d" ]; then d="$HOME"; break; fi
  done
fi
cd -P "$d" 2>/dev/null || { echo '目录不可访问，请检查路径和权限' >&2;exit 1; }
if [ -n "$2" ];then
  if [ -e "./$2" ] || [ -L "./$2" ];then echo '文件夹已存在' >&2;exit 1;fi
  mkdir "./$2" || { echo '无法创建文件夹，请检查权限' >&2;exit 1; }
fi
w=0; [ ! -w . ] || w=1
printf '\nPT_DIR\t%s\t%s\n' "$w" "$(pwd -P)"
for path in ./* ./.[!.]* ./..?*;do
  [ -d "$path" ] || continue
  case "$path" in *[[:cntrl:]]*) continue;; esac
  printf '%s\n' "${path#./}"
done
echo PT_END
"#;

pub(crate) fn folders(
    state: &Desktop,
    target: Option<&Target>,
    req: Browse,
) -> Result<Value, String> {
    let name = req.create.as_deref().unwrap_or("");
    check_path(&req.path)?;
    #[cfg(windows)]
    if target.is_none() {
        if req.path.split(['\\', '/']).any(|v| v == "..") || name.contains(['\\', '/', ':']) {
            return Err("路径或名称无效".into());
        }
        return crate::bridge::folders(
            &json!({"path":req.path,"initial":req.initial,"create":req.create,"filter":req.filter,"hidden":req.hidden,"offset":req.offset}),
            false,
        );
    }
    if (!req.path.starts_with('/') && req.path != "~" && !req.path.starts_with("~/"))
        || req.path.split('/').any(|part| part == "..")
        || (!name.is_empty()
            && (name.trim().is_empty()
                || name.len() > 255
                || matches!(name, "." | "..")
                || name.contains(['/', ':'])
                || name.chars().any(char::is_control)))
    {
        return Err("请选择有效目录或文件夹名称".into());
    }
    let out = runtime(
        state,
        target,
        FOLDERS,
        &[&req.path, name, if req.initial { "1" } else { "0" }],
        15,
    )?;
    let (_, tail) = out.split_once("\nPT_DIR\t").ok_or("无法读取文件夹列表")?;
    let payload = tail
        .strip_suffix("PT_END\n")
        .ok_or("目录太大，请输入完整路径")?;
    let (meta, listing) = payload.split_once('\n').ok_or("目录无效")?;
    let (write, path) = meta.split_once('\t').ok_or("目录状态无效")?;
    check_path(path)?;
    let query = req.filter.to_lowercase();
    let mut names = listing
        .lines()
        .filter(|n| {
            !n.is_empty()
                && !n.contains('/')
                && !n.chars().any(char::is_control)
                && (req.hidden || !n.starts_with('.'))
                && (query.is_empty() || n.to_lowercase().contains(&query))
        })
        .collect::<Vec<_>>();
    names.sort_by_cached_key(|n| n.to_lowercase());
    let count = names.len();
    let items = names
        .into_iter()
        .skip(req.offset as usize)
        .take(300)
        .collect::<Vec<_>>();
    Ok(json!({"path":path,"writable":write=="1","folders":items,"count":count,"files":[]}))
}
#[cfg(test)]
mod tests {
    use super::*;
    fn sample(py: &str, tmux: &str, node: &str, kind: Option<Agent>) -> Report {
        parse(&format!("banner\nPT_SETUP\t{py}\t{tmux}\t{node}\t/usr/bin/apt-get\t1000\tLinux\tx86_64\t/home/test"),kind,Uuid::nil(),"").unwrap()
    }
    #[test]
    fn minimum_tools_per_agent() {
        let codex = sample("0", "0", "v16.1.0", Some(Agent::Codex));
        assert_eq!(codex.missing, ["Python 3", "Node.js"]);
        let data=parse("PT_COMPONENT\tPython\t3.12.1\t/usr/bin/python3\nPT_COMPONENT\tNode.js\tv24.1.0\t/opt/tools/.panetide-node\nPT_SETUP\t1\t1\tv24.1.0\t/usr/bin/apt-get\t1000\tLinux\tx86_64\t/home/test",Some(Agent::Codex),Uuid::nil(),"").unwrap();
        assert_eq!(data.components[0]["version"], "3.12.1");
        assert_eq!(data.components[1]["source"], "程序自带");
        assert_eq!(data.components[1]["version"], "24.1.0");
        assert_eq!(codex.platform, "linux-x64");
        assert!(codex.command.is_none());
        assert!(sample("1", "0", "", Some(Agent::Opencode))
            .missing
            .is_empty());
        assert!(sample("1", "0", "v24.22.3", Some(Agent::Dsh))
            .missing
            .is_empty());
        assert!(sample("1", "0", "v24.22.2", Some(Agent::Dsh)).node);
        let cli = sample("1", "0", "v16", Some(Agent::Claude));
        assert_eq!(cli.missing, ["Node.js"]);
        assert!(cli.command.is_none());
        assert!(sample("1", "0", "v22.1.0", Some(Agent::Claude))
            .missing
            .is_empty());
        assert!(parse("PT_SETUP invalid", None, Uuid::nil(), "").is_err());
    }
    #[test]
    fn confirmation_bound_to_the_checked_components() {
        let state = Desktop::default();
        let r = sample("0", "1", "v18.0.0", Some(Agent::Codex));
        assert!(prepare(&state, None, &r, &[], Some("/tmp"), None).is_err());
        assert!(prepare(&state, None, &r, &r.missing, None, None).is_err());
        assert!(prepare(
            &state,
            None,
            &r,
            &r.missing,
            Some("/tmp"),
            Some("untrusted")
        )
        .is_err());
    }
    #[test]
    #[cfg(unix)]
    fn bootstrap_folders_without_python() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let state = Desktop {
            data: dir.clone(),
            ..Desktop::default()
        };
        let check = |create: &str| {
            folders(
                &state,
                None,
                serde_json::from_value(json!({"path":dir,"create":create})).unwrap(),
            )
        };
        let result = check("My Agent's 目录").unwrap();
        assert_eq!(result["folders"], json!(["My Agent's 目录"]));
        assert!(check("My Agent's 目录").is_err());
        assert!(check("../no").is_err());
        assert!(check("a:b").is_err());
        let env = inspect(&state, None, Some(Agent::Codex), Uuid::nil(), None).unwrap();
        assert!(env.home.starts_with('/'));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    #[ignore = "private loopback only, runs the pinned Python and Node installers"]
    fn private_ssh_runtime() {
        let state = Desktop::default();
        let mut t = Target {
            host: "127.0.0.1".into(),
            user: "fixture".into(),
            port: std::env::var("PANETIDE_OTP_PORT").unwrap().parse().unwrap(),
            ..Default::default()
        };
        let mut again = t.clone();
        state.prepare_ssh(&mut t).unwrap();
        let route = Uuid::new_v4();
        let report = host(&state, &t, route).unwrap();
        assert_eq!(report.missing, ["Python 3"]);
        let folder = "Workspace's 临时环境";
        let page = folders(
            &state,
            Some(&t),
            serde_json::from_value(json!({"path":report.home,"create":folder})).unwrap(),
        )
        .unwrap();
        assert!(page["folders"].as_array().unwrap().contains(&json!(folder)));
        let selected = format!("{}/{folder}", report.home);
        prepare(
            &state,
            Some(&t),
            &report,
            &report.missing,
            Some(&selected),
            None,
        )
        .unwrap();
        assert!(host(&state, &t, route).unwrap().missing.is_empty());
        let codex = Some(Agent::Codex);
        let missing = inspect(&state, Some(&t), codex, route, None).unwrap();
        assert_eq!(missing.missing, ["Node.js"]);
        prepare(
            &state,
            Some(&t),
            &missing,
            &missing.missing,
            Some(&selected),
            None,
        )
        .unwrap();
        let ready = inspect(&state, Some(&t), codex, route, None).unwrap();
        assert!(ready.missing.is_empty());
        state.prepare_ssh(&mut again).unwrap();
        assert!(std::sync::Arc::ptr_eq(
            t.control.as_ref().unwrap(),
            again.control.as_ref().unwrap()
        ));
        for launcher in ["", "/usr/bin/env"] {
            again.launcher = launcher.into();
            let cmd=again.inside("python3 -I -B -c 'import subprocess;print(subprocess.check_output([\"node\",\"--version\"],text=True).strip())'");
            let v = again.run(&cmd, vec![]).unwrap();
            assert_eq!(v.trim(), "v24.24.0");
        }
        assert!(again
            .run("python3 --version", vec![])
            .unwrap()
            .contains("3.12.16"));
        again.control.as_ref().unwrap().close();
    }
}
