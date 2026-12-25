//! Exact text that a person reads before a local MCP server may run.
//!
//! Desktop shows this text and the server of the user compares its digest, so both
//! must build it here. It holds the command and the whole content of every file of
//! the server. Each file starts with its size, so that two servers never share a text.
use std::{collections::BTreeMap, fmt::Write};

/// Longest text that still can be reviewed.
pub const MAX_REVIEW_BYTES: usize = 64 * 1024;

/// One packaged file of a server.
#[derive(Debug, Clone, Copy)]
pub struct File<'a> {
    /// Exact content.
    pub bytes: &'a [u8],
    /// Whether the archive marks it executable.
    pub executable: bool,
}

/// Text that shows as itself: ASCII, letters and digits. This refuses more than it
/// must, such as typographic quotes, rather than list every invisible character.
pub fn is_visible(c: char) -> bool {
    // Letters for Unicode, but drawn as nothing.
    let filler = ['\u{115f}', '\u{1160}', '\u{3164}', '\u{ffa0}'].contains(&c);
    c.is_ascii_graphic() || " \n\t".contains(c) || (c.is_alphanumeric() && !filler)
}

/// `None` if the program is not a packaged file, if a file is missing or cannot be
/// read by a person, or if the text is too long.
///
/// Like Argentic, accept a packaged executable, or `sh` followed by a packaged script.
pub fn local_server(command: &[String], files: &BTreeMap<&str, File<'_>>) -> Option<String> {
    let packaged = |argument: &str| files.get(argument.strip_prefix("./").unwrap_or(argument));
    let program = command.first()?;
    let known = match program.as_str() {
        "sh" | "/bin/sh" => packaged(command.get(1)?).is_some(),
        program => {
            packaged(program).is_some_and(|file| file.executable && file.bytes.starts_with(b"#!/"))
        }
    };
    // One line each: a name cannot imitate another part of the text.
    let one_line = |text: &str| text.chars().all(|c| is_visible(c) && !"\n\t".contains(c));
    if !known || !command.iter().all(|argument| one_line(argument)) {
        return None;
    }
    let mut text = serde_json::to_string(command).ok()?;
    for (name, file) in files {
        let content = std::str::from_utf8(file.bytes).ok()?;
        if !one_line(name) || !content.chars().all(is_visible) {
            return None;
        }
        let mode = if file.executable { "executable, " } else { "" };
        write!(
            text,
            "\n\n--- {name} ({mode}{} bytes)\n{content}",
            content.len()
        )
        .ok()?;
        if text.len() > MAX_REVIEW_BYTES {
            return None;
        }
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(command: &[&str], files: &[(&'static str, &'static str, bool)]) -> Option<String> {
        let command: Vec<_> = command.iter().map(|part| (*part).to_owned()).collect();
        let files = files.iter().map(|(name, content, executable)| {
            let bytes = content.as_bytes();
            let executable = *executable;
            (*name, File { bytes, executable })
        });
        local_server(&command, &files.collect())
    }

    #[test]
    fn the_whole_server_is_shown() {
        assert_eq!(
            text(
                &["sh", "./serve.sh", "--fast"],
                &[("lib.sh", "true\n", false), ("serve.sh", ". ./lib.sh", false)]
            )
            .unwrap(),
            "[\"sh\",\"./serve.sh\",\"--fast\"]\n\n--- lib.sh (5 bytes)\ntrue\n\n\n--- serve.sh (10 bytes)\n. ./lib.sh"
        );
        let direct = text(&["serve"], &[("serve", "#!/usr/bin/python3\n", true)]);
        assert!(direct.unwrap().contains("--- serve (executable, 19 bytes)"));
    }

    #[test]
    fn two_servers_never_share_a_text() {
        // The second file of one is the content of the first file of the other.
        let one = text(&["sh", "a"], &[("a", "x\n\n--- b (1 bytes)\ny", false)]);
        let two = text(&["sh", "a"], &[("a", "x", false), ("b", "y", false)]);
        assert_ne!(one.unwrap(), two.unwrap());
    }

    #[test]
    fn what_a_person_cannot_read_or_the_archive_does_not_hold_is_refused() {
        let long = "x".repeat(MAX_REVIEW_BYTES);
        let long: &'static str = Box::leak(long.into_boxed_str());
        for (command, files) in [
            (&[][..], &[("a", "x", true)][..]),
            (&["node", "a"], &[("a", "x", true)]),
            (&["/usr/bin/python3", "a"], &[("a", "x", true)]),
            (&["sh", "-c", "true"], &[("a", "x", true)]),
            (&["sh"], &[("a", "x", true)]),
            // Not executable, then a program without an absolute interpreter.
            (&["a"], &[("a", "#!/bin/sh\n", false)]),
            (&["a"], &[("a", "#!sh\n", true)]),
            (&["sh", "a", "x\n--- b"], &[("a", "x", false)]),
            (&["sh", "a"], &[("a", "x\u{202e}y", false)]),
            (&["sh", "a"], &[("a", "x", false), ("b\nc", "x", false)]),
            (&["sh", "a"], &[("a", long, false)]),
        ] {
            assert_eq!(text(command, files), None, "{command:?}");
        }
    }
}
