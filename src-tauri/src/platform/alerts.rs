//! OS notifications contain only the built-in agent label and event category.
//! The random routing key is meaningless outside the active PaneTide session.
use uuid::Uuid;
type Alert = (Uuid, Option<(&'static str, &'static str)>);
fn open(key: Uuid) {
    if let Some(app) = crate::APP.get() {
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || crate::background::reveal(&ui, key));
    }
}
pub fn send(value: Alert) -> bool {
    crate::APP.get().is_some_and(|app| {
        app.run_on_main_thread(move || native::notify(value))
            .is_ok()
    })
}

#[cfg(target_os = "linux")]
mod native {
    use super::*;
    use gtk::{
        gio,
        glib::{self, variant::ToVariant, Variant},
    };
    use std::{cell::RefCell, collections::HashMap, rc::Rc};
    use tokio::sync::mpsc;
    const API: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";
    thread_local! {
        static QUEUE:RefCell<Option<mpsc::UnboundedSender<Alert>>>=const{RefCell::new(None)};
    }
    pub fn notify(value: Alert) {
        QUEUE.with_borrow_mut(|slot| {
            if slot.as_ref().is_none_or(|s| s.is_closed()) {
                if value.1.is_none() {
                    return;
                }
                let (tx, rx) = mpsc::unbounded_channel();
                *slot = Some(tx);
                glib::MainContext::default().spawn_local(deliver(rx));
            }
            let _ = slot.as_ref().unwrap().send(value);
        });
    }
    async fn deliver(mut rx: mpsc::UnboundedReceiver<Alert>) {
        let Ok(conn) = gio::bus_get_future(gio::BusType::Session).await else {
            return;
        };
        let rows = Rc::new(RefCell::new(HashMap::<Uuid, u32>::new()));
        let lookup = rows.clone();
        let _subscription = conn.subscribe_to_signal(
            Some(API),
            Some(API),
            None,
            Some(PATH),
            None,
            gio::DBusSignalFlags::NONE,
            move |s| {
                let (id, click) = match s.signal_name {
                    "ActionInvoked" => match s.parameters.get::<(u32, String)>() {
                        Some((n, k)) if k == "default" => (n, true),
                        _ => return,
                    },
                    "NotificationClosed" => match s.parameters.get::<(u32, u32)>() {
                        Some((n, _)) => (n, false),
                        _ => return,
                    },
                    _ => return,
                };
                let key = lookup
                    .borrow()
                    .iter()
                    .find_map(|(k, v)| (*v == id).then_some(*k));
                if let Some(k) = key {
                    lookup.borrow_mut().remove(&k);
                    if click {
                        open(k)
                    }
                }
            },
        );
        // Serialize replacement and dismissal on the GTK context so a late
        // Notify reply cannot revive a notification for an already-open chat.
        while let Some((key, item)) = rx.recv().await {
            let old = rows.borrow_mut().remove(&key).unwrap_or(0);
            let (method, params) = if let Some((title, text)) = item {
                let hints = HashMap::<String, Variant>::new();
                (
                    "Notify",
                    (
                        "PaneTide",
                        old,
                        "",
                        title,
                        text,
                        vec!["default", "打开"],
                        hints,
                        -1i32,
                    )
                        .to_variant(),
                )
            } else if old != 0 {
                ("CloseNotification", (old,).to_variant())
            } else {
                continue;
            };
            let value = conn
                .call_future(
                    Some(API),
                    PATH,
                    API,
                    method,
                    Some(&params),
                    None,
                    gio::DBusCallFlags::NONE,
                    3000,
                )
                .await;
            if let Some((n,)) = value.ok().and_then(|v| v.get::<(u32,)>()) {
                rows.borrow_mut().insert(key, n);
            }
        }
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};
    use windows::{
        core::{IInspectable, HSTRING},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
    };
    use winreg::{
        enums::{HKEY_CURRENT_USER, REG_CREATED_NEW_KEY},
        RegKey,
    };
    const ID: &str = "dev.panetide.desktop";
    const REG: &str = r"Software\Classes\AppUserModelId\dev.panetide.desktop";
    thread_local! {
        static ACTIVE:RefCell<HashMap<Uuid,ToastNotification>>=RefCell::new(HashMap::new());
    }
    fn identity() -> std::io::Result<()> {
        let (entry, status) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(REG)?;
        if status == REG_CREATED_NEW_KEY {
            entry.set_value("DisplayName", &"PaneTide")?;
            entry.set_value("PaneTideOwner", &ID)?;
        }
        Ok(())
    }
    pub fn unregister() {
        let hk = RegKey::predef(HKEY_CURRENT_USER);
        let Ok(k) = hk.open_subkey(REG) else { return };
        if k.get_value::<String, _>("PaneTideOwner").ok().as_deref() == Some(ID)
            && k.get_value::<String, _>("DisplayName").ok().as_deref() == Some("PaneTide")
            && k.enum_values().count() == 2
            && k.enum_keys().next().is_none()
        {
            let _ = hk.delete_subkey(REG);
        }
    }
    pub fn notify((id, item): Alert) {
        let old = ACTIVE.with_borrow_mut(|table| table.remove(&id));
        if old.is_none() && item.is_none() {
            return;
        }
        if identity().is_err() {
            return;
        }
        let _ = show(id, old, item);
    }
    fn show(
        id: Uuid,
        old: Option<ToastNotification>,
        item: Option<(&str, &str)>,
    ) -> windows::core::Result<()> {
        let app_id = HSTRING::from(ID);
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id)?;
        if let Some(old) = old {
            let _ = notifier.Hide(&old);
        }
        let Some((title, text)) = item else {
            return Ok(());
        };
        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from(format!(r#"<toast><visual><binding template="ToastGeneric"><text>{title}</text><text>{text}</text></binding></visual></toast>"#)))?;
        let toast = ToastNotification::CreateToastNotification(&xml)?;
        toast.SetTag(&HSTRING::from(id.simple().to_string()))?;
        toast.SetGroup(&HSTRING::from("tasks"))?;
        toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
            move |_, _| {
                open(id);
                Ok(())
            },
        ))?;
        notifier.Show(&toast)?;
        ACTIVE.with_borrow_mut(|table| table.insert(id, toast));
        Ok(())
    }
}
#[cfg(windows)]
pub use native::unregister;
