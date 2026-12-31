//! Small console-side adapter for ConPTY and redirected standard handles.
//! It can redeem one launch ticket. The command and the SSH credentials stay
//! in the desktop process, including commands larger than CreateProcessW allows.
use std::{
    io::{self, Read, Write},
    net::{Shutdown, TcpStream},
    path::Path,
    sync::{Arc, Condvar, Mutex},
    thread,
};
use uuid::Uuid;

fn dial(path: &Path) -> io::Result<TcpStream> {
    let info = std::fs::read_to_string(path)?;
    let (port, key) = info.split_once('\n').ok_or(io::ErrorKind::InvalidData)?;
    if key.len() != 32 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut p = TcpStream::connect((
        "127.0.0.1",
        port.parse::<u16>()
            .map_err(|_| io::ErrorKind::InvalidData)?,
    ))?;
    p.set_nodelay(true)?;
    p.write_all(key.as_bytes())?;
    Ok(p)
}
fn packet(peer: &mut TcpStream, tag: u8, data: &[u8]) -> io::Result<()> {
    peer.write_all(&[tag])?;
    peer.write_all(&(data.len() as u32).to_be_bytes())?;
    peer.write_all(data)
}
#[cfg(windows)]
fn console(tty: bool, peer: &mut TcpStream) -> io::Result<()> {
    if !tty {
        return Ok(());
    }
    use windows_sys::Win32::System::Console::*;
    // SAFETY: inherited standard handles belong to this short-lived ConPTY client.
    unsafe {
        let r = GetStdHandle(STD_INPUT_HANDLE);
        let w = GetStdHandle(STD_OUTPUT_HANDLE);
        SetConsoleCP(65001);
        SetConsoleOutputCP(65001);
        SetConsoleMode(r, ENABLE_VIRTUAL_TERMINAL_INPUT | ENABLE_WINDOW_INPUT);
        SetConsoleMode(
            w,
            ENABLE_PROCESSED_OUTPUT
                | ENABLE_VIRTUAL_TERMINAL_PROCESSING
                | DISABLE_NEWLINE_AUTO_RETURN,
        );
        let mut info = CONSOLE_SCREEN_BUFFER_INFO::default();
        if GetConsoleScreenBufferInfo(w, &mut info) != 0 {
            let rc = info.srWindow;
            packet(
                peer,
                b'S',
                &[
                    (rc.Bottom - rc.Top + 1).to_be_bytes(),
                    (rc.Right - rc.Left + 1).to_be_bytes(),
                ]
                .concat(),
            )?;
        }
    }
    Ok(())
}
#[cfg(windows)]
fn keys(peer: &mut TcpStream) -> io::Result<()> {
    use windows_sys::Win32::System::Console::*;
    let mut units = Vec::new();
    loop {
        let mut records = [INPUT_RECORD::default(); 128];
        let mut n = 0;
        // SAFETY: the output array is correctly sized. Read the tagged union
        // only for the matching input record type.
        unsafe {
            if ReadConsoleInputW(
                GetStdHandle(STD_INPUT_HANDLE),
                records.as_mut_ptr(),
                records.len() as u32,
                &mut n,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            for rec in &records[..n as usize] {
                if rec.EventType as u32 == WINDOW_BUFFER_SIZE_EVENT {
                    let size = rec.Event.WindowBufferSizeEvent.dwSize;
                    packet(
                        peer,
                        b'S',
                        &[size.Y.to_be_bytes(), size.X.to_be_bytes()].concat(),
                    )?;
                } else if rec.EventType as u32 == KEY_EVENT {
                    let key = rec.Event.KeyEvent;
                    if key.bKeyDown != 0 && key.uChar.UnicodeChar != 0 {
                        units.extend(std::iter::repeat_n(
                            key.uChar.UnicodeChar,
                            (key.wRepeatCount as usize).clamp(1, 128),
                        ));
                    }
                }
            }
        }
        let end =
            units.len() - usize::from(units.last().is_some_and(|v| (0xd800..=0xdbff).contains(v)));
        if end > 0 {
            packet(
                peer,
                b'I',
                String::from_utf16_lossy(&units[..end]).as_bytes(),
            )?;
            units.drain(..end);
        }
    }
}
fn run() -> io::Result<u8> {
    let mut args = std::env::args_os().skip(1);
    let path = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    let mut io = dial(Path::new(&path))?;
    let mut tx = io.try_clone()?;
    if args.len() == 0 {
        thread::spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut tx);
            let _ = tx.shutdown(Shutdown::Write);
        });
        io::copy(&mut io, &mut io::stdout().lock())?;
        return Ok(0);
    }
    let ticket = Uuid::parse_str(&args.next().unwrap().to_string_lossy())
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    io.write_all(ticket.as_bytes())?;
    #[cfg(windows)]
    let tty = args.next().is_some_and(|s| s == "tty");
    #[cfg(windows)]
    console(tty, &mut io)?;
    let window = Arc::new((Mutex::new(0usize), Condvar::new()));
    let waiting = window.clone();
    thread::spawn(move || -> io::Result<()> {
        #[cfg(windows)]
        if tty {
            use std::io::IsTerminal;
            if io::stdin().is_terminal() {
                return keys(&mut tx);
            }
        }
        let mut buf = [0; 32768];
        let mut stdin = io::stdin().lock();
        loop {
            let n = stdin.read(&mut buf)?;
            if n == 0 {
                return packet(&mut tx, b'Z', &[]);
            }
            let (lock, ready) = &*waiting;
            let mut pending = lock.lock().unwrap();
            while *pending >= 1024 * 1024 {
                pending = ready.wait(pending).unwrap()
            }
            *pending += n;
            drop(pending);
            packet(&mut tx, b'I', &buf[..n])?;
        }
    });
    let mut buf = [0; 65536];
    loop {
        let mut head = [0; 5];
        io.read_exact(&mut head)?;
        let n = u32::from_be_bytes(head[1..].try_into().unwrap()) as usize;
        let data = buf.get_mut(..n).ok_or(io::ErrorKind::InvalidData)?;
        io.read_exact(data)?;
        match head[0] {
            b'O' => {
                let mut out = io::stdout().lock();
                out.write_all(data)?;
                out.flush()?;
            }
            b'E' => {
                let mut err = io::stderr().lock();
                err.write_all(data)?;
                err.flush()?;
            }
            b'X' if n == 1 => return Ok(data[0]),
            b'W' if n == 4 => {
                let count = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
                let mut used = window.0.lock().unwrap();
                *used = used.saturating_sub(count);
                window.1.notify_one();
            }
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
    }
}
#[cfg(windows)]
mod dpapi;

