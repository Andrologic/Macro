//! Hide the paths and the recognizable secrets of a text that leaves the space.
//!
//! An excerpt is left out as a whole. A complete text keeps the rest of its content,
//! and says that something was hidden. It is masked before it is cut into pages, so
//! that no page shows the end of a secret whose start is in the previous one.
use crate::connect::message::is_safe_text;

/// Neutral in every language of the interface.
pub(super) const MASK: &str = "•••";

const FOLDERS: [&str; 9] = [
    "/Users/",
    "/home/",
    "/private/",
    "/var/",
    "/tmp/",
    "/opt/",
    "/etc/",
    "/root/",
    "/Volumes/",
];

/// Start of a secret, and how many characters of a key must follow. The contract
/// refuses the first ones. The others are only known here.
const SECRETS: [(&str, usize); 16] = [
    ("ghp_", 0),
    ("gho_", 0),
    ("ghu_", 0),
    ("ghs_", 0),
    ("ghr_", 0),
    ("github_pat_", 0),
    ("sk-", 16),
    ("glpat-", 16),
    ("AKIA", 16),
    ("ASIA", 16),
    ("AIza", 30),
    ("xoxa-", 10),
    ("xoxb-", 10),
    ("xoxp-", 10),
    ("xoxr-", 10),
    ("xoxs-", 10),
];

/// Text that the contract accepts, and whether something was hidden. `root` is the
/// folder of the space.
pub(super) fn masked(text: &str, root: &str) -> (String, bool) {
    let mut shown = String::with_capacity(text.len());
    let (mut kept, mut at) = (0, 0);
    while let Some(c) = text[at..].chars().next() {
        let Some(found) = private(&text[at..], root) else {
            at += c.len_utf8();
            continue;
        };
        let (start, end) = match found {
            Found::Block(length) => (at, at + length),
            Found::Word => word(text, kept, at),
        };
        shown.push_str(&text[kept..start]);
        shown.push_str(MASK);
        (kept, at) = (end, end);
    }
    shown.push_str(&text[kept..]);
    // The contract decides in the end. Nothing is shown rather than too much.
    if !is_safe_text(&shown) || (!root.is_empty() && shown.contains(root)) {
        return (MASK.to_owned(), true);
    }
    (shown, kept > 0)
}

enum Found {
    /// This many bytes.
    Block(usize),
    /// Everything up to the spaces around it.
    Word,
}

/// Whether a path or a secret starts here.
fn private(rest: &str, root: &str) -> Option<Found> {
    let key = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
    let word = match *rest.as_bytes().first()? {
        b'-' => return private_key(rest),
        b'/' => {
            FOLDERS.iter().any(|folder| rest.starts_with(folder))
                || (root.len() > 1 && rest.starts_with(root))
        }
        letter if letter.is_ascii_alphabetic() => {
            rest[1..].starts_with(":\\")
                || rest.starts_with("file://")
                || token(rest)
                || SECRETS.iter().any(|(start, length)| {
                    rest.strip_prefix(start)
                        .is_some_and(|rest| rest.chars().take_while(|c| key(*c)).count() >= *length)
                })
        }
        _ => false,
    };
    word.then_some(Found::Word)
}

/// PEM block, until its last line or the end of the text.
fn private_key(rest: &str) -> Option<Found> {
    let title = rest.strip_prefix("-----BEGIN ")?;
    let (title, _) = title.split_once("-----")?;
    if title.len() > 64 || !title.contains("PRIVATE KEY") {
        return None;
    }
    let last = format!("-----END {title}-----");
    let length = rest.find(&last).map_or(rest.len(), |at| at + last.len());
    Some(Found::Block(length))
}

/// Signed web token: three parts, of which the first is a JSON object.
fn token(rest: &str) -> bool {
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    rest.starts_with("eyJ") && {
        let end = rest.find(|c| !part(c)).unwrap_or(rest.len());
        end >= 40 && rest[..end].matches('.').count() == 2
    }
}

/// Limits of the word at `at`, never before `from`. A quoted one may hold spaces.
fn word(text: &str, from: usize, at: usize) -> (usize, usize) {
    let quote = |c: char| matches!(c, '"' | '\'' | '`');
    let limit = |c: char| {
        c.is_whitespace() || c.is_control() || quote(c) || matches!(c, '«' | '»' | '<' | '>' | '|')
    };
    let start = text[from..at]
        .char_indices()
        .rev()
        .find(|(_, c)| limit(*c))
        .map_or(from, |(index, c)| from + index + c.len_utf8());
    let opened = text[from..start].chars().next_back().filter(|c| quote(*c));
    let line = text[at..].split(['\n', '\r']).next().unwrap_or_default();
    if let Some(length) = opened.and_then(|quote| line.find(quote)) {
        return (start, at + length);
    }
    let mut escaped = false;
    for (index, c) in text[at..].char_indices() {
        if limit(c) && !(escaped && c == ' ') {
            return (start, at + index);
        }
        escaped = c == '\\';
    }
    (start, text.len())
}

#[cfg(test)]
mod tests {
    use super::{masked, MASK};

    const ROOT: &str = "/srv/macro/space-1";

    #[test]
    fn only_paths_and_secrets_are_hidden() {
        let key = "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----";
        let jwt = format!(
            "eyJ{}.eyJ{}.{}",
            "a".repeat(20),
            "b".repeat(20),
            "c".repeat(20)
        );
        for (text, shown) in [
            (
                "Lu dans /home/alice/a.md, puis fini.",
                "Lu dans ••• puis fini.",
            ),
            (
                "Voir \"/home/alice/Mes documents/a\" ici",
                "Voir \"•••\" ici",
            ),
            ("cp /tmp/My\\ docs/a b", "cp ••• b"),
            ("l'/etc/hosts", "l'•••"),
            ("chemin=/srv/macro/space-1/runs/x fin", "••• fin"),
            ("C:\\Users\\alice et file:///x", "••• et •••"),
            ("clé ghp_abc\nsuite", "clé •••\nsuite"),
            ("sk-abcdefghijklmnopqrst", "•••"),
            ("AKIAABCDEFGHIJKLMNOP.", "•••"),
            (&format!("a {key} b"), "a ••• b"),
            ("-----BEGIN RSA PRIVATE KEY-----\nMIIabc", "•••"),
            (&format!("Bearer {jwt}"), "Bearer •••"),
        ] {
            assert_eq!(masked(text, ROOT), (shown.to_owned(), true), "{text}");
        }
        for text in [
            "",
            "# Titre\n\n| a | b |\n😀 1/2, sk-1, et/ou, https://example.com/a?b=c",
            "-----BEGIN CERTIFICATE-----",
            "eyJ court",
            "•••",
        ] {
            assert_eq!(masked(text, ROOT), (text.to_owned(), false), "{text}");
        }
        assert_eq!(MASK.chars().count(), 3);
    }
}
