//! The adapter is versioned with PaneTide. Cache it only in the environment
//! actually running Claude, with the selected binary passed to the SDK.
use crate::ssh::{quote, Target};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Read, path::Path, sync::LazyLock};

const BUNDLE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/claude.mjs.gz"));
static SOURCE: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut data = Vec::new();
    flate2::read::GzDecoder::new(BUNDLE)
        .read_to_end(&mut data)
        .expect("ACP build");
    data
});
fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
static HASH: LazyLock<String> = LazyLock::new(|| digest(&SOURCE));
const INSTALL: &str = r#"import sys,pathlib,os,hashlib,gzip,tempfile
os.umask(0o077)
root=pathlib.Path.home()/'.panetide'/'runtime'
for p in [root.parent,root]:
    p.mkdir(exist_ok=True,mode=0o700)
    if p.is_symlink() or p.stat().st_uid!=os.getuid() or p.stat().st_mode&0o022:
        sys.exit('Claude 运行目录权限异常')
target=root/('claude-'+sys.argv[1]+'.mjs')
def valid(data):
    return hashlib.sha256(data).hexdigest()==sys.argv[1]
if not (not target.is_symlink() and target.is_file() and target.stat().st_size<8000000 and valid(target.read_bytes())):
    if sys.argv[2]=='check':
        print('missing')
        sys.exit(0)
    data=gzip.decompress(sys.stdin.buffer.read())
    if not valid(data):sys.exit('Claude 接口校验失败')
    with tempfile.NamedTemporaryFile(dir=root,delete=False) as out:
        out.write(data)
    os.replace(out.name,target)
print(str(target))"#;

pub fn adapter(t: Option<&Target>, root: Option<&Path>, published: bool) -> Result<Value, String> {
    if published {
        return Ok(json!({"provider":"gateway"}));
    }
    if let Some(t) = t {
        let run = |mode: &str, input: Vec<u8>| {
            t.run(
                &t.inside(&format!(
                    "python3 -I -c {} {} {}",
                    quote(INSTALL),
                    *HASH,
                    mode
                )),
                input,
            )
        };
        let mut result = run("check", vec![])?;
        if result.lines().last() == Some("missing") {
            result = run("install", BUNDLE.to_vec())?
        }
        let path = result
            .lines()
            .last()
            .filter(|s| s.starts_with('/') && s.ends_with(&format!("/claude-{}.mjs", *HASH)))
            .ok_or("无法准备 Claude 接口")?;
        return Ok(json!({"path":path,"node":"node"}));
    }
    let dir = root.ok_or("设备目录不可用")?.join("cache");
    if dir.is_symlink() {
        return Err("设备缓存目录不可用".into());
    }
    if !dir.exists() {
        crate::platform::create_private(&dir).map_err(|e| e.to_string())?
    }
    let path = dir.join(format!("claude-{}.mjs", *HASH));
    if path.is_symlink()
        || !std::fs::metadata(&path).is_ok_and(|m| m.len() == SOURCE.len() as u64)
        || !std::fs::read(&path).is_ok_and(|v| v == *SOURCE)
    {
        let temp = dir.join(format!(".{}.part", uuid::Uuid::new_v4()));
        std::fs::write(&temp, &*SOURCE).map_err(|e| e.to_string())?;
        if let Err(e) = std::fs::rename(&temp, &path) {
            let _ = std::fs::remove_file(&temp);
            if path.is_symlink() || !std::fs::read(&path).is_ok_and(|v| v == *SOURCE) {
                return Err(e.to_string());
            }
        }
    }
    Ok(json!({"path":path,"node":crate::platform::node()}))
}
