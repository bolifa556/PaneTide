//! A user's own workstation. Peers may select only an advertised Agent by
//! id. They cannot provide an executable path, arguments or a working folder.
use crate::{blocking, profile, Desktop};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;
use uuid::Uuid;
use wait_timeout::ChildExt;

pub(crate) use crate::profile::PROGRAMS;
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    pub key: String,
    pub kind: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    #[serde(default)]
    pub problem: String,
}
#[derive(Clone, Serialize, Deserialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    #[serde(alias = "alias")]
    pub name: String,
    pub directory: String,
    pub share_agents: bool,
    pub private_network: bool,
    pub network_defaults: bool,
    pub transit: bool,
    pub no_relay: Vec<Uuid>,
    pub username: Option<String>,
    pub members: Vec<String>,
    pub references: std::sync::Arc<BTreeMap<String, crate::network::personal::Record>>,
    pub paths: BTreeMap<String, String>,
    pub extra_programs: BTreeMap<String, (String, String)>,
    pub program_keys: BTreeMap<String, String>,
    pub instructions: Option<String>,
    pub modified: u64,
    pub choices: std::sync::Arc<crate::choices::Choices>,
}
#[derive(Clone, Serialize, Deserialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub cpu: String,
    pub agents: Vec<Program>,
    pub share_agents: bool,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub targets: Vec<String>,
}
#[derive(Clone)]
pub struct Binding {
    pub node: String,
    pub program: String,
}
pub struct Station {
    pub dir: PathBuf,
    pub id: String,
    system_name: String,
    settings: Mutex<Settings>,
    programs: Mutex<Option<Vec<Program>>>,
    scanning: Mutex<()>,
    pub(crate) history_lock: Mutex<()>,
}

pub fn save<T: Serialize>(file: &Path, value: &T) -> Result<(), String> {
    let data = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let tmp = file.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> std::io::Result<()> {
        let mut f = options.open(&tmp)?;
        f.write_all(&data)?;
        f.sync_all()?;
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result.map_err(|e| format!("无法保存设备配置 · {e}"))
}
pub fn read<T: serde::de::DeserializeOwned + Default>(file: &Path) -> Result<T, String> {
    match fs::read(file) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "本机配置损坏，未覆盖原文件".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e.to_string()),
    }
}
fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}
fn paths() -> Vec<PathBuf> {
    let mut folders: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    let h = home();
    for p in [
        ".local/bin",
        ".npm-global/bin",
        ".volta/bin",
        ".opencode/bin",
        ".bun/bin",
        "bin",
    ] {
        folders.push(h.join(p));
    }
    if let Ok(v) = fs::read_dir(h.join(".nvm/versions/node")) {
        let mut versions: Vec<_> = v.flatten().map(|d| d.path().join("bin")).collect();
        versions.sort();
        folders.extend(versions.into_iter().rev().take(5))
    }
    #[cfg(windows)]
    {
        if let Some(local) = dirs::data_local_dir() {
            folders.push(local.join("Programs"));
            folders.push(local.join("Microsoft/WindowsApps"));
        }
        if let Some(data) = dirs::data_dir() {
            folders.push(data.join("npm"));
        }
    }
    #[cfg(unix)]
    for p in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/Applications/Codex.app/Contents/Resources",
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
    ] {
        folders.push(PathBuf::from(p))
    }
    folders
}
fn executable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(windows)]
    {
        path.extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("exe") || s.eq_ignore_ascii_case("cmd"))
    }
}
pub(crate) fn tool_path(root: &Path, exe: Option<&Path>) -> std::ffi::OsString {
    let private = root.join("toolchain");
    let bundled = crate::platform::node();
    env::join_paths(
        (!private.is_symlink() && private.is_dir())
            .then_some(private)
            .into_iter()
            .chain(
                bundled
                    .parent()
                    .and_then(Path::parent)
                    .filter(|p| p.is_absolute() && p.join("bin").is_dir())
                    .map(|p| p.join("bin")),
            )
            .chain(
                bundled
                    .parent()
                    .filter(|p| p.is_absolute() && bundled.is_file())
                    .map(Path::to_path_buf),
            )
            .chain(exe.and_then(Path::parent).map(Path::to_path_buf))
            .chain(paths()),
    )
    .unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}
