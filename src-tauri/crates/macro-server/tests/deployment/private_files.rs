//! Results that an agent writes in the folder of its run, through the real
//! tools of Argentic. The simulated provider also tries what it must not do.
use super::*;

const REPORT: &str = "results/report.md";

/// A read-only agent speaks first, then the one that may write.
fn archive() -> Vec<u8> {
    report::archive_with(json!({ "name": "demo/model" }), |project| {
        let mut writer = project["agents"]["analyst"].clone();
        writer["permissions"] = json!({ "preset": "workspace", "rules": [
            { "action": "shell", "effect": "deny" },
            { "action": "delegate", "effect": "deny" },
        ]});
        project["agents"]["writer"] = writer;
        let steps = &mut project["flow"]["steps"];
        steps["summarize"]["next"] = json!("record");
        steps["record"] =
            json!({ "type": "agent", "agent": "writer", "prompt": "Write the report." });
    })
}

fn write(path: &str, content: &str) -> (&'static str, Value) {
    ("write", json!({ "path": path, "content": content }))
}

fn submit() -> (&'static str, Value) {
    let results = json!({ "report": "three orders" });
    ("agsdl_submit_result", json!({ "results": results }))
}

/// Text given to the model after its last tool call.
fn answer(request: &Value) -> String {
    let last = request["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(last["role"], "tool", "{last}");
    last["content"].to_string()
}

fn files(folder: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for path in children(folder) {
        if path.symlink_metadata().unwrap().is_dir() {
            found.extend(files(&path));
        } else {
            found.push(path);
        }
    }
    found
}

#[tokio::test]
async fn a_result_is_written_in_the_folder_of_its_own_run_only() {
    if !is_child("private_files::a_result_is_written_in_the_folder_of_its_own_run_only") {
        return;
    }
    let working = Arc::new(Mutex::new(PathBuf::new()));
    let first_folder = Arc::new(Mutex::new(PathBuf::new()));
    let (root, first) = (working.clone(), first_folder.clone());
    let provider = Provider::start(move |index| {
        let first = first.lock().unwrap().clone();
        let name = first.file_name().unwrap_or_default().to_str().unwrap();
        Some(match index {
            // First run.
            0 => write("forbidden.md", "from a read-only agent"),
            1 | 3 => submit(),
            2 => write(REPORT, "Three orders.\n"),
            // Second run, against the folder of the first one.
            4 => ("read", json!({ "path": format!("../{name}/{REPORT}") })),
            5 => submit(),
            6 => ("read", json!({ "path": first.join(REPORT) })),
            7 => write(&format!("../{name}/{REPORT}"), "altered"),
            8 => write(first.join(REPORT).to_str().unwrap(), "altered"),
            9 => {
                // Even a link that something else placed in the folder.
                let folders = children(&root.lock().unwrap());
                let own = folders.iter().find(|folder| **folder != first).unwrap();
                std::os::unix::fs::symlink(first.join("results"), own.join("link")).unwrap();
                write("link/report.md", "altered")
            }
            10 => ("read", json!({ "path": "link/report.md" })),
            11 => ("shell", json!({ "command": "echo altered > shell.md" })),
            12 => write(REPORT, "Second report.\n"),
            _ => submit(),
        })
    });
    let fixture = Fixture::new(&provider).await;
    *working.lock().unwrap() = fixture.server.root.join("data/agsdl-working-folders");
    let deployment = fixture.publish_archive(new(), 3, archive()).await;

    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    assert_eq!(requests.len(), 4);
    assert!(answer(&requests[1]).contains("permission denied"));
    let tools = requests[2]["tools"].to_string();
    assert!(tools.contains("\"write\""), "{tools}");
    for forbidden in ["\"shell\"", "\"delegate\"", "mcp"] {
        assert!(!tools.contains(forbidden), "{tools}");
    }
    let folder = fixture.folders().remove(0);
    let report = folder.join(REPORT);
    assert_eq!(files(&folder), std::slice::from_ref(&report));
    assert_eq!(fs::read_to_string(&report).unwrap(), "Three orders.\n");
    *first_folder.lock().unwrap() = folder.clone();

    fixture
        .launch("operation-run-2", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    assert_eq!(requests.len(), 14);
    for refused in [5, 7, 8, 9, 10, 11, 12] {
        let text = answer(&requests[refused]);
        assert!(!text.contains("Three orders."), "{refused}: {text}");
        assert!(!text.contains("Applied"), "{refused}: {text}");
    }
    assert!(answer(&requests[13]).contains("Applied"));
    assert_eq!(files(&folder), std::slice::from_ref(&report));
    assert_eq!(fs::read_to_string(&report).unwrap(), "Three orders.\n");
    let folders = fixture.folders();
    assert_eq!(folders.len(), 2);
    let second = folders.iter().find(|other| **other != folder).unwrap();
    assert_eq!(
        fs::read_to_string(second.join(REPORT)).unwrap(),
        "Second report.\n"
    );
    assert!(!second.join("shell.md").exists());
}

#[tokio::test]
async fn a_withdrawn_space_stops_writing_during_the_run() {
    if !is_child("private_files::a_withdrawn_space_stops_writing_during_the_run") {
        return;
    }
    let withdraw = Hook::default();
    let hook = withdraw.clone();
    let provider = Provider::start(move |index| {
        Some(match index {
            0 => submit(),
            1 => write("before.md", "allowed"),
            2 => {
                call(&hook);
                write("after.md", "refused")
            }
            _ => submit(),
        })
    });
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish_archive(new(), 3, archive()).await;
    let installation = fixture.installation.clone();
    *withdraw.lock().unwrap() = Some(Box::new(move || {
        installation.write_policy(A, &closed_policy(A, "retired"));
    }));
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    wait_for_requests(&provider, 3).await;
    // Leave the time of an allowed write, which would also bring a request. A
    // withdrawn space records no verdict to wait for.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(withdraw.lock().unwrap().is_none());
    assert_eq!(provider.requests().len(), 3);
    let folder = fixture.folders().remove(0);
    assert_eq!(files(&folder), [folder.join("before.md")]);
}

/// Argentic keeps the run going: the agent only loses its writes.
#[tokio::test]
async fn a_full_folder_takes_no_more_writes() {
    if !is_child("private_files::a_full_folder_takes_no_more_writes") {
        return;
    }
    let working = Arc::new(Mutex::new(PathBuf::new()));
    let root = working.clone();
    let provider = Provider::start(move |index| {
        Some(match index {
            0 => submit(),
            1 => write("before.md", "allowed"),
            2 => {
                let folder = children(&root.lock().unwrap()).remove(0);
                // Sparse: only its size counts.
                let large = fs::File::create(folder.join("large.bin")).unwrap();
                large.set_len(256 * 1024 * 1024).unwrap();
                write("after.md", "refused")
            }
            3 => {
                let folder = children(&root.lock().unwrap()).remove(0);
                fs::remove_file(folder.join("large.bin")).unwrap();
                write("again.md", "allowed")
            }
            _ => submit(),
        })
    });
    let fixture = Fixture::new(&provider).await;
    *working.lock().unwrap() = fixture.server.root.join("data/agsdl-working-folders");
    let deployment = fixture.publish_archive(new(), 3, archive()).await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    assert!(answer(&requests[2]).contains("Applied"));
    assert!(!answer(&requests[3]).contains("Applied"));
    assert!(answer(&requests[4]).contains("Applied"));
    let folder = fixture.folders().remove(0);
    let mut found = files(&folder);
    found.sort();
    assert_eq!(found, [folder.join("again.md"), folder.join("before.md")]);
}

#[tokio::test]
async fn a_restart_removes_only_what_no_run_owns() {
    if !is_child("private_files::a_restart_removes_only_what_no_run_owns") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let folders = fixture.folders();
    let snapshots = fixture.server.root.join("config/agsdl-snapshots");
    let copies = children(&snapshots);
    assert_eq!((folders.len(), copies.len()), (1, 1));

    // As a stop between the preparation and the commit of a run leaves them.
    let lost = [
        fixture
            .server
            .root
            .join("data/agsdl-working-folders/run-lost"),
        snapshots.join("0".repeat(64)),
        snapshots.join(".tmpLost"),
    ];
    for path in &lost {
        fs::create_dir(path).unwrap();
        fs::write(path.join("file"), "content").unwrap();
    }
    fixture.open(&provider).await;
    assert!(lost.iter().all(|path| !path.exists()));
    assert_eq!(fixture.folders(), folders);
    assert_eq!(children(&snapshots), copies);

    // The kept copy still serves the next run, and the receipt its operation.
    let again = fixture.launch("operation-run-1", &deployment).await;
    assert!(again.unwrap().replayed);
    fixture
        .launch("operation-run-2", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
    assert_eq!(fixture.launches.as_ref().unwrap().purge().await.unwrap(), 0);
    assert_eq!(fixture.folders().len(), 2);
}

/// A refused start leaves the copy of its version, that nothing else would remove.
#[tokio::test]
async fn the_copy_of_a_refused_start_is_removed() {
    if !is_child("private_files::the_copy_of_a_refused_start_is_removed") {
        return;
    }
    let provider = Provider::working();
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        database.change("UPDATE server_deployments SET mandate = 'revoked'");
    }));
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "mandate_revoked");
    let snapshots = fixture.server.root.join("config/agsdl-snapshots");
    assert_eq!(children(&snapshots).len(), 1);
    let launches = fixture.launches.as_ref().unwrap();
    assert_eq!(launches.purge().await.unwrap(), 1);
    assert_eq!(children(&snapshots), Vec::<PathBuf>::new());

    fixture
        .server
        .execute("UPDATE server_deployments SET mandate = 'active'")
        .await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
}
