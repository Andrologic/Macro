//! Skills packaged with a version.
//!
//! A skill is text that an agent may read when it needs it. Argentic serves it from
//! the immutable copy of the version, never from the machine, and it grants nothing:
//! a script that it mentions still needs its own exact rule and approval. The checks
//! below are those of Argentic at the start of a run, made before the publication so
//! that a deployment cannot fail on every departure.
use argentic_runtime::{skill_text::parse_admitted_skill_text, source::OpenedSource};
use serde_json::Value;
use std::{collections::BTreeSet, path::Path};

/// Limits of Argentic for the skills of one agent.
const MAX_SKILLS: usize = 32;
const MAX_SKILL_BYTES: usize = 262_144;
const MAX_TOTAL_BYTES: usize = 1_000_000;

/// Whether every skill that the agent selects is a readable part of the archive.
pub(super) fn are_packaged(source: &OpenedSource, document: &Value, selected: &Value) -> bool {
    let Some(names) = selected
        .as_array()
        .filter(|names| names.len() <= MAX_SKILLS)
    else {
        return false;
    };
    let mut seen = BTreeSet::new();
    let mut total = 0;
    names.iter().all(|name| {
        let size = name
            .as_str()
            .filter(|name| seen.insert(*name))
            .and_then(|name| document["skills"][name]["uri"].as_str())
            .and_then(|uri| size_of(source, uri));
        total += size.unwrap_or_default();
        size.is_some_and(|size| size <= MAX_SKILL_BYTES) && total <= MAX_TOTAL_BYTES
    })
}

/// Size of a valid `SKILL.md` of the archive. Another scheme names no such file.
fn size_of(source: &OpenedSource, uri: &str) -> Option<usize> {
    let root = reqwest::Url::parse("file:///").ok()?;
    let url = root.join(uri).ok()?;
    let local = url.scheme() == "file" && url.query().is_none() && url.fragment().is_none();
    let path = url.to_file_path().ok().filter(|_| local)?;
    let name = path.strip_prefix("/").ok()?.to_str()?;
    if !name.ends_with("/SKILL.md") {
        return None;
    }
    let file = source.selected_files()?.find(|file| file.path == name)?;
    let text = std::str::from_utf8(file.bytes).ok()?;
    parse_admitted_skill_text(Path::new(name), text).ok()?;
    Some(file.bytes.len())
}
