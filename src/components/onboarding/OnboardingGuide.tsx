import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadPreference, PREF_KEYS, savePreference } from '../../services/preferences';
import { useAppStore } from '../../stores/useAppStore';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { Logo } from '../ui/Logo';
import { cn } from '../../utils/cn';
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

const STEPS = [
  { id: 'welcome' }, { id: 'ai' }, { id: 'architect' }, { id: 'operate' }, { id: 'chat' },
] as const;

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
      <div className="flex h-[min(30rem,calc(100vh-2rem))] w-full max-w-[46rem] overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-2xl ring-1 ring-white/5">
        <nav
          aria-label={t('onboarding.dialogLabel')}
          className="hidden w-52 shrink-0 flex-col border-r border-border bg-muted/30 px-3 py-5 sm:flex"
        >
          <div className="mb-6 flex items-center gap-2 px-2">
            <Logo size={22} />
            <span className="text-base font-semibold tracking-tight">Macro</span>
          </div>
          <ol className="space-y-1">
            {STEPS.map((item, index) => {
              const state = index < stepIndex ? 'done' : index === stepIndex ? 'current' : 'upcoming';
              return (
                <li key={item.id} className="relative">
                  {index < STEPS.length - 1 && (
                    <span
                      aria-hidden="true"
                      className={cn('absolute left-[1.1875rem] top-[2.125rem] h-3 w-px', index < stepIndex ? 'bg-primary/50' : 'bg-border')}
                    />
                  )}
                  <button
                    type="button"
                    aria-current={state === 'current' ? 'step' : undefined}
                    onClick={() => goTo(index)}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
                      state === 'current' ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold',
                        state === 'done' && 'border-primary bg-primary text-primary-foreground',
                        state === 'current' && 'border-primary text-primary',
                        state === 'upcoming' && 'border-border text-muted-foreground',
                      )}
                    >
                      {state === 'done' ? <Icon name="check" size={12} /> : index + 1}
                    </span>
                    <span className="min-w-0 truncate">{t(`onboarding.steps.${item.id}.label`)}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 items-start justify-between gap-3 px-7 pt-5">
            <div className="min-w-0 space-y-1" aria-live="polite">
              {/* The step list already shows the progress on wider windows. */}
              <p className="text-xs font-medium text-muted-foreground sm:sr-only">
                {t('onboarding.progress', { current: stepIndex + 1, total: STEPS.length })}
              </p>
              <h3 className="text-xl font-semibold tracking-tight">{t(`onboarding.steps.${step.id}.title`)}</h3>
            </div>
            <button
              type="button"
              onClick={dismiss}
              className="-mr-2 -mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
              aria-label={t('common.close')}
              title={t('common.close')}
            >
              <Icon name="x" size={14} />
            </button>
          </header>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-7 pb-4 pt-1">
            <p className="text-sm leading-relaxed text-muted-foreground">{t(`onboarding.steps.${step.id}.body`)}</p>
            {step.id === 'welcome' && <WelcomeStep />}
            {step.id === 'ai' && <AiStep />}
            {step.id === 'architect' && <ArchitectStep created={created} onCreated={setCreated} />}
            {step.id === 'operate' && <OperateStep />}
            {step.id === 'chat' && (
              <ChatStep created={created} onOpen={(mode) => { setMode(mode); complete(); }} />
            )}
          </div>

          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-7 py-3.5">
            <Button size="sm" variant="ghost" className={stepIndex === 0 ? 'invisible' : '-ml-3'} onClick={() => goTo(stepIndex - 1)}>
              {t('common.previous')}
            </Button>
            <Button ref={nextRef} size="sm" onClick={() => (isLast ? complete() : goTo(stepIndex + 1))}>
              {isLast ? t('common.finish') : t('common.next')}
            </Button>
          </footer>
        </div>
      </div>
    </Dialog>
  );
};

export default OnboardingGuide;
