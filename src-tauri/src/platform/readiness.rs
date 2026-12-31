//! Wait for socket data or teardown without an idle polling timer.
use std::{
    net::{TcpListener, TcpStream},
    os::windows::io::AsRawSocket,
    time::Instant,
};
use windows_sys::Win32::Networking::WinSock::{WSAPoll, POLLIN, WSAPOLLFD};

pub struct Wake(TcpStream);
pub struct Wait(TcpStream);
pub fn pair() -> Result<(Wake, Wait), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let sender = TcpStream::connect(listener.local_addr().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let source = sender.local_addr().map_err(|e| e.to_string())?;
    loop {
        let (peer, addr) = listener.accept().map_err(|e| e.to_string())?;
        if addr == source {
            return Ok((Wake(sender), Wait(peer)));
        }
    }
}
impl Drop for Wake {
    fn drop(&mut self) {
        let _ = self.0.shutdown(std::net::Shutdown::Both);
    }
}
impl Wait {
    pub fn readable(&self, listener: &impl AsRawSocket, deadline: Option<Instant>) -> bool {
        let mut events = [listener.as_raw_socket(), self.0.as_raw_socket()].map(|fd| WSAPOLLFD {
            fd: fd as _,
            events: POLLIN,
            revents: 0,
        });
        let timeout = deadline
            .map(|d| {
                d.saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(i32::MAX as u128) as i32
            })
            .unwrap_or(-1);
        // SAFETY: both borrowed socket handles and the descriptor array live through WSAPoll.
        let n = unsafe { WSAPoll(events.as_mut_ptr(), 2, timeout) };
        n > 0 && events[1].revents == 0 && events[0].revents & POLLIN != 0
    }
}
