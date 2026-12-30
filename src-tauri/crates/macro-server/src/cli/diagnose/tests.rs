use super::*;
use macro_server::host::Account;

fn account(id: &str) -> Option<Account> {
    Some(Account {
        relay_origin: "https://relay.example".into(),
        account_id: id.into(),
    })
}

fn status(hold: &str, bound: Option<Account>, validated: Option<i64>, now: i64) -> Status {
    let snapshot = Snapshot {
        completed_runs: 0,
        uncertain_operations: 0,
        hold: hold.into(),
        account: account("a"),
        rights_validated_at_ms: validated,
        clock_floor_ms: 50,
        connections: Vec::new(),
        settings: Ok(Default::default()),
        macro_ai: None,
    };
    let policy = Policy {
        guest: false,
        account: bound,
        closed: None,
    };
    association(&snapshot, &policy, now).0
}

#[test]
fn an_association_needs_the_same_account_and_rights_in_force() {
    let day = RIGHTS_MS;
    assert_eq!(status("none", account("a"), Some(100), 100), Status::Ok);
    assert_eq!(
        status("none", account("a"), Some(100), 99 + day),
        Status::Ok
    );
    for (hold, bound, validated, now) in [
        ("association", account("a"), Some(100), 100),
        ("restore", account("a"), Some(100), 100),
        ("none", None, Some(100), 100),
        ("none", account("b"), Some(100), 100),
        ("none", account("a"), None, 100),
        ("none", account("a"), Some(100), 100 + day),
    ] {
        assert_eq!(status(hold, bound, validated, now), Status::Defect);
    }
    // The clock went back: neither the rights nor their end can be told.
    assert_eq!(status("none", account("a"), Some(100), 10), Status::Unknown);
}

#[test]
fn a_report_never_hides_what_it_did_not_prove() {
    let mut report = Report::default();
    report.add("one", ok("proven"));
    report.add("two", unverified("not attempted"));
    assert_eq!(report.exit_code(), 0);
    report.add("three", unknown("no conclusion"));
    assert_eq!(report.exit_code(), INCONCLUSIVE);
    report.add("four", defect("proven wrong"));
    assert_eq!(report.exit_code(), DEFECT);
    let mut output = Vec::new();
    report.print(&mut output).unwrap();
    let output = String::from_utf8(output).unwrap();
    assert!(output.contains("unverified  two "), "{output}");
    assert!(output.ends_with("1 ok, 1 defects, 1 unverified, 1 unknown\n"));
}
