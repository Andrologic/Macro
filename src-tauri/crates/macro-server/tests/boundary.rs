use std::process::Command;

#[test]
fn the_reserved_binary_reports_that_it_is_unavailable() {
    for args in [&[][..], &["run"], &["--version"]] {
        let output = Command::new(env!("CARGO_BIN_EXE_macro-server"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(69));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains("not implemented"));
    }
}

/// Inspects the resolved graph, so an indirect dependency is caught too.
#[test]
fn the_server_does_not_depend_on_a_graphical_stack() {
    let output = Command::new(env!("CARGO"))
        .args(["tree", "--locked", "--offline", "--package", "macro-server"])
        .args(["--edges", "normal,build", "--prefix", "none"])
        .args(["--format", "{p}", "--manifest-path"])
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let tree = String::from_utf8(output.stdout).unwrap();
    let names: Vec<_> = tree
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .collect();
    assert!(names.contains(&"argentic-runtime"));
    for name in names {
        let graphical = [
            "tauri",
            "wry",
            "tao",
            "gtk",
            "webkit",
            "webview",
            "javascriptcore",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix));
        assert!(
            !graphical && name != "macro",
            "forbidden dependency: {name}"
        );
    }
}
