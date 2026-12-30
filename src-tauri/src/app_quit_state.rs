use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

#[derive(Clone, Default)]
pub struct AppQuitState {
    quitting: Arc<AtomicBool>,
}

impl AppQuitState {
    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    /// Only the first accepted exit event owns the native cleanup.
    pub fn begin_quit(&self, phase: &'static str) -> bool {
        if self.quitting.swap(true, Ordering::SeqCst) {
            tracing::debug!(phase, "App quit state already marked as quitting");
            return false;
        }

        tracing::info!(phase, "App quit state marked as quitting");
        true
    }
}

#[cfg(test)]
mod tests {
    use super::AppQuitState;

    #[test]
    fn starts_in_running_state() {
        let state = AppQuitState::default();

        assert!(!state.is_quitting());
    }

    #[test]
    fn exit_does_not_repeat_cleanup_after_exit_requested() {
        let state = AppQuitState::default();

        assert!(state.begin_quit("exit-requested"));
        assert!(!state.clone().begin_quit("exit"));

        assert!(state.is_quitting());
    }
}