// The same small, console-aware launcher accompanies managed npm programs.
// Resolve the entry relative to its own installation and let Node receive
// an argument vector, never a string substituted into cmd.exe.
#[cfg(windows)]
fn managed() -> io::Result<Option<i32>> {
    use std::process::Command;
    let exe = std::env::current_exe()?;
    let dir = exe.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let name = exe.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let script = match name {
        "codex" => "@openai/codex/bin/codex.js",
        "qoder" => "@qoder-ai/qodercli/bundle/qoder-npm-dispatcher.cjs",
        "dsh" => "@deepseek-ai/dsh/lib/bin.js",
        _ => return Ok(None),
    };
    let root = dir.join("node_modules");
    let entry = root.join(script);
    if !entry.is_file() || entry.is_symlink() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let node = std::env::var_os("PANETIDE_NODE")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .or_else(|| {
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .filter(|p| p.is_absolute())
                .map(|p| p.join("node.exe"))
                .find(|p| p.is_file())
        })
        .ok_or(io::ErrorKind::NotFound)?;
    let mut child = Command::new(node);
    child.arg(entry).args(std::env::args_os().skip(1));
    if name == "dsh" {
        let file = dir.join(".provider-key");
        if file.is_file() && !file.is_symlink() {
            let key = zeroize::Zeroizing::new(dpapi::transform(&std::fs::read(file)?, false)?);
            child.env(
                "DEEPSEEK_API_KEY",
                std::str::from_utf8(&key).map_err(|_| io::ErrorKind::InvalidData)?,
            );
        }
    }
    Ok(Some(child.status()?.code().unwrap_or(1)))
}
fn main() {
    #[cfg(windows)]
    match managed() {
        Ok(Some(code)) => std::process::exit(code),
        Err(_) => std::process::exit(126),
        _ => {}
    }
    std::process::exit(i32::from(run().unwrap_or(255)))
}
