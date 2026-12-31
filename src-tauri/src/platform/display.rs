//! No scanning of other applications. The official loader checks Evergreen.
//! The only other candidates are explicit locations owned by PaneTide.
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

#[derive(serde::Deserialize)]
pub struct Release {
    pub sha256: String,
    pub files: BTreeMap<String, u64>,
    pub version: String,
}
pub static PIN: LazyLock<Release> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../desktop/WebView2.json"))
        .expect("valid display release")
});
pub const MARK: &str = ".panetide-cab";

pub fn ordinary(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return false;
        }
    }
    !m.is_symlink()
}
pub fn folder(p: &Path) -> bool {
    p.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && ordinary(&m))
}
pub fn marker(p: &Path) -> Option<String> {
    let file = p.join(MARK);
    if !folder(p)
        || !file
            .symlink_metadata()
            .is_ok_and(|m| m.len() == 64 && m.is_file() && ordinary(&m))
    {
        return None;
    }
    fs::read_to_string(file)
        .ok()
        .filter(|s| s.bytes().all(|v| v.is_ascii_hexdigit()))
}
pub fn installed(p: &Path) -> bool {
    let Some(hash) = marker(p) else { return false };
    // No per-launch hash of a gigabyte. Check the loader, engine and renderer.
    ["msedgewebview2.exe", "msedge.dll", "msedge_renderer.dll"]
        .iter()
        .all(|name| {
            p.join(name).symlink_metadata().is_ok_and(|m| {
                m.is_file()
                    && ordinary(&m)
                    && m.len() > 0
                    && (hash != PIN.sha256 || PIN.files.get(*name) == Some(&m.len()))
            })
        })
}
pub fn default_path(bundle: &Path) -> PathBuf {
    bundle.join("runtime").join("WebView2")
}

pub fn choose(
    preferred: Option<&Path>,
    system: impl FnOnce() -> bool,
    local: &Path,
    legacy: &Path,
    usable: impl Fn(&Path) -> bool,
) -> Option<Option<PathBuf>> {
    if let Some(dir) = preferred.filter(|dir| usable(dir)) {
        return Some(Some(dir.into()));
    }
    if system() {
        return Some(None);
    }
    [local, legacy]
        .into_iter()
        .find(|dir| Some(*dir) != preferred && usable(dir))
        .map(|p| Some(p.into()))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_source_and_inventory_are_pinned() {
        let doc: serde_json::Value =
            serde_json::from_str(include_str!("../../desktop/WebView2.json")).unwrap();
        assert!(doc["url"]
            .as_str()
            .unwrap()
            .starts_with("https://msedge.sf.dl.delivery.mp.microsoft.com/"));
        assert!(doc["url"]
            .as_str()
            .unwrap()
            .ends_with(&format!(".{}.x64.cab", PIN.version)));
        assert_eq!(PIN.sha256.len(), 64);
        assert!(PIN.files.len() > 100);
        assert!(PIN.files.keys().all(|k| k.is_ascii()
            && !k.contains("..")
            && !k.starts_with('/')
            && !k.contains([':', '\\'])));
        let parent = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let dir = default_path(&parent);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(MARK), &PIN.sha256).unwrap();
        assert!(!installed(&dir));
        for f in ["msedgewebview2.exe", "msedge.dll", "msedge_renderer.dll"] {
            fs::write(dir.join(f), "bad").unwrap();
        }
        assert!(!installed(&dir));
        fs::remove_dir_all(parent).unwrap();
    }
    #[test]
    fn custom_then_official_then_portable_then_legacy_or_setup() {
        let p = Path::new("selected");
        let d = Path::new("portable");
        let old = Path::new("old");
        assert_eq!(
            choose(Some(p), || panic!(), d, old, |_| true),
            Some(Some(p.into()))
        );
        assert_eq!(choose(Some(p), || true, d, old, |q| q != p), Some(None));
        assert_eq!(
            choose(None, || false, d, old, |_| true),
            Some(Some(d.into()))
        );
        assert_eq!(
            choose(Some(p), || false, d, old, |q| q == old),
            Some(Some(old.into()))
        );
        assert_eq!(choose(Some(p), || false, d, old, |_| false), None);
    }
}
