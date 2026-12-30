//! Access of a run to its private folder: how a version asks for it and how the
//! plan shows it. [`Granted`](super::granted::Granted) gives it to the engine.
use macro_engine::requirements::{PermissionRule, RequestedPermissions};
use serde_json::Value;

/// Rights in the folder of the run, and nowhere else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FolderAccess {
    Read,
    /// Also reads.
    Write,
}

impl FolderAccess {
    /// Access that an agent requests with its preset, in the only two forms that a
    /// plan can describe. The preset `workspace` also allows the shell and
    /// delegation, so the version itself must deny both. The caller must still
    /// account for every rule that is not a [`Self::denies`].
    pub fn requested(permissions: &RequestedPermissions) -> Option<Self> {
        let rules = &permissions.rules;
        let outside = permissions.outside.as_deref();
        if !permissions.directories.is_empty() || outside.is_some_and(|outside| outside != "deny") {
            return None;
        }
        let denied = |action: &str| {
            let mut rules = rules.iter();
            rules.any(|rule| rule.action == action && Self::Write.denies(rule))
        };
        match permissions.preset.as_deref() {
            Some("read-only") => Some(Self::Read),
            Some("workspace") if denied("shell") && denied("delegate") => Some(Self::Write),
            _ => None,
        }
    }

    /// A whole denial that this form may contain. It only narrows the preset.
    pub fn denies(self, rule: &PermissionRule) -> bool {
        self == Self::Write
            && rule.effect == "deny"
            && rule.pattern.is_none()
            && ["shell", "delegate", "mcp", "network"].contains(&rule.action.as_str())
    }

    /// Widest access of an approved plan. The policy of each agent still applies
    /// below it. `None` refuses a plan whose accesses are not exactly known.
    pub fn approved(plan: &Value) -> Option<Self> {
        let mut widest = None;
        for permission in plan["permissions"].as_array()? {
            if permission["capability"] != "private_files" {
                continue;
            }
            match permission["access"].as_str()? {
                "read" => widest = widest.or(Some(Self::Read)),
                "write" => widest = Some(Self::Write),
                _ => return None,
            }
        }
        widest
    }

    /// `access` of each permission that the plan shows.
    pub fn uses(self) -> &'static [&'static str] {
        match self {
            Self::Read => &["read"],
            Self::Write => &["read", "write"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_plan_gives_only_the_accesses_that_it_shows() {
        let plan = |accesses: &[&str]| {
            let files = accesses
                .iter()
                .map(|access| json!({ "capability": "private_files", "access": access }));
            let model = json!({ "capability": "models", "access": "call" });
            json!({ "permissions": files.chain([model]).collect::<Vec<_>>() })
        };
        for (accesses, expected) in [
            (&["read"][..], Some(FolderAccess::Read)),
            (&["read", "write"], Some(FolderAccess::Write)),
            (&["write", "read"], Some(FolderAccess::Write)),
            (&["read", "execute"], None),
            (&[], None),
        ] {
            assert_eq!(FolderAccess::approved(&plan(accesses)), expected);
        }
        assert_eq!(FolderAccess::approved(&json!({})), None);
    }
}
