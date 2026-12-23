import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadPreference, PREF_KEYS, savePreference } from '../../services/preferences';
import { useAppStore } from '../../stores/useAppStore';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Icon, type IconName } from '../ui/Icon';
import {
  AiStep,
  ArchitectStep,
  ChatStep,
  OperateStep,
  WelcomeStep,
  type CreatedBlueprint,
} from './OnboardingSteps';
import {
  hasFinishedCurrentOnboarding,
  ONBOARDING_VERSION,
  type OnboardingPreferenceState,
} from './onboardingPreference';

const STEPS: Array<{ id: 'welcome' | 'ai' | 'architect' | 'operate' | 'chat'; icon: IconName }> = [
  { id: 'welcome', icon: 'sparkles' },
  { id: 'ai', icon: 'cpu' },
  { id: 'architect', icon: 'compass' },
  { id: 'operate', icon: 'workflow' },
  { id: 'chat', icon: 'message-circle' },
];

const saveProgress = (state: Pick<OnboardingPreferenceState, 'lastStepId'> & Partial<OnboardingPreferenceState>) =>
  savePreference(PREF_KEYS.ONBOARDING_STATE, {
    version: ONBOARDING_VERSION,
    completedAt: null,
    dismissedAt: null,
    ...state,
  } satisfies OnboardingPreferenceState);

/** First-run setup: one still window whose steps configure Macro directly. */
export const OnboardingGuide: React.FC = () => {
  const { t } = useTranslation();
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const setMode = useAppStore((state) => state.setMode);
  const [isOpen, setIsOpen] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [created, setCreated] = useState<CreatedBlueprint | null>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const step = STEPS[stepIndex];
  const isLast = stepIndex === STEPS.length - 1;

  const start = useCallback((index: number) => {
    setCreated(null);
    setStepIndex(index);
    setIsOpen(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadPreference<OnboardingPreferenceState>(PREF_KEYS.ONBOARDING_STATE)
      .then((state) => {
        if (cancelled || hasFinishedCurrentOnboarding(state)) return;
        start(Math.max(0, STEPS.findIndex(({ id }) => id === state?.lastStepId)));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [start]);

  useEffect(() => {
    const handleStart = () => start(0);
    window.addEventListener('macro:start-onboarding', handleStart);
    return () => window.removeEventListener('macro:start-onboarding', handleStart);
  }, [start]);

  const goTo = (index: number) => {
    setStepIndex(index);
    void saveProgress({ lastStepId: STEPS[index].id });
  };
  const dismiss = () => {
    setIsOpen(false);
    void saveProgress({ dismissedAt: new Date().toISOString(), lastStepId: step.id });
  };
  const complete = () => {
    setIsOpen(false);
    void saveProgress({ completedAt: new Date().toISOString(), lastStepId: step.id });
  };

  // The settings open in place of this window, which comes back when they close.
  if (!isOpen || settingsOpen) return null;

  return (
    <Dialog
      dialogId="onboarding"
      title={t('onboarding.dialogLabel')}
      onClose={dismiss}
      initialFocusRef={nextRef}
    >
      <div className="flex h-[min(30rem,calc(100vh-2rem))] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-2xl">
        <header className="flex shrink-0 items-center justify-between gap-3 px-6 pt-5">
          <span className="text-xs text-muted-foreground">
            {t('onboarding.progress', { current: stepIndex + 1, total: STEPS.length })}
          </span>
          <button
            type="button"
            onClick={dismiss}
            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <Icon name="x" size={14} />
          </button>
        </header>

        <div key={step.id} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-4">
          <div className="space-y-2" aria-live="polite">
            <h3 className="flex items-center gap-2.5 text-lg font-semibold">
              <Icon name={step.icon} size={18} className="shrink-0 text-primary" />
              {t(`onboarding.steps.${step.id}.title`)}
            </h3>
            <p className="text-sm leading-relaxed text-muted-foreground">{t(`onboarding.steps.${step.id}.body`)}</p>
          </div>
          {step.id === 'welcome' && <WelcomeStep />}
          {step.id === 'ai' && <AiStep />}
          {step.id === 'architect' && <ArchitectStep created={created} onCreated={setCreated} />}
          {step.id === 'operate' && <OperateStep />}
          {step.id === 'chat' && (
            <ChatStep created={created} onOpen={(mode) => { setMode(mode); complete(); }} />
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-6 py-4">
          <Button size="sm" variant="ghost" className={stepIndex === 0 ? 'invisible' : '-ml-3'} onClick={() => goTo(stepIndex - 1)}>
            {t('common.previous')}
          </Button>
          <Button ref={nextRef} size="sm" onClick={() => (isLast ? complete() : goTo(stepIndex + 1))}>
            {isLast ? t('common.finish') : t('common.next')}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
};

export default OnboardingGuide;
