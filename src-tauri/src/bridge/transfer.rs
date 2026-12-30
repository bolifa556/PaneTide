//! Approval metadata for the exact worker shipped by this installation.
//! An arbitrary shell command with similar arguments must remain visible in full.
use serde::Serialize;
use std::sync::LazyLock;

#[derive(Clone, Serialize)]
pub(super) struct Transfer {
    pub write: bool,
    recursive: bool,
    path: String,
    basename: String,
}

fn quote(word: &str) -> String {
    if !word.is_empty()
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b))
    {
        return word.to_owned();
    }
    format!("'{}'", word.replace('\'', "'\"'\"'"))
}

static PREFIX: LazyLock<Option<String>> = LazyLock::new(|| {
    // Keep the worker in one place. Parsing a different release falls back
    // to showing the original command, with its normal approval requirement.
    let (_, source) = include_str!("../panetide_cli.py").split_once("COPY_WORKER = r\"\"\"")?;
    let (script, _) = source.split_once("\"\"\"")?;
    Some(format!("python3 -I -c {} ", quote(script)))
});

pub(super) fn describe(command: &str) -> Option<Transfer> {
    if !command.starts_with("python3 -I -c ") {
        return None;
    }
    let tail = command.strip_prefix(PREFIX.as_deref()?)?;
    let parts = shell_words::split(tail).ok()?;
    let [direction, path, recursive, basename] = parts.as_slice() else {
        return None;
    };
    if !matches!(direction.as_str(), "read" | "write")
        || !matches!(recursive.as_str(), "0" | "1")
        || path.is_empty()
        || basename.is_empty()
        || basename.contains('/')
        || matches!(basename.as_str(), "." | "..")
        || parts.iter().any(|p| {
            p.chars().any(|c| {
                c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
        })
        || parts.iter().map(|p| quote(p)).collect::<Vec<_>>().join(" ") != tail
    {
        return None;
    }
    Some(Transfer {
        write: direction == "write",
        recursive: recursive == "1",
        path: path.clone(),
        basename: basename.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transfer_metadata_requires_the_exact_bundled_command() {
        let prefix = PREFIX.as_deref().unwrap();
        let path = "/tmp/文 档's.md";
        let command = format!("{prefix}write {} 0 notes.md", quote(path));
        let row = describe(&command).unwrap();
        assert!(row.write);
        assert_eq!(row.path, path);
        assert!(
            describe(&format!("{prefix}read /tmp/dir 1 dir"))
                .unwrap()
                .recursive
        );
        for invalid in [
            format!("{command} && pwd"),
            format!("{command};pwd"),
            format!("{command} > f"),
            format!("{command}\n"),
            format!("{prefix}write $HOME/file 1 a"),
            format!("{prefix}write /tmp/file 1 $(id)"),
            command.replacen("import os", "print('x');import os", 1),
        ] {
            assert!(describe(&invalid).is_none())
        }
    }
}
