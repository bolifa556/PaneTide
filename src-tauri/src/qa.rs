//! Debug-only native WebKit integration driver. Uses a fresh PaneTide account on an explicitly selected host.
use crate::{terminal, Desktop};
use std::{
    ffi::{c_char, c_void, CString},
    path::PathBuf,
    thread,
    time::Duration,
};
use tauri::{App, Listener, Manager};

use std::sync::atomic::{AtomicUsize, Ordering};
pub static MODEL_QUERIES: AtomicUsize = AtomicUsize::new(0);
pub static CACHED_CHOICES: AtomicUsize = AtomicUsize::new(0);

extern "C" {
    fn panetide_resize_probe(view: *mut c_void);
    fn panetide_press_probe(view: *mut c_void);
    fn panetide_snapshot(view: *mut c_void, path: *const c_char);
}
#[path = "qa_offline.rs"]
mod offline;
#[path = "qa_structured.rs"]
mod structured;

pub fn disposable() -> bool {
    std::env::var_os("PANETIDE_OFFLINE_QA").is_some()
        || std::env::var_os("PANETIDE_TEST_STRUCTURED").is_some()
}
pub fn terminal_history(mut auth: crate::profile::Auth) -> Result<crate::profile::Auth, String> {
    if std::env::var_os("PANETIDE_TEST_STRUCTURED").is_some() {
        if !auth.conn.profile.account.starts_with("panetideqa-") {
            return Err("实机检查只能使用临时账号".into());
        }
        return Ok(auth);
    }
    if !auth.conn.profile.chats.is_empty() || !auth.conn.profile.account.starts_with("panetideqa-")
    {
        return Err("原生终端测试需要空白的独立账户".into());
    }
    let count = if matches!(
        std::env::var("PANETIDE_TEST_PERF").as_deref(),
        Ok("yes" | "audit")
    ) {
        9
    } else if std::env::var_os("PANETIDE_TEST_PLUGINS").is_some()
        || std::env::var_os("PANETIDE_TEST_COMPOSE").is_some()
        || std::env::var_os("PANETIDE_TEST_SWITCH").is_some()
    {
        1
    } else {
        2
    };
    for _ in 0..count {
        auth.seed_terminal()?;
    }
    Ok(auth)
}
pub fn install(app: &App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let root = PathBuf::from(std::env::var("PANETIDE_TEST_SHOTS")?);
    if std::env::var_os("PANETIDE_OFFLINE_QA").is_some() {
        return offline::install(app, root);
    }
    if std::env::var_os("PANETIDE_TEST_STRUCTURED").is_some() {
        return structured::install(app, root);
    }
    let host = std::env::var("PANETIDE_TEST_HOST")?;
    if !crate::ssh::safe_host(&host) {
        return Err("Invalid test alias".into());
    }
    let name = format!("panetideqa-{}", uuid::Uuid::new_v4().simple());
    let data = std::env::temp_dir().join(&name);
    crate::station::Station::load(data.clone())?.update(|s| {
        s.username = Some(name.clone());
        Ok(())
    })?;
    std::fs::create_dir_all(&root)?;
    println!("QA START {name}");
    let handle = app.handle().clone();
    let expected = name.clone();
    let tmp = data.clone();
    app.listen("panetide-qa",move |event|{
    let act:String=serde_json::from_str(event.payload()).unwrap_or_default();
    println!("QA {}",act.chars().take(230).collect::<String>());
    if let Some(shot)=act.strip_prefix("shot:"){
        if shot.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-'){
            let dst=CString::new(root.join(format!("{shot}.png")).to_string_lossy().as_ref()).unwrap();
            let _=handle.get_webview_window("main").unwrap().with_webview(move|view|unsafe{panetide_snapshot(view.inner(),dst.as_ptr())});
        }
    }else if act=="press-probe"{
        let _=handle.get_webview_window("main").unwrap().with_webview(|view|unsafe{panetide_press_probe(view.inner())});
    }else if act=="resize-probe"{
        let _=handle.get_webview_window("main").unwrap().with_webview(|view|unsafe{panetide_resize_probe(view.inner())});
    }else if act=="drop-test-link"{
        let d=crate::servers::entries(&handle.state::<Desktop>()).into_iter().next().unwrap_or_default();
        let active=d.session.lock().unwrap();
        if active.as_ref().is_some_and(|a|a.conn.profile.account==expected) {
            d.bridge.simulate_lost_link();
            let _=handle.get_webview_window("main").unwrap().eval("window.dispatchEvent(new Event('online'))");
        }
    }else if act=="tray-test"{
        let app=handle.clone();
        thread::spawn(move||{
            let w=app.get_webview_window("main").unwrap();
            let _=w.close();
            thread::sleep(Duration::from_millis(900));
            let hidden=w.is_visible().ok()==Some(false)&&app.tray_by_id("panetide").is_some();
            crate::background::show(&app);
            thread::sleep(Duration::from_millis(450));
            let ok=hidden&&w.is_visible().ok()==Some(true);
            println!("QA hidden and restored: {ok}");
            let _=w.eval(format!("window.trayResult={}",if ok{1}else{-1}));
        });
    }else if act=="peer-on" || act=="peer-off" {
        let h=handle.clone();
        let account=expected.clone();
        thread::spawn(move||{
          let result=crate::bridge::peers::verify_remote(&h,&account,act=="peer-on");
          println!("QA {act} verification {result:?}");
          let _=h.get_webview_window("main").unwrap().eval(format!("window.peerResult={}",if result.is_ok(){1}else{-1}));
        });
    }else if act.starts_with("test:"){
        let h=handle.clone();
        thread::spawn(move||{
          let d=crate::servers::entries(&h.state::<Desktop>()).into_iter().next().unwrap_or_default();
          let c=d.session.lock().unwrap().as_ref().unwrap().conn.clone();
          let chat=c.profile.chats[0].id;
          let host_op=format!("server {} pwd",c.device.route);
          let op=match act.as_str(){"test:info"=>"info","test:help"=>"help","test:host"=>&host_op,_=>return};
          let cmd=c.target.inside(&format!("~/.panetide/bin/panetide --chat {chat} {op}"));
          let status=if c.target.run_bounded(&cmd,vec![],90).is_ok_and(|text|if act=="test:host"{text.trim()==c.profile.chats[0].cwd}else{!text.trim().is_empty()}){"ok"}else{"failed"};
          println!("CLI {act} {status}");
          let _=h.get_webview_window("main").unwrap().eval(format!("window.qaResult={status:?}"));
        });
    }else if act=="end"||act.starts_with("fail:"){
       let app=handle.clone();
       let expected=expected.clone();
       let tmp=tmp.clone();
       thread::spawn(move||{
         let d=crate::servers::entries(&app.state::<Desktop>()).into_iter().next().unwrap_or_default();
         let auth=d.session.lock().unwrap().clone();
         let mut passed = act=="end";
         let models=CACHED_CHOICES.load(Ordering::Relaxed);
         let reads=MODEL_QUERIES.load(Ordering::Relaxed);
         println!("QA cached models on login: {models}, additional catalog requests: {reads}");
         if reads > usize::from(models==0) && std::env::var("PANETIDE_TEST_PLUGINS").is_err(){passed=false}
         if passed {
           if let Some(auth)=&auth{
             match terminal::check_shared_backend(&auth.conn){
               Ok(result)=>println!("{}", result.trim()),
               Err(e)=>{passed=false;eprintln!("Backend check: {e}")}
             }
           }
         }
         if passed && d.bridge.online() && std::env::var("PANETIDE_TEST_PERF").is_err(){
           if let Some(auth)=&auth{
             let c=&auth.conn;
             assert_eq!(c.profile.account,expected);
             let _=app.get_webview_window("main").unwrap().close();
             thread::sleep(Duration::from_millis(200));
             let kept=d.bridge.online() && crate::background::hidden(&d);
             println!("QA hidden window kept its connection: {kept}");
             if !kept{passed=false}
           }
         }
         d.session.lock().unwrap().take();
         d.pool.close_all();d.bridge.shutdown();crate::local_tools::close_browser(&app);
         if let Some(auth)=auth{
            let c=&auth.conn;
            assert_eq!(c.profile.account,expected);
            if crate::profile::remember::forget(c.device.id).is_err(){passed=false}
            for h in &c.profile.chats{let _=c.target.run(&terminal::stop_command(c,h.id,d.pool.owner()).unwrap(),vec![]);}
            if let Err(e)=terminal::cleanup_test_sessions(c){passed=false;eprintln!("Test session cleanup: {e}");}
            crate::runtime::cleanup(c);
            let path="~/.panetide/users";
            let res=c.target.run(&format!("cd {path}/{expected} && rm -f -- profile.json index.db && cd .. && rmdir {expected}"),vec![]);
            if res.is_err(){passed=false;eprintln!("Test account cleanup failed")}

         }
         let _=std::fs::remove_dir_all(tmp);
         app.exit(if passed{0}else{1})
       });
    }
 });
    let win = app.get_webview_window("main").unwrap();
    let audit = std::env::var("PANETIDE_TEST_PERF").as_deref() == Ok("audit");
    let perf = audit || std::env::var("PANETIDE_TEST_PERF").as_deref() == Ok("yes");
    if perf {
        win.set_resizable(false)?;
        win.set_title("PaneTide · 性能测试")?;
    }
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1550));
        let js = include_str!("../qa/workspace.js")
            .replace("__QA_HOST__", &host)
            .replace("__QA_NAME__", &name)
            .replace(
                "__QA_PROGRAM__",
                &std::env::var("PANETIDE_QA_PROGRAM")
                    .unwrap_or_else(|_| "/usr/local/bin/codex".into()),
            );
        let calculator = std::env::var("PANETIDE_TEST_CALCULATOR").as_deref() == Ok("yes");
        let plugins = std::env::var("PANETIDE_TEST_PLUGINS").as_deref() == Ok("yes");
        let compose = std::env::var("PANETIDE_TEST_COMPOSE").as_deref() == Ok("yes");
        let switch = std::env::var("PANETIDE_TEST_SWITCH").as_deref() == Ok("yes");
        win.eval(format!(
            "window.pluginsTest={plugins};window.composeTest={compose};window.switchTest={switch};window.perf={perf};window.audit={audit};window.testCalculator={calculator};{js}"
        ))
        .unwrap();
        for i in 0..85 {
            thread::sleep(Duration::from_secs(5));
            let _=win.eval(format!(r#"window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{{event:"panetide-qa",payload:"tick{i}: "+document.visibilityState+' terminals:'+document.querySelectorAll('.termhost').length+' rows:'+document.querySelectorAll('.xterm-rows>div').length}})"#));
            if !perf && i == 2 {
                let _=win.eval(r#"window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{event:"panetide-qa",payload:"shot:native-mid"})"#);
            }
        }
        let _=win.eval(r#"window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{event:"panetide-qa",payload:"fail:timeout"})"#);
    });
    Ok(data)
}
