import { useCallback, useEffect, useState } from 'react';
import { loadPreference, PREF_KEYS } from '../../services/preferences';
import { hasFinishedCurrentOnboarding, type OnboardingPreferenceState } from './onboardingPreference';

type FirstRunSetup = { status: 'pending' | 'done' } | { status: 'open'; lastStepId: string | null };

/** Decides, before the workspace is shown, whether the first-run setup takes its place. */
export const useFirstRunSetup = (preferencesReady: boolean) => {
  const [setup, setSetup] = useState<FirstRunSetup>({ status: 'pending' });

  useEffect(() => {
    if (!preferencesReady) return;
    let cancelled = false;
    void loadPreference<OnboardingPreferenceState>(PREF_KEYS.ONBOARDING_STATE).then(
      (state) => (hasFinishedCurrentOnboarding(state)
        ? { status: 'done' as const }
        : { status: 'open' as const, lastStepId: state?.lastStepId ?? null }),
      // Unreadable preferences must not keep the user out of the workspace.
      () => ({ status: 'done' as const }),
    ).then((next) => { if (!cancelled) setSetup(next); });
    return () => { cancelled = true; };
  }, [preferencesReady]);

  const finish = useCallback(() => setSetup({ status: 'done' }), []);
  return { setup, finish };
};
