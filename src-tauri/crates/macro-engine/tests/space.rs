use macro_engine::{PrivateRoot, Space, SpaceError, SpaceId};
use std::fs;

#[test]
fn space_id_follows_the_connect_opaque_format() {
    for valid in ["instance-demo", "A1._:-zz", &"a".repeat(128)] {
        let id: SpaceId = valid.parse().unwrap();
        assert_eq!(id.as_str(), valid);
        assert_eq!(id.to_string(), valid);
    }
    for invalid in [
        "",
        "short-7",
        "-instance",
        "../instance",
        "instance/other",
        "instance demo",
        "instance-demo\n",
        "instancé-demo",
        &"a".repeat(129),
    ] {
        assert_eq!(
            invalid.parse::<SpaceId>(),
            Err(SpaceError::InvalidId),
            "{invalid:?}"
        );
    }
}

#[test]
fn space_id_is_validated_when_deserialized() {
    let id: SpaceId = serde_json::from_str("\"instance-demo\"").unwrap();
    assert_eq!(serde_json::to_string(&id).unwrap(), "\"instance-demo\"");
    assert!(serde_json::from_str::<SpaceId>("\"../other\"").is_err());
}

#[test]
fn private_root_must_be_an_existing_absolute_directory() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("file");
    fs::write(&file, "").unwrap();
    let missing = folder.path().join("missing");
    for invalid in ["".into(), ".".into(), file, missing.clone()] {
        assert_eq!(PrivateRoot::open(invalid), Err(SpaceError::InvalidRoot));
    }
    assert!(!missing.exists());
    let root = PrivateRoot::open(folder.path()).unwrap();
    assert_eq!(root.as_path(), folder.path());
}

#[test]
fn a_root_refuses_resources_of_another_space() {
    let parent = tempfile::tempdir().unwrap();
    let (first, second) = (parent.path().join("first"), parent.path().join("second"));
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    fs::write(first.join("report"), "first").unwrap();
    fs::write(second.join("report"), "second").unwrap();
    let root = PrivateRoot::open(&first).unwrap();

    let report = root.resolve_existing("report").unwrap();
    assert_eq!(fs::read_to_string(report).unwrap(), "first");
    // Existing and missing resources elsewhere are indistinguishable.
    for outside in [
        "../second/report".into(),
        "../second/missing".into(),
        second.join("report"),
        "missing".into(),
        "".into(),
    ] {
        assert_eq!(root.resolve_existing(outside), Err(SpaceError::Unavailable));
    }
}

#[cfg(unix)]
#[test]
fn a_symbolic_link_cannot_leave_the_root() {
    let parent = tempfile::tempdir().unwrap();
    let (first, second) = (parent.path().join("first"), parent.path().join("second"));
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    fs::write(second.join("report"), "second").unwrap();
    std::os::unix::fs::symlink(&second, first.join("link")).unwrap();
    let root = PrivateRoot::open(&first).unwrap();
    assert_eq!(
        root.resolve_existing("link/report"),
        Err(SpaceError::Unavailable)
    );
}

#[test]
fn desktop_can_keep_its_two_existing_roots() {
    let (data, config) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let data = PrivateRoot::open(data.path()).unwrap();
    let config = PrivateRoot::open(config.path()).unwrap();
    let space = Space::new("instance-demo".parse().unwrap(), data.clone());
    assert_eq!(space.engine_root(), &data);
    let space = space.with_engine_root(config.clone());
    assert_eq!((space.root(), space.engine_root()), (&data, &config));
}