fn bundle_paths(base: &Path, mut add: impl FnMut(PathBuf)) {
    #[cfg(windows)]
    for child in [
        "resources/codex.exe",
        "app/resources/codex.exe",
        "Codex/resources/codex.exe",
        "vendor/x86_64-pc-windows-msvc/bin/codex.exe",
        "node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe",
    ] {
        add(base.join(child));
    }
    #[cfg(not(windows))]
    for dir in ["", "ChatGPT.app", "Codex.app"] {
        let resources = base.join(dir).join("Contents/Resources");
        let wrapper = resources.join("codex-cli/bin/codex");
        if executable(&wrapper) {
            add(wrapper)
        } else {
            add(resources.join("codex-cli/CodexCLI.app/Contents/MacOS/codex"))
        }
        add(resources.join("codex"))
    }
}
// Query existing application metadata only on an explicit program search.
// Do not ask Spotlight to index or read the contents of personal folders.
#[cfg(target_os = "macos")]
fn indexed_bundles() -> Vec<PathBuf> {
    let query = r#"kMDItemContentType == "com.apple.application-bundle" && (kMDItemFSName == "Codex.app"c || kMDItemFSName == "ChatGPT.app"c)"#;
    let Ok(mut p) = Command::new("/usr/bin/mdfind")
        .args(["-0", query])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
    else {
        return vec![];
    };
    if !matches!(p.wait_timeout(Duration::from_millis(450)),Ok(Some(status)) if status.success()) {
        let _ = p.kill();
        let _ = p.wait();
        return vec![];
    }
    let Ok(out) = p.wait_with_output() else {
        return vec![];
    };
    out.stdout
        .split(|&v| v == 0)
        .filter_map(|s| std::str::from_utf8(s).ok())
        .map(PathBuf::from)
        .filter(|path| {
            path.is_absolute() && !path.components().any(|part| part.as_os_str() == ".Trash")
        })
        .take(32)
        .collect()
}

// One bounded inventory for an explicit search. No recursive home walk and
// no third-party programs are started until a result is selected.
fn program_paths(folder: &Path, name: &str, mut add: impl FnMut(PathBuf)) {
    for binary in profile::binaries(name) {
        let candidate = folder.join(binary);
        #[cfg(unix)]
        add(candidate);
        #[cfg(windows)]
        {
            add(candidate.with_extension("exe"));
            add(candidate.with_extension("cmd"));
        }
    }
}

