//! Offline proof only. No path, identity or project is accepted from the caller.
use macro_engine::{reference::ReferenceHost, Space, SpaceError};
use macro_server::identity::{effective_uid, ServerSpaceId, SpaceContext};
use macro_server::lock::LockedSpace;
use std::{
    fs,
    os::unix::fs::{symlink, DirBuilderExt, PermissionsExt},
    path::Path,
    process::ExitCode,
};

const A: &str = "k3v7q2mzt5xw4hbn6rjc2ydfap";
const B: &str = "b7c2d3e4f5g6h7j2k3m4n5p6q7";

fn fresh(parent: &Path, id: &str) -> Result<LockedSpace, Box<dyn std::error::Error>> {
    let root = parent.join(id);
    for path in [&root, &root.join("data"), &root.join("config")] {
        fs::DirBuilder::new().mode(0o700).create(path)?;
    }
    Ok(SpaceContext::open(ServerSpaceId::parse(id)?, root, effective_uid())?.lock()?)
}

async fn check(
    parent: &Path,
    a: Space,
    b: Space,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    if SpaceContext::open(ServerSpaceId::parse(A)?, parent.join(B), effective_uid()).is_ok() {
        return Err("wrong space accepted".into());
    }
    let first = ReferenceHost::create(a.clone()).await.map_err(|e| e.code)?;
    let second = ReferenceHost::create(b.clone()).await.map_err(|e| e.code)?;
    let (mut result, query) = first.run().await.map_err(|e| e.code)?;
    let denied = second
        .verdict(query)
        .await
        .err()
        .ok_or("foreign read accepted")?;
    if denied.code != "NOT_FOUND" {
        return Err(denied.code.into());
    }
    let project = a.root().resolve_existing("reference/project/agsdl.json")?;
    symlink(project, b.root().as_path().join("foreign"))?;
    if b.root().resolve_existing("foreign") != Err(SpaceError::Unavailable) {
        return Err("foreign path accepted".into());
    }
    result["foreignRead"] = denied.code.into();
    Ok(result)
}

fn execute() -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let parent = temp.path().canonicalize()?;
    // Retain both locks until the runtime and all its tasks have stopped.
    let first = fresh(&parent, A)?;
    let second = fresh(&parent, B)?;
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(check(
            &parent,
            first.engine_space()?,
            second.engine_space()?,
        ));
    drop((first, second));
    // Sealed snapshot directories need write permission for cleanup. Never follow links.
    for entry in walkdir::WalkDir::new(&parent) {
        let entry = entry?;
        if entry.file_type().is_dir() {
            fs::set_permissions(entry.path(), fs::Permissions::from_mode(0o700))?;
        }
    }
    temp.close()?;
    result
}

pub fn run() -> ExitCode {
    match execute() {
        Ok(value) => {
            println!("{value}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("reference: {error}");
            ExitCode::FAILURE
        }
    }
}
