//! Wait on a listener and a private cancellation descriptor in the same
//! system call. No periodic wake-up and no self-connect at teardown.
use std::{
    io,
    os::{fd::AsRawFd, unix::net::UnixStream},
    time::Instant,
};

pub struct Wake(UnixStream);
pub struct Wait(UnixStream);
pub fn pair() -> Result<(Wake, Wait), String> {
    UnixStream::pair()
        .map(|(a, b)| (Wake(a), Wait(b)))
        .map_err(|e| e.to_string())
}
impl Drop for Wake {
    fn drop(&mut self) {
        let _ = self.0.shutdown(std::net::Shutdown::Both);
    }
}
impl Wait {
    pub fn readable(&self, listener: &impl AsRawFd, deadline: Option<Instant>) -> bool {
        let mut events = [listener.as_raw_fd(), self.0.as_raw_fd()].map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        loop {
            let timeout = deadline
                .map(|t| {
                    t.saturating_duration_since(Instant::now())
                        .as_millis()
                        .min(i32::MAX as u128) as i32
                })
                .unwrap_or(-1);
            // SAFETY: both borrowed descriptors and this fixed array outlive poll.
            let n = unsafe { libc::poll(events.as_mut_ptr(), events.len() as _, timeout) };
            if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return n > 0 && events[1].revents == 0 && (events[0].revents & libc::POLLIN) != 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wake_on_data_deadline_or_shutdown() {
        use std::io::Write;
        let (wake, wait) = pair().unwrap();
        let (mut w, r) = UnixStream::pair().unwrap();
        assert!(!wait.readable(
            &r,
            Some(Instant::now() + std::time::Duration::from_millis(5))
        ));
        w.write_all(b"x").unwrap();
        assert!(wait.readable(&r, None));
        drop(wake);
        assert!(!wait.readable(&r, None));
    }
}
