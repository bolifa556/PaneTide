// Decisions are made on the executing computer, including relayed requests.
use super::*;
#[derive(Default, Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Ask,
    #[default]
    Risk,
    Allow,
}

pub(super) fn ask(mode: Mode, call: &Call) -> bool {
    match mode {
        Mode::Ask => true,
        Mode::Allow => false,
        Mode::Risk => {
            call.args["mode"] != "exec" || !call.args["command"].as_str().is_some_and(read_only)
        }
    }
}
// A small allowlist, never a blacklist of substrings. No shell syntax,
// arbitrary paths, interpreters, Git aliases or environment assignments.
fn read_only(command: &str) -> bool {
    if !command
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b" ._-".contains(&b))
    {
        return false;
    }
    let mut words = command.split_ascii_whitespace();
    match words.next() {
        Some("pwd" | "hostname" | "whoami") => words.next().is_none(),
        Some("uname") => words.all(|s| matches!(s, "-a" | "-m" | "-s" | "-r")),
        Some("ls") => words.all(|s| {
            s == "."
                || s.strip_prefix('-')
                    .is_some_and(|o| !o.is_empty() && o.bytes().all(|b| b"alAh1t".contains(&b)))
        }),
        _ => false,
    }
}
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
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_policy_never_auto_approves_ambiguous_requests() {
        for c in ["pwd", "ls -la", "hostname"] {
            assert!(read_only(c))
        }
        for c in [
            "ls; pwd",
            "pwd\nwhoami",
            "ls $(pwd)",
            "ls ~/.ssh",
            "hostname new",
            "sudo ls",
            "bash",
            "rm -rf .",
            "cat secrets",
        ] {
            assert!(!read_only(c))
        }
        let call = Call {
            chat_id: Uuid::nil(),
            tool: "terminal_connect".into(),
            args: json!({"mode":"pty"}),
        };
        assert!(ask(Mode::Risk, &call));
        assert!(ask(Mode::Ask, &call));
        assert!(!ask(Mode::Allow, &call))
    }
}
