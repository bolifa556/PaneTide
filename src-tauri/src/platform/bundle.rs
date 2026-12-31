//! Portable bundle identity is independent of the ZIP's download location.
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

#[cfg(windows)]
pub const TARGET: &str = "Windows-x64";
#[cfg(target_os = "linux")]
pub const TARGET: &str = "Linux-x64";
#[cfg(windows)]
pub const PROGRAM: &str = "PaneTide.exe";
#[cfg(target_os = "linux")]
pub const PROGRAM: &str = "PaneTide";
pub const INDEX: &str = "resources/bundle.json";
pub const SIG: &str = "resources/bundle.sig";
const PIN: &str = include_str!("release.pub");
const INVALID: &str = "发行签名或程序文件无效，请重新下载完整压缩包";

#[derive(serde::Deserialize)]
pub struct Manifest {
    product: String,
    pub version: String,
    target: String,
    pub files: BTreeMap<String, String>,
    pub network: String,
}
pub fn digest(file: &Path) -> Result<String, String> {
    let mut stream = fs::File::open(file).map_err(|_| INVALID)?;
    let mut h = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = stream.read(&mut buf).map_err(|_| INVALID)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|v| format!("{v:02x}")).collect())
}
fn regular(root: &Path, name: &str, limit: u64) -> Result<PathBuf, String> {
    let mut p = root.to_path_buf();
    for part in name.split('/') {
        if matches!(part, "" | "." | "..")
            || part.contains(['\\', ':'])
            || part.chars().any(char::is_control)
        {
            return Err(INVALID.into());
        }
        p.push(part);
        let m = p.symlink_metadata().map_err(|_| INVALID)?;
        if m.is_symlink() {
            return Err(INVALID.into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
            {
                return Err(INVALID.into());
            }
        }
    }
    p.metadata()
        .ok()
        .filter(|m| m.is_file() && m.len() <= limit)
        .map(|_| p)
        .ok_or_else(|| INVALID.into())
}
pub fn load(root: &Path, version: &str) -> Result<Manifest, String> {
    let bytes = fs::read(regular(root, INDEX, 1_048_576)?).map_err(|_| INVALID)?;
    let signature = fs::read(regular(root, SIG, 64)?).map_err(|_| INVALID)?;
    let key = STANDARD.decode(PIN.trim()).map_err(|_| INVALID)?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
        .verify(&bytes, &signature)
        .map_err(|_| INVALID)?;
    let doc: Manifest = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if doc.product != "dev.panetide.desktop"
        || doc.target != TARGET
        || doc.version != version
        || !doc.files.contains_key(PROGRAM)
        || !doc
            .files
            .contains_key("plugins/PaneTide-Network.ptplugin.gz")
        || doc.files.contains_key(INDEX)
        || doc.files.contains_key(SIG)
        || doc.network.len() != 64
    {
        return Err(INVALID.into());
    }
    Ok(doc)
}
pub fn check_file(root: &Path, manifest: &Manifest, name: &str) -> Result<(), String> {
    let hash = manifest.files.get(name).ok_or(INVALID)?;
    if hash != &digest(&regular(root, name, 512 * 1024 * 1024)?)? {
        return Err(INVALID.into());
    }
    Ok(())
}
pub fn verify_all(root: &Path, version: &str) -> Result<(), String> {
    let doc = load(root, version)?;
    for name in doc.files.keys() {
        check_file(root, &doc, name)?
    }
    Ok(())
}
