pub(super) fn clear(dir: &std::path::Path) -> Result<(), String> {
    if dir.is_symlink() {
        return Err("授权目录无效".into());
    }
    match std::fs::remove_file(dir.join("terminal-access.json")) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
