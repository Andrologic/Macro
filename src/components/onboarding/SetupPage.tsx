import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PREF_KEYS, savePreference } from '../../services/preferences';
import { useAppStore } from '../../stores/useAppStore';
import { cn } from '../../utils/cn';
import { Button } from '../ui/Button';
import { AiStep, WelcomeStep } from './SetupSteps';
import { ONBOARDING_VERSION, type OnboardingPreferenceState } from './onboardingPreference';

const STEP_IDS = ['welcome', 'ai'] as const;

const saveProgress = (lastStepId: string, completedAt: string | null = null) =>
  savePreference(PREF_KEYS.ONBOARDING_STATE, {
    version: ONBOARDING_VERSION,
    completedAt,
    dismissedAt: null,
    lastStepId,
  } satisfies OnboardingPreferenceState);

/** First-run setup: a full page shown in place of the workspace, one question at a time. */
export const SetupPage: React.FC<{ initialStepId?: string | null; onFinish: () => void }> = ({ initialStepId, onFinish }) => {
  const { t } = useTranslation();
  const setMode = useAppStore((state) => state.setMode);
  const [stepIndex, setStepIndex] = useState(() => Math.max(0, STEP_IDS.findIndex((id) => id === initialStepId)));
  const titleRef = useRef<HTMLHeadingElement>(null);
  const stepId = STEP_IDS[stepIndex];
  const isLast = stepIndex === STEP_IDS.length - 1;

  useEffect(() => { titleRef.current?.focus({ preventScroll: true }); }, [stepIndex]);

  const goTo = (index: number) => {
    setStepIndex(index);
    void saveProgress(STEP_IDS[index]);
  };
  const finish = () => {
    setMode('Architect');
    void saveProgress(stepId, new Date().toISOString());
    onFinish();
  };

  return (
    <main className="h-full min-h-0 w-full overflow-y-auto bg-background text-foreground" aria-label={t('onboarding.pageLabel')}>
      <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center px-6 py-10">
        <h1 ref={titleRef} tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none">
          {t(`onboarding.steps.${stepId}.title`)}{' '}
          <span className="block text-muted-foreground">{t(`onboarding.steps.${stepId}.body`)}</span>
        </h1>

        {/* A constant height keeps the title and the buttons in place from one step to the next. */}
        <div className="mt-8 min-h-[27rem] border-t border-border/60">
          {stepId === 'welcome' && <WelcomeStep />}
          {stepId === 'ai' && <AiStep />}
        </div>

        <footer className="mt-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            {STEP_IDS.map((id, index) => (
              <span
                key={id}
                aria-hidden="true"
                className={cn('h-1.5 w-1.5 rounded-full', index === stepIndex ? 'bg-foreground' : 'bg-muted-foreground/30')}
              />
            ))}
            <span className="sr-only">{t('onboarding.progress', { current: stepIndex + 1, total: STEP_IDS.length })}</span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {stepIndex > 0 && (
              <Button size="sm" variant="ghost" onClick={() => goTo(stepIndex - 1)}>{t('common.previous')}</Button>
            )}
            <Button size="sm" onClick={() => (isLast ? finish() : goTo(stepIndex + 1))}>
              {isLast ? t('onboarding.start') : t('common.next')}
            </Button>
          </div>
        </footer>
      </div>
    </main>
  );
};
