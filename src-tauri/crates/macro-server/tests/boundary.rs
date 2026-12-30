use std::process::Command;

#[test]
fn no_command_claims_a_running_server() {
    // The server itself exists only on Linux.
    let expected = if cfg!(target_os = "linux") { 64 } else { 69 };
    for args in [&[][..], &["run"], &["host"], &["space"], &["--version"]] {
        let output = Command::new(env!("CARGO_BIN_EXE_macro-server"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(expected));
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
    }
}

/// Inspects the resolved graph, so an indirect dependency is caught too.
#[test]
fn the_server_depends_neither_on_a_graphical_stack_nor_on_the_hpke_of_the_tests() {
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
    #[cfg(target_os = "linux")]
    assert!(names.contains(&"hpke"));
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
            !graphical && name != "macro" && !name.starts_with("aws-lc"),
            "forbidden dependency: {name}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn the_archive_reader_handles_its_own_arguments_before_the_cli() {
    // Missing reader parameters must fail in the helper, not the public CLI.
    let output = Command::new(env!("CARGO_BIN_EXE_macro-server"))
        .arg(argentic_runtime::content_io::file_helper::HELPER_ARGUMENT)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(output.stderr.is_empty());
}
