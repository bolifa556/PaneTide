//! Secret material is held by the signed-in OS user. A lookup never doubles
//! as an identity exchange: an inaccessible store is not an empty store.
#[cfg(all(target_os = "macos", panetide_vault))]
#[path = "macos_vault.rs"]
mod native;

// Development builds have no release signing identity. Signed builds never
// retry a failed request by asking the main app for Keychain access.
#[cfg(all(target_os = "macos", not(panetide_vault)))]
mod native {
    use security_framework::passwords as keychain;
    pub fn read(service: &str, key: &str) -> Result<Option<Vec<u8>>, String> {
        match keychain::get_generic_password(service, key) {
            Ok(data) => Ok(Some(data)),
            Err(e) if e.code() == -25300 => Ok(None),
            Err(_) => Err("请解锁登录钥匙串后重试".into()),
        }
    }
    pub fn save(service: &str, key: &str, data: &[u8]) -> Result<(), String> {
        keychain::set_generic_password(service, key, data)
            .map_err(|_| "无法保存到登录钥匙串".into())
    }
    pub fn remove(service: &str, key: &str) -> Result<(), String> {
        match keychain::delete_generic_password(service, key) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()),
            Err(_) => Err("无法清除自动登录，请解锁钥匙串后再退出。".into()),
        }
    }
}
#[cfg(windows)]
mod native {
    use super::super::dpapi;
    use std::{fs, io::ErrorKind, path::PathBuf};
    fn path(service: &str, key: &str) -> Result<PathBuf, String> {
        use sha2::{Digest, Sha256};
        let dir = crate::storage::location()
            .ok_or("用户目录不可用")?
            .join("credentials");
        if dir.is_symlink() {
            return Err("凭据目录无效".into());
        }
        let name = Sha256::digest(format!("{service}\0{key}"))
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        Ok(dir.join(name))
    }
    pub fn read(service: &str, key: &str) -> Result<Option<Vec<u8>>, String> {
        let p = path(service, key)?;
        match p.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_file() && m.len() < 1024 * 1024 => {}
            _ => return Err("凭据文件无效".into()),
        }
        fs::read(p)
            .and_then(|data| dpapi::transform(&data, false))
            .map(Some)
            .map_err(|_| "请使用原 Windows 账户登录".into())
    }
    pub fn save(service: &str, key: &str, data: &[u8]) -> Result<(), String> {
        use std::io::Write;
        let p = path(service, key)?;
        let tmp = p.with_extension(uuid::Uuid::new_v4().simple().to_string());
        let write = || -> std::io::Result<()> {
            fs::create_dir_all(p.parent().unwrap())?;
            let blob = dpapi::transform(data, true)?;
            let mut f = fs::File::create_new(&tmp)?;
            f.write_all(&blob)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&tmp, p)
        };
        write().map_err(|_| {
            let _ = fs::remove_file(tmp);
            "无法保存 Windows 登录凭据".into()
        })
    }
    pub fn remove(service: &str, key: &str) -> Result<(), String> {
        match fs::remove_file(path(service, key)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法删除 Windows 登录凭据".into()),
        }
    }
}
#[cfg(target_os = "linux")]
mod native {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::{
        ffi::{c_char, c_void, CStr, CString},
        ptr,
    };
    use zeroize::Zeroizing;
    type Opaque = *mut c_void;
    const MESSAGE: &str = "无法访问桌面密钥环，请解锁后重试";
    #[link(name = "secret-1")]
    extern "C" {
        fn secret_schema_new(name: *const c_char, flags: i32, ...) -> Opaque;
        fn secret_schema_unref(schema: Opaque);
        fn secret_password_store_sync(
            schema: Opaque,
            collection: *const c_char,
            label: *const c_char,
            password: *const c_char,
            cancel: Opaque,
            error: *mut Opaque,
            ...
        ) -> i32;
        fn secret_password_lookup_sync(
            schema: Opaque,
            cancel: Opaque,
            error: *mut Opaque,
            ...
        ) -> *mut c_char;
        fn secret_password_free(password: *mut c_char);
        fn secret_password_clear_sync(
            schema: Opaque,
            cancel: Opaque,
            error: *mut Opaque,
            ...
        ) -> i32;
    }
    #[link(name = "glib-2.0")]
    extern "C" {
        fn g_error_free(error: Opaque);
    }
    fn perform<T>(
        service: &str,
        key: &str,
        op: impl FnOnce(Opaque, *const c_char, *mut Opaque) -> T,
    ) -> Result<T, String> {
        let name = CString::new(service).map_err(|_| MESSAGE)?;
        let key = CString::new(key).map_err(|_| MESSAGE)?;
        // SAFETY: all attributes are constant string attributes. Each variadic
        // list ends in NULL and all buffers outlive these synchronous calls.
        unsafe {
            let schema = secret_schema_new(
                name.as_ptr(),
                0,
                c"slot".as_ptr(),
                0i32,
                ptr::null::<c_char>(),
            );
            if schema.is_null() {
                return Err(MESSAGE.into());
            }
            let mut err = ptr::null_mut();
            let result = op(schema, key.as_ptr(), &mut err);
            secret_schema_unref(schema);
            if !err.is_null() {
                g_error_free(err);
                return Err(MESSAGE.into());
            }
            Ok(result)
        }
    }
    pub fn save(service: &str, key: &str, data: &[u8]) -> Result<(), String> {
        let mut value = Zeroizing::new(STANDARD.encode(data));
        value.push('\0');
        let ok = perform(service, key, |schema, slot, error| unsafe {
            secret_password_store_sync(
                schema,
                ptr::null(),
                c"PaneTide".as_ptr(),
                value.as_ptr().cast(),
                ptr::null_mut(),
                error,
                c"slot".as_ptr(),
                slot,
                ptr::null::<c_char>(),
            )
        })?;
        if ok != 0 {
            Ok(())
        } else {
            Err(MESSAGE.into())
        }
    }
    pub fn read(service: &str, key: &str) -> Result<Option<Vec<u8>>, String> {
        let raw = perform(service, key, |schema, slot, error| unsafe {
            secret_password_lookup_sync(
                schema,
                ptr::null_mut(),
                error,
                c"slot".as_ptr(),
                slot,
                ptr::null::<c_char>(),
            )
        })?;
        if raw.is_null() {
            return Ok(None);
        }
        // SAFETY: libsecret returned an owned NUL-terminated password.
        let value = unsafe {
            let r = STANDARD.decode(CStr::from_ptr(raw).to_bytes());
            secret_password_free(raw);
            r
        };
        value.map(Some).map_err(|_| "桌面凭据格式无效".into())
    }
    pub fn remove(service: &str, key: &str) -> Result<(), String> {
        perform(service, key, |schema, slot, error| unsafe {
            secret_password_clear_sync(
                schema,
                ptr::null_mut(),
                error,
                c"slot".as_ptr(),
                slot,
                ptr::null::<c_char>(),
            );
        })
    }
}
pub use native::{read, remove, save};

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    #[test]
    #[ignore = "disposable signed-in OS account with a private keyring"]
    fn system_vault_roundtrip() {
        let slot = uuid::Uuid::new_v4().to_string();
        let service = "dev.panetide.test";
        assert!(super::read(service, &slot).unwrap().is_none());
        super::save(service, &slot, b"local\0test").unwrap();
        assert_eq!(
            super::read(service, &slot).unwrap().unwrap(),
            b"local\0test"
        );
        super::save(service, &slot, b"another").unwrap();
        assert_eq!(super::read(service, &slot).unwrap().unwrap(), b"another");
        super::remove(service, &slot).unwrap();
        assert!(super::read(service, &slot).unwrap().is_none());
    }
}
