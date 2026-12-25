//! Skills packaged with a version, read by the real tools of Argentic in a run. The
//! model is simulated.
use super::*;

const SKILL: &str = "---\nname: review\ndescription: Checks a daily report\n---\n\nFollow notes.md. Then run scripts/check.sh.\n";

#[tokio::test]
async fn an_agent_reads_its_packaged_skill_which_grants_it_nothing() {
    if !is_child("skills::an_agent_reads_its_packaged_skill_which_grants_it_nothing") {
        return;
    }
    let provider = Provider::start(|index| {
        Some(match index {
            0 => ("skill", json!({ "name": "review" })),
            1 => ("skill", json!({ "name": "review", "path": "notes.md" })),
            2 => (
                "skill",
                json!({ "name": "review", "path": "../../guide.md" }),
            ),
            3 => ("skill", json!({ "name": "other" })),
            4 => (
                "shell",
                json!({ "command": "sh skills/review/scripts/check.sh" }),
            ),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "three orders" } }),
            ),
        })
    });
    let mut fixture = Fixture::new(&provider).await;
    let archive = archive_files(
        json!({ "name": "demo/model" }),
        |project| {
            project["skills"] = json!({
                "review": { "uri": "skills/review/SKILL.md" },
                "other": { "uri": "skills/other/SKILL.md" },
            });
            project["agents"]["analyst"]["skills"] = json!(["review"]);
        },
        &[
            ("skills/review/SKILL.md", SKILL),
            ("skills/review/notes.md", "Compare with yesterday."),
            ("skills/review/scripts/check.sh", "#!/bin/sh\ntrue\n"),
            (
                "skills/other/SKILL.md",
                "---\nname: other\ndescription: Not selected\n---\n\nHidden.\n",
            ),
        ],
    );
    let deployment = fixture.publish_archive(new(), 3, archive).await;
    fixture.open(&provider).await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");

    let requests = provider.requests();
    let answer = |index: usize| {
        let messages = requests[index]["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    assert!(answer(1).contains("Follow notes.md"), "{}", answer(1));
    assert!(
        answer(2).contains("Compare with yesterday"),
        "{}",
        answer(2)
    );
    // Neither the rest of the version, nor a skill of another agent, nor the script.
    assert!(!answer(3).contains("Count every order"), "{}", answer(3));
    assert!(!answer(4).contains("Hidden"), "{}", answer(4));
    assert!(!answer(5).contains("Exit status"), "{}", answer(5));
}