fn inventory(dir: &Path, h: &Path, mut roots: Vec<PathBuf>) -> serde_json::Value {
    for p in [
        ".local/share/pnpm",
        ".nodenv/shims",
        ".asdf/shims",
        ".local/share/mise/shims",
        ".cargo/bin",
        ".yarn/bin",
        "Tools/bin",
        ".local/share/fnm/aliases/default/bin",
        "Library/pnpm",
        "Library/Application Support/fnm/aliases/default/bin",
    ] {
        roots.push(h.join(p))
    }
    if let Ok(items) = fs::read_dir(h) {
        for item in items.take(128).flatten() {
            let name = item.file_name();
            let item_name = name.to_string_lossy();
            if item_name.starts_with('.')
                || matches!(
                    item_name.as_ref(),
                    "Desktop"
                        | "Documents"
                        | "Downloads"
                        | "Library"
                        | "Movies"
                        | "Music"
                        | "Pictures"
                        | "Public"
                )
                || !item.file_type().is_ok_and(|t| t.is_dir())
            {
                continue;
            }
            let bin = item.path().join("bin");
            if !bin.is_symlink() {
                roots.push(bin);
            }
        }
    }
    let mut unique = std::collections::HashSet::new();
    roots.retain(|x| unique.insert(x.clone()) && x.is_dir());
    roots.truncate(96);
    let mut index = BTreeMap::new();
    for (name, _) in PROGRAMS {
        let mut seen = std::collections::HashSet::new();
        let mut found = vec![];
        let mut add = |p: PathBuf| {
            if executable(&p) && seen.insert(p.canonicalize().unwrap_or_else(|_| p.clone())) {
                found.push(p)
            }
        };
        if name == "codex" {
            bundle_paths(Path::new("/Applications"), &mut add);
            bundle_paths(&h.join("Applications"), &mut add);
            #[cfg(target_os = "macos")]
            if h == home() {
                for base in indexed_bundles() {
                    bundle_paths(&base, &mut add)
                }
            }
        }
        let candidates = [
            dir.join("agents").join(name),
            h.join("Tools").join(name),
            h.join("Applications").join(name),
            h.join("tools").join(name),
            h.join(format!(".{name}")),
            Path::new("/opt").join(name),
        ];
        for root in &roots {
            program_paths(root, name, &mut add);
        }
        for location in &candidates {
            program_paths(location, name, &mut add);
            program_paths(&location.join("bin"), name, &mut add);
        }
        if !found.is_empty() {
            index.insert(name, found);
        }
    }
    serde_json::json!(index)
}
pub(crate) fn find_installed(dir: &Path) -> serde_json::Value {
    inventory(dir, &home(), paths())
}
pub fn browse(
    path: &str,
    kind: crate::profile::Agent,
    choose: bool,
    filter: &str,
    hidden: bool,
    offset: u32,
    initial: bool,
) -> Result<serde_json::Value, String> {
    use serde_json::json;
    let k = json!(kind);
    let name = k.as_str().ok_or("请选择程序类型")?;
    let root = if path == "~" {
        home()
    } else if let Some(rest) = path.strip_prefix("~/") {
        home().join(rest)
    } else {
        PathBuf::from(path)
    };
    if !root.is_absolute()
        || root
            .components()
            .any(|p| p == std::path::Component::ParentDir)
    {
        return Err("请选择绝对路径".into());
    }
    if choose {
        if !root.is_dir() {
            return executable(&root)
                .then(|| json!(root))
                .ok_or_else(|| "程序不存在或没有执行权限".into());
        }
        let mut files = vec![];
        let mut seen = std::collections::HashSet::new();
        let mut add = |p: PathBuf| {
            if executable(&p) && seen.insert(p.canonicalize().unwrap_or_else(|_| p.clone())) {
                files.push(p)
            }
        };
        for bin in ["", "bin", ".bin", "node_modules/.bin"] {
            program_paths(&root.join(bin), name, &mut add);
        }
        if name == "codex" {
            bundle_paths(&root, &mut add)
        }
        return match files.len() {
            0 => Err(format!("未找到 {name}，请选择应用、可执行文件或其安装目录")),
            1 => Ok(json!(files[0])),
            _ => Ok(json!(files)),
        };
    }
    // Pasting a program path preselects the file. Only the explicit
    // confirmation below the list will ever run the registration checks.
    if root.is_file() {
        if !executable(&root) {
            return Err("程序没有执行权限".into());
        }
        let name = root
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("文件名无效")?;
        return Ok(crate::platform::local_page(json!({
            "path": root.parent().map(crate::platform::display), "count":1, "selected":name,
            "folders":[name], "files":[name], "writable":false,
        })));
    }
    let root = if initial {
        crate::platform::initial_directory(&root, &home(), false)
    } else {
        root
    };
    let mut entries = Vec::new();
    let needle = filter.to_lowercase();
    for item in root
        .read_dir()
        .map_err(|e| format!("无法打开目录 · {e}"))?
        .flatten()
    {
        let n = item.file_name().to_string_lossy().to_string();
        if (!hidden && crate::platform::hidden_entry(&item, &n))
            || !n.to_lowercase().contains(&needle)
        {
            continue;
        }
        let ty = if item.path().is_dir() {
            1
        } else if executable(&item.path()) {
            if n == name
                || cfg!(windows)
                    && Path::new(&n)
                        .file_stem()
                        .is_some_and(|s| s.eq_ignore_ascii_case(name))
            {
                0
            } else {
                2
            }
        } else {
            continue;
        };
        entries.push((ty, n))
    }
    entries.sort();
    let count = entries.len();
    let rows: Vec<_> = entries
        .into_iter()
        .skip(offset as usize)
        .take(300)
        .collect();
    Ok(crate::platform::local_page(
        json!({"path":crate::platform::display(&root),"count":count,"folders":rows.iter().map(|(_,n)|n).collect::<Vec<_>>(),"files":rows.iter().filter_map(|(t,n)|(*t!=1).then_some(n)).collect::<Vec<_>>(),"writable":false}),
    ))
}
fn inspect(root: &Path, kind: &str, exe: &Path) -> Result<Program, String> {
    let (_, name) = PROGRAMS
        .iter()
        .find(|(k, _)| *k == kind)
        .ok_or("不支持这个 Agent")?;
    let path = exe.to_str().ok_or("路径无法读取")?;
    crate::ssh::check_path(path)?;
    if !executable(exe) {
        return Err("未找到可执行文件，请检查程序路径".into());
    }
    // Probe just the selected local CLI. Do not use a shell, pass user input
    // as flags, or call the model to determine its version.
    let mut process = Command::new(exe);
    crate::platform::hidden(&mut process);
    let mut child = process
        .arg("--version")
        .env("PATH", tool_path(root, Some(exe)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let Some(result) = child
        .wait_timeout(Duration::from_secs(4))
        .map_err(|e| e.to_string())?
    else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("读取程序版本超时".into());
    };
    let mut output = String::new();
    use std::io::Read;
    if result.success() {
        child
            .stdout
            .take()
            .unwrap()
            .take(2048)
            .read_to_string(&mut output)
            .map_err(|_| "无法读取版本")?;
    }
    let version = output
        .split_whitespace()
        .map(|s| s.trim_start_matches('v'))
        .find(|s| {
            s.len() <= 48
                && s.as_bytes().first().is_some_and(u8::is_ascii_digit)
                && s.contains('.')
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || ".+-".contains(c))
        })
        .ok_or("未识别出程序版本")?;
    let file = exe
        .file_stem()
        .and_then(|p| p.to_str())
        .unwrap_or("")
        .to_lowercase();
    if !(file.contains(kind)
        || output.to_lowercase().contains(kind)
        || profile::binaries(kind).contains(&file.as_str()))
    {
        return Err(format!("请选择 {name} 的可执行文件"));
    }
    Ok(program(kind, name, path, version))
}
fn fingerprint(kind: &str, path: &Path) -> Option<String> {
    if !executable(path) {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    let stamp = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(format!("{kind}:{}:{stamp}:{}", meta.len(), path.to_str()?))
}
fn program(kind: &str, name: &str, path: &str, version: &str) -> Program {
    let key = Sha256::digest(format!("{kind}\0{path}").as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Program {
        key,
        kind: kind.into(),
        name: name.to_string(),
        version: version.into(),
        path: path.into(),
        problem: String::new(),
    }
}
impl Station {
    pub fn load(dir: PathBuf) -> Result<Self, String> {
        let id = profile::device_id(&dir)?.to_string();
        let path = dir.join("personal.json");
        let mut settings: Settings = read(&path)?;
        if !path.exists() {
            settings.network_defaults = true;
        }
        Ok(Self {
            dir,
            id,
            settings: Mutex::new(settings),
            programs: Mutex::new(None),
            system_name: profile::local_name(),
            scanning: Mutex::new(()),
            history_lock: Mutex::new(()),
        })
    }
    pub fn bind_identity(&self, a: &profile::Account) -> Result<(), String> {
        self.update(|s| {
            if s.username.as_ref().is_some_and(|n| *n != a.account) {
                return Err("此连接属于另一个本机账户，请重新连接".into());
            }
            s.username = Some(a.account.clone());
            Ok(())
        })
    }
    pub fn config(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }
    pub fn update(
        &self,
        change: impl FnOnce(&mut Settings) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut guard = self.settings.lock().unwrap();
        let mut next = guard.clone();
        change(&mut next)?;
        if next != *guard {
            save(&self.dir.join("personal.json"), &next)?;
            *guard = next
        }
        Ok(())
    }
    fn scan(&self, force: bool, selected: Option<Program>) {
        let _lock = self.scanning.lock().unwrap();
        if selected.is_none() && !force && self.programs.lock().unwrap().is_some() {
            return;
        }
        let cache = self.dir.join("agents-cache.json");
        let old: BTreeMap<String, String> = read(&cache).unwrap_or_default();
        let mut jobs = Vec::new();
        let cfg = self.config();
        for (kind, name) in PROGRAMS {
            let Some(path) = cfg.paths.get(kind) else {
                continue;
            };
            let exe = PathBuf::from(path);
            jobs.push((kind, name, exe));
        }
        for (kind, name) in PROGRAMS {
            for (_, path) in cfg.extra_programs.values().filter(|(k, _)| k == kind) {
                if !jobs.iter().any(|(_, _, p)| p == Path::new(path)) {
                    jobs.push((kind, name, PathBuf::from(path)))
                }
            }
        }
        // A cached entry supplies a display version only, never an execution path.
        let rows = std::thread::scope(|scope| {
            let probes: Vec<_> = jobs
                .into_iter()
                .map(|(kind, name, exe)| {
                    let key = fingerprint(kind, &exe);
                    let cached = key.as_ref().and_then(|k| old.get(k)).filter(|_| !force);
                    let provided = selected
                        .as_ref()
                        .filter(|p| p.kind == kind && Path::new(&p.path) == exe);
                    scope.spawn(move || {
                        let a = if let Some(row) = provided {
                            row.clone()
                        } else if let Some(version) = cached {
                            program(kind, name, &exe.to_string_lossy(), version)
                        } else {
                            inspect(&self.dir, kind, &exe).unwrap_or_else(|problem| Program {
                                key: program(kind, name, &exe.to_string_lossy(), "").key,
                                kind: kind.into(),
                                name: name.into(),
                                version: String::new(),
                                path: exe.to_string_lossy().into(),
                                problem,
                            })
                        };
                        (a, key)
                    })
                })
                .collect();
            probes
                .into_iter()
                .map(|job| job.join().unwrap())
                .collect::<Vec<_>>()
        });
        let next: BTreeMap<_, _> = rows
            .iter()
            .filter(|(a, _)| a.problem.is_empty())
            .filter_map(|(a, k)| Some((k.clone()?, a.version.clone())))
            .collect();
        if next != old {
            let _ = save(&cache, &next);
        }
        let rows = rows
            .into_iter()
            .map(|(mut p, _)| {
                if let Some(key) = cfg.program_keys.get(&p.path) {
                    p.key.clone_from(key)
                }
                p
            })
            .collect();
        *self.programs.lock().unwrap() = Some(rows);
    }
    pub fn info(&self, public: bool) -> Info {
        let cfg = self.config();
        let mut agents = self.programs.lock().unwrap().clone().unwrap_or_default();
        if public {
            agents.retain(|a| cfg.share_agents && a.problem.is_empty());
            for a in &mut agents {
                a.path.clear();
            }
        }
        Info {
            id: self.id.clone(),
            name: if cfg.name.is_empty() {
                self.system_name.clone()
            } else {
                cfg.name
            },
            platform: env::consts::OS.into(),
            cpu: env::consts::ARCH.into(),
            agents,
            share_agents: cfg.share_agents,
            capabilities: vec![],
            targets: vec![],
        }
    }
    pub fn directory(&self) -> PathBuf {
        let dir = self.config().directory;
        if dir.is_empty() {
            #[cfg(test)]
            {
                self.dir.join("workspace")
            }
            #[cfg(not(test))]
            {
                #[cfg(windows)]
                let documents = dirs::document_dir().unwrap_or_else(|| home().join("Documents"));
                #[cfg(not(windows))]
                let documents = home().join("Documents");
                documents.join("PaneTide").join("workspace")
            }
        } else {
            PathBuf::from(dir)
        }
    }
    pub fn command(&self, key: &str, remote: bool) -> Result<CommandBuilder, String> {
        if remote && !self.config().share_agents {
            return Err("此设备尚未开放 Agent".into());
        }
        let info = self.info(false);
        let agent = info
            .agents
            .iter()
            .find(|x| !key.is_empty() && x.key == key && x.problem.is_empty())
            .ok_or("此 Agent 已不可用")?;
        if !executable(Path::new(&agent.path)) {
            return Err("程序路径已变化".into());
        }
        let dir = self.directory();
        if self.config().directory.is_empty() {
            fs::create_dir_all(&dir).map_err(|e| format!("无法创建默认工作目录 · {e}"))?;
        }
        if !dir.is_dir() {
            return Err("默认工作目录不可用".into());
        }
        let mut cmd = CommandBuilder::new(&agent.path);
        cmd.cwd(dir);
        cmd.env("PATH", tool_path(&self.dir, Some(Path::new(&agent.path))));
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        for var in [
            "CODEX_THREAD_ID",
            "CLAUDECODE",
            "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
            "SSH_AUTH_SOCK",
        ] {
            if remote || var != "SSH_AUTH_SOCK" {
                cmd.env_remove(var);
            }
        }
        if agent.kind == "claude" {
            let mut prompt = self.config().instructions.unwrap_or_default();
            if !prompt.is_empty() {
                prompt.push('\n')
            }
            prompt.push_str(&crate::native::pt_hint());
            cmd.arg("--append-system-prompt");
            cmd.arg(prompt);
        }
        Ok(cmd)
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Edit {
    Rename {
        value: String,
    },
    Directory {
        value: String,
    },
    Share {
        enabled: bool,
    },
    Network {
        private: bool,
    },
    Transit {
        enabled: bool,
    },
    Reference {
        id: String,
        data: Option<crate::network::personal::Item>,
    },
    ServerAlias {
        id: String,
        alias: String,
    },
    ServerRelay {
        id: Uuid,
        enabled: bool,
    },
    Program {
        kind: String,
        path: String,
    },
    RemoveProgram {
        key: String,
    },
    Scan,
    Preferences {
        choices: crate::choices::Choices,
        prompt: Option<(u64, String)>,
    },
    Instructions {
        text: String,
        expected: u64,
    },
}
#[tauri::command]
pub async fn station_edit(app: tauri::AppHandle, change: Edit) -> Result<(), String> {
    let node = app.state::<Desktop>().node()?;
    let start = matches!(change, Edit::Network { private: false }).then(|| node.clone());
    blocking(move || {
        let st = &node.station;
        let prompt = matches!(change, Edit::Instructions { .. });
        match change {
            Edit::Rename { value } => {
                if value.chars().count() > 40 || value.chars().any(char::is_control) {
                    return Err("名称过长或包含控制符".into());
                };
                st.update(|s| {
                    s.name = value.trim().into();
                    Ok(())
                })?;
            }
            Edit::Directory { value } => {
                let path = Path::new(&value);
                if !path.is_absolute() || !path.is_dir() {
                    return Err("请选择有效目录".into());
                }
                st.update(|s| {
                    s.directory = value;
                    Ok(())
                })?;
            }
            Edit::Network { private } => {
                st.update(|s| {
                    s.private_network = private;
                    Ok(())
                })?;
                node.apply_policy();
            }
            Edit::ServerAlias { id, alias } => return node.rename_server(id, alias),
            Edit::Reference { id, data } => {
                if id.starts_with("server:") && data.is_some() {
                    return Err("服务器信息需从已验证的连接读取".into());
                }
                node.personal_change(id, data)?;
                node.changed();
                return Ok(());
            }
            Edit::ServerRelay { id, enabled } => {
                st.update(|s| {
                    s.no_relay.retain(|x| *x != id);
                    if !enabled {
                        s.no_relay.push(id)
                    }
                    Ok(())
                })?;
                if let Some(d) = app
                    .state::<Desktop>()
                    .servers
                    .lock()
                    .unwrap()
                    .get(&id)
                    .cloned()
                {
                    if !enabled {
                        node.stop_relay(d.pool.owner())
                    } else {
                        crate::network::account::sync(&d)
                    }
                }
            }
            Edit::Transit { enabled } => {
                st.update(|s| {
                    s.transit = enabled;
                    Ok(())
                })?;
                if !enabled {
                    node.stop_transit()
                }
            }
            Edit::Share { enabled } => {
                st.update(|s| {
                    s.share_agents = enabled;
                    Ok(())
                })?;
                if !enabled {
                    node.stop_shared();
                }
            }
            Edit::Program { kind, path } => {
                let file = path
                    .strip_prefix("~/")
                    .map(|p| home().join(p))
                    .unwrap_or_else(|| PathBuf::from(path));
                let program = inspect(&st.dir, &kind, &file)?;
                st.update(|s| {
                    if s.paths
                        .values()
                        .chain(s.extra_programs.values().map(|(_, p)| p))
                        .any(|p| {
                            *p == program.path
                                || fs::canonicalize(p)
                                    .is_ok_and(|a| file.canonicalize().is_ok_and(|b| a == b))
                        })
                    {
                        return Err("此程序已添加，请在列表中查看".into());
                    }
                    if s.paths.len() + s.extra_programs.len() >= 16 {
                        return Err("最多可添加 16 个 Agent".into());
                    }
                    if let std::collections::btree_map::Entry::Vacant(e) =
                        s.paths.entry(kind.clone())
                    {
                        e.insert(program.path.clone());
                    } else {
                        s.extra_programs
                            .insert(program.key.clone(), (kind, program.path.clone()));
                    }
                    Ok(())
                })?;
                st.scan(false, Some(program));
            }
            Edit::RemoveProgram { key } => {
                let _guard = st.history_lock.lock().unwrap();
                if crate::servers::entries(&app.state::<Desktop>())
                    .iter()
                    .any(|d| {
                        d.station
                            .as_ref()
                            .is_some_and(|b| b.node == st.id && b.program == key)
                            && d.pool.in_use()
                    })
                    || node.serving_local_program(&key)
                {
                    return Err("请先关闭此 Agent 的终端和共享连接".into());
                }
                let p = st
                    .info(false)
                    .agents
                    .into_iter()
                    .find(|p| p.key == key)
                    .ok_or("程序已移除")?;
                st.update(|s| {
                    s.paths.retain(|_, v| v != &p.path);
                    s.extra_programs.retain(|_, (_, v)| v != &p.path);
                    s.program_keys.remove(&p.path);
                    Ok(())
                })?;
                crate::station_index::db(st)?
                    .execute(
                        "DELETE FROM imports WHERE owner=? AND program=?",
                        rusqlite::params![st.id, key],
                    )
                    .map_err(|e| e.to_string())?;
                st.scan(true, None);
            }
            Edit::Scan => st.scan(true, None),
            Edit::Preferences { choices, prompt } => {
                if let Some((at, text)) = prompt {
                    node.receive_prompt(at, text)?
                }
                return node.receive_choices(choices);
            }
            Edit::Instructions { text, expected } => {
                if text.chars().count() > 1900 || text.contains('\0') {
                    return Err("个人提示词过长或包含无效字符".into());
                }
                st.update(|s| {
                    if s.modified != expected {
                        return Err("其他设备已更新，请先查看最新内容".into());
                    }
                    s.instructions = Some(text.trim().into());
                    s.modified = profile::now().max(expected.saturating_add(1));
                    Ok(())
                })?;
            }
        }
        if prompt {
            node.publish_prompt();
        } else {
            node.publish();
        }
        Ok(())
    })
    .await?;
    if let Some(node) = start {
        node.start_internet();
    }
    Ok(())
}

#[tauri::command]
pub async fn station_snapshot(
    app: tauri::AppHandle,
    state: tauri::State<'_, Desktop>,
) -> Result<serde_json::Value, String> {
    let node = state.node()?;
    node.activate(app);
    blocking(move || {
        node.station.scan(false, None);
        Ok(node.snapshot())
    })
    .await
}
#[tauri::command]
pub async fn station_open(
    state: tauri::State<'_, Desktop>,
    id: Uuid,
    device: String,
    program: String,
) -> Result<(), String> {
    let root = state.inner();
    let node = root.node()?;
    if id.is_nil() || id.get_version_num() != 4 {
        return Err("设备连接标识无效".into());
    }
    let info = node.lookup(&device).ok_or("设备未连接")?;
    if !info
        .agents
        .iter()
        .any(|p| p.key == program && !program.is_empty() && p.problem.is_empty())
    {
        return Err("未找到这个 Agent".into());
    }
    let mut slots = root.servers.lock().unwrap();
    if slots.contains_key(&id) {
        return Err("设备连接已存在".into());
    }
    slots.insert(
        id,
        Desktop {
            station: Some(Binding {
                node: device,
                program,
            }),
            network: root.network.clone(),
            local: Some(root.data.clone()),
            background: root.background.clone(),
            ..Default::default()
        },
    );
    Ok(())
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    #[test]
    fn paste_program_selects_a_file_without_executing_it() {
        let p = std::env::current_exe().unwrap();
        let path = p.to_str().unwrap();
        let page = browse(path, profile::Agent::Codex, false, "", false, 0, false).unwrap();
        assert_eq!(page["path"], p.parent().unwrap().to_str().unwrap());
        assert_eq!(page["selected"], p.file_name().unwrap().to_str().unwrap());
        assert_eq!(page["files"][0], page["selected"]);
    }
    #[test]
    #[ignore = "requires the disposable CLI home created in tests/station_codex.py"]
    fn codex_project_round_trip() {
        use serde_json::json;
        let home = PathBuf::from(env::var("CODEX_HOME").unwrap());
        assert_eq!(env::var_os("HOME").unwrap(), home.as_os_str());
        assert_eq!(
            fs::read_to_string(home.join("auth.json")).unwrap(),
            r#"{"OPENAI_API_KEY":"fixture-only"}"#
        );
        let cli = env::var("PANETIDE_TEST_PROGRAM").unwrap();
        let st = Station::load(home.join("fixture-index")).unwrap();
        let a = inspect(&st.dir, "codex", Path::new(&cli)).unwrap();
        let program = a.key.clone();
        *st.programs.lock().unwrap() = Some(vec![a]);
        let query = |mut request: serde_json::Value| {
            request["program"] = json!(program);
            crate::station_index::query(&st, &st.id, request).unwrap()
        };
        let list = || query(json!({"op":"list"}));
        let sync = |mode: &str| query(json!({"op":"sync","mode":mode}));
        let id = env::var("PANETIDE_TEST_THREAD").unwrap();
        sync("enable");
        assert_eq!(list()[0]["id"], id);
        let path = home.join("from-rust");
        fs::create_dir(&path).unwrap();
        let path = path.canonicalize().unwrap();
        let project=query(json!({"op":"nativeWrite","action":"create","name":"Created","id":Uuid::new_v4(),"path":path}))["id"].clone();
        query(json!({"op":"nativeWrite","action":"move","chat":id,"id":project}));
        assert_eq!(list()[0]["sourceProject"], project);
        query(
            json!({"op":"nativeWrite","action":"update","expected":"Created","before":path,"id":project,"name":"Updated"}),
        );
        assert!(query(json!({"op":"projects"}))
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["name"] == "Updated"));
        query(json!({"op":"nativeWrite","action":"rename","chat":id,"name":"Renamed thread"}));
        assert_eq!(list()[0]["name"], "Renamed thread");
        query(
            json!({"op":"nativeWrite","action":"remove","id":project,"expected":"Updated","before":path}),
        );
        assert_eq!(list()[0]["sourceProject"], "");
        assert!(path.is_dir());
        let hidden=query(json!({"op":"nativeWrite","action":"create","name":"Retained","id":Uuid::new_v4(),"path":path}))["id"].clone();
        query(
            json!({"op":"nativeWrite","action":"hide","id":hidden,"expected":"Retained","before":path}),
        );
        sync("refresh");
        assert!(!query(json!({"op":"projects"}))
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == hidden));
        let provider = crate::native::provider("codex").unwrap();
        let source = provider.open().unwrap();
        let exists = |table: &str, key: &str| {
            source
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE id=?"),
                    [key],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap()
                == 1
        };
        assert!(exists("projects", hidden.as_str().unwrap()));
        query(json!({"op":"remove","id":id,"native":false}));
        sync("refresh");
        assert_eq!(list(), json!([]));
        assert!(exists("threads", &id));
        let isolated = Station::load(home.join("second-fixture")).unwrap();
        *isolated.programs.lock().unwrap() = st.programs.lock().unwrap().clone();
        let run = |mut req: serde_json::Value| {
            req["program"] = json!(program);
            crate::station_index::query(&isolated, &isolated.id, req).unwrap()
        };
        run(json!({"op":"sync","mode":"enable"}));
        run(json!({"op":"remove","id":id,"native":true}));
        assert!(!exists("threads", &id));
        sync("disable");
        assert_eq!(list(), json!([]));
    }
    #[test]
    fn cached_probes_skip_unchanged_binaries_and_refresh_after_replacement() {
        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("codex");
        let marker = dir.join("count");
        let write = |version: &str| {
            fs::write(
                &exe,
                format!(
                    "#!/bin/sh\necho x >> '{}'\necho {version}\n",
                    marker.display()
                ),
            )
            .unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        };
        write("1.0");
        let s = Station::load(dir.clone()).unwrap();
        s.update(|cfg| {
            for (kind, _) in PROGRAMS {
                cfg.paths
                    .insert(kind.into(), dir.join(kind).to_string_lossy().into_owned());
            }
            Ok(())
        })
        .unwrap();
        s.scan(false, None);
        let reopened = Station::load(dir.clone()).unwrap();
        reopened.scan(false, None);
        assert_eq!(reopened.info(false).agents[0].version, "1.0");
        assert_eq!(fs::read_to_string(&marker).unwrap(), "x\n");
        write("1.2.3");
        let changed = Station::load(dir.clone()).unwrap();
        changed.scan(false, None);
        assert_eq!(changed.info(false).agents[0].version, "1.2.3");
        changed.scan(true, None);
        assert_eq!(fs::read_to_string(&marker).unwrap(), "x\nx\nx\n");
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn local_and_shared_agent_paths_are_chosen_only_by_host() {
        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("codex test");
        fs::write(
            &exe,
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo codex-cli 0.180.0;else pwd;fi",
        )
        .unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        let initial = fingerprint("codex", &exe).unwrap();
        let agent = inspect(&dir, "codex", &exe).unwrap();
        assert_eq!(initial, fingerprint("codex", &exe).unwrap());
        fs::OpenOptions::new()
            .append(true)
            .open(&exe)
            .unwrap()
            .write_all(b"\n")
            .unwrap();
        assert_ne!(initial, fingerprint("codex", &exe).unwrap());
        assert!(inspect(&dir, "claude", &exe).is_err());
        let s = Station::load(dir.clone()).unwrap();
        *s.programs.lock().unwrap() = Some(vec![agent.clone()]);
        assert!(s.info(true).agents.is_empty());
        assert!(s.command(&agent.key, true).is_err());
        s.update(|cfg| {
            cfg.directory = dir.to_string_lossy().to_string();
            cfg.share_agents = true;
            Ok(())
        })
        .unwrap();
        assert!(s.info(true).agents[0].path.is_empty());
        assert!(s.command("/bin/sh", true).is_err());
        let cmd = s.command(&agent.key, true).unwrap();
        assert_eq!(cmd.get_argv()[0], exe.as_os_str());
        assert_eq!(Station::load(dir.clone()).unwrap().directory(), dir);
        fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(all(unix, test))]
impl Station {
    pub fn test_program(&self) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = self.dir.join("codex-demo");
        fs::write(
            &path,
            r#"#!/bin/sh
if [ "$1" = --version ];then echo 'codex-cli 1.2.3';exit;fi
printf 'READY\n'
while read value;do
    case "$value" in
        devices) pt list;;
        delayed) printf 'STARTED\n';sleep 0.5;printf 'FINISHED\n';;
        *) printf 'HOST:%s\n' "$value";;
    esac
done
"#,
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let program = inspect(&self.dir, "codex", &path).unwrap();
        let key = program.key.clone();
        *self.programs.lock().unwrap() = Some(vec![program]);
        key
    }
}

#[cfg(all(test, unix))]
impl Station {
    pub(crate) fn fixture_agent(&self, kind: &str, path: &std::path::Path) -> String {
        let item = inspect(&self.dir, kind, path).unwrap();
        let key = item.key.clone();
        *self.programs.lock().unwrap() = Some(vec![item]);
        key
    }
}
