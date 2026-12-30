#![cfg(all(target_os = "linux", feature = "reference"))]

#[test]
fn binary_matches_desktop_reference_without_a_session() {
    // Argentic needs HOME for path permissions. Supply no profile or credentials.
    let home = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_macro-server"))
        .arg("reference")
        .env_clear()
        .env("HOME", home.path())
        .current_dir("/")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let observed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let scenario: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/macro-server/scenario.json"
    ))
    .unwrap();
    let mut expected = scenario["expected"].clone();
    expected["input"] = scenario["input"].clone();
    expected["starts"] = 1.into();
    assert_eq!(observed, expected);
}
