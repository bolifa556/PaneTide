//! Each saved login has its own keychain item, independent of the hardware identity.
//! The webview never receives the device key or a reusable password.
use super::*;

// Preserve legacy keychain names. New connections share one device ID but
// use an independent random keychain lookup ID, never the server UUID.
pub fn credential(dir: &Path) -> Result<Uuid, String> {
    let path = dir.join("credential-id");
    if !path.exists() {
        return device_id(dir);
    }
    fs::read_to_string(path)
        .map_err(|e| e.to_string())?
        .parse()
        .map_err(|_| "登录标识无效".into())
}
pub fn provision(dir: &Path, machine: &Path) -> Result<(), String> {
    if dir == machine || dir.join("device-id").exists() {
        return Ok(());
    }
    let device = device_id(machine)?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("credential-id"), Uuid::new_v4().to_string()).map_err(|e| e.to_string())?;
    fs::write(dir.join("device-id"), device.to_string()).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
mod vault {
    use super::*;
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };
    use zeroize::Zeroizing;

    const SERVICE: &str = "dev.panetide.desktop.login.v1";
    const NOT_FOUND: i32 = -25300;
    const INVALID: &str = "登录信息已失效，请重新登录。";

    #[derive(Serialize, Deserialize)]
    struct Remembered {
        account: String,
        storage: Target,
        options: Options,
    }

    pub fn save(dir: &Path, auth: &Auth, options: Options) -> Result<(), String> {
        #[cfg(all(debug_assertions, feature = "ui-tests"))]
        if crate::qa::disposable() {
            return Ok(());
        }
        let remembered = Remembered {
            account: auth.conn.profile.account.clone(),
            storage: auth.storage.clone(),
            options,
        };
        let bytes = Zeroizing::new(serde_json::to_vec(&remembered).map_err(|_| INVALID)?);
        set_generic_password(SERVICE, &credential(dir)?.to_string(), &bytes)
            .map_err(|_| "未能保存到钥匙串，下次启动需要重新登录。".into())
    }

    pub fn forget(device: Uuid) -> Result<(), String> {
        #[cfg(all(debug_assertions, feature = "ui-tests"))]
        if crate::qa::disposable() {
            return Ok(());
        }
        match delete_generic_password(SERVICE, &device.to_string()) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(_) => Err("无法清除自动登录，请解锁钥匙串后再退出。".into()),
        }
    }

    pub fn restore(dir: &Path, desktop: Option<&crate::Desktop>) -> Result<Option<Auth>, String> {
        #[cfg(all(debug_assertions, feature = "ui-tests"))]
        if crate::qa::disposable() {
            return Ok(None);
        }
        let device = device_id(dir)?;
        let bytes = match get_generic_password(SERVICE, &credential(dir)?.to_string()) {
            Ok(bytes) => Zeroizing::new(bytes),
            Err(e) if e.code() == NOT_FOUND => return Ok(None),
            Err(_) => return Err("无法读取钥匙串，请手动登录。".into()),
        };
        let data = bytes.as_slice();
        let Remembered {
            account,
            mut storage,
            options,
        } = serde_json::from_slice(data)
            .or_else(|_| serde_json::from_slice(&data[..data.len().saturating_sub(32)]))
            .map_err(|_| INVALID)?;
        if !valid_name(&account) {
            return Err(INVALID.into());
        }
        if let Some(d) = desktop {
            if d.node()?.station.config().username.as_deref() != Some(&account) {
                return Err(INVALID.into());
            }
            d.login_path(&mut storage)?
        } else {
            storage.start_login()?
        }
        let remote = read_remote(&storage, &account)?;
        let stored = remote.profile.as_ref().ok_or(INVALID)?;
        let peer_key = account_key(&remote, &account)?;
        let removed = options
            .path
            .as_ref()
            .and_then(|p| {
                stored
                    .profile
                    .instances
                    .get(&registration(options.kind, p, options.native))
            })
            .is_some_and(|id| stored.profile.disabled.contains(id));
        if stored.profile.account != account
            || !stored.profile.devices.iter().any(|d| d.id == device)
        {
            return Err(INVALID.into());
        }
        let mut options = options;
        if removed {
            options.path = None;
        }
        let pending = Pending {
            peer_key,
            id: Uuid::new_v4(),
            target: storage,
            account,
            remote,
        };
        activate_inner(dir, pending, options, true).map(Some)
    }
}

#[cfg(target_os = "macos")]
pub use vault::*;

#[cfg(not(target_os = "macos"))]
pub fn restore(_: &Path, _: Option<&crate::Desktop>) -> Result<Option<Auth>, String> {
    Ok(None)
}
#[cfg(not(target_os = "macos"))]
pub fn forget(_: Uuid) -> Result<(), String> {
    Ok(())
}
#[cfg(not(target_os = "macos"))]
pub fn save(_: &Path, _: &Auth, _: Options) -> Result<(), String> {
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    #[ignore = "macOS login keychain and disposable SSH profile"]
    fn remember_login() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(&name);
        let auth = connect(
            &dir,
            live::request(&name, &Uuid::new_v4().to_string(), true),
        )
        .unwrap();
        let device = auth.conn.device.id;
        let options = Options {
            launcher: "auto".into(),
            kind: auth.conn.agent,
            root: "auto".into(),
            path: Some(auth.conn.target.codex.clone()),
            preferred: None,
            native: false,
        };
        assert!(restore(&dir, None).unwrap().is_none());
        save(&dir, &auth, options.clone()).unwrap();
        let restored = restore(&dir, None);
        forget(device).unwrap();
        let restored = restored.unwrap().unwrap();
        assert!(restore(&dir, None).unwrap().is_none());
        assert!(restored.peer_key == auth.peer_key);
        assert_eq!(restored.conn.device.id, device);
        assert_eq!(
            restored.conn.profile.chats[0].id,
            auth.conn.profile.chats[0].id
        );
        assert_eq!(restored.conn.target.codex, auth.conn.target.codex);
        assert_ne!(restored.conn.device.route, auth.conn.device.route);
        let mut invalid = auth.clone();
        invalid.conn.profile.account.push('!');
        save(&dir, &invalid, options).unwrap();
        let rejected = restore(&dir, None);
        forget(device).unwrap();
        assert!(rejected.is_err());
        live::cleanup(&restored);
        fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod identity_tests {
    use super::*;
    #[test]
    fn machine_identity_does_not_share_keychain_credentials() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let a = dir.join("a");
        let b = dir.join("b");
        provision(&a, &dir).unwrap();
        provision(&b, &dir).unwrap();
        let credential_a = credential(&a).unwrap();
        provision(&a, &dir).unwrap();
        assert_eq!(device_id(&dir).unwrap(), device_id(&a).unwrap());
        assert_eq!(device_id(&b).unwrap(), device_id(&a).unwrap());
        assert_eq!(credential_a, credential(&a).unwrap());
        assert_ne!(credential_a, credential(&b).unwrap());
        assert_ne!(credential_a, credential(&dir).unwrap());
        fs::remove_dir_all(dir).unwrap();
    }
}
