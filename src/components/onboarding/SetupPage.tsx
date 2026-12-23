import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveSupportedLanguage } from '../../i18n';
import { PREF_KEYS, savePreference } from '../../services/preferences';
import { providerHasUsableCredentials } from '../../services/providerCredentials';
import { useAppStore } from '../../stores/useAppStore';
import type { AppMode } from '../../types';
import { cn } from '../../utils/cn';
import { Button } from '../ui/Button';
import { SetupScene, prefersReducedMotion } from './SetupScene';
import { AiStep, StartStep, WelcomeStep } from './SetupSteps';
import { useListedProviders } from './useListedProviders';
import { ONBOARDING_VERSION, type OnboardingPreferenceState } from './onboardingPreference';

const STEP_IDS = ['welcome', 'ai', 'start'] as const;
const SEND_OFF_MS = 600;

const saveProgress = (lastStepId: string, completedAt: string | null = null) =>
  savePreference(PREF_KEYS.ONBOARDING_STATE, {
    version: ONBOARDING_VERSION,
    completedAt,
    dismissedAt: null,
    lastStepId,
  } satisfies OnboardingPreferenceState);

/** First-run setup: a full page shown in place of the workspace, one question at a time. */
export const SetupPage: React.FC<{ initialStepId?: string | null; onFinish: () => void }> = ({ initialStepId, onFinish }) => {
  const { t, i18n } = useTranslation();
  const setMode = useAppStore((state) => state.setMode);
  const themeId = useAppStore((state) => state.activeThemeId);
  const providers = useListedProviders();
  const nodes = useMemo(
    () => providers.map((provider) => ({ id: provider.id, name: provider.name, connected: providerHasUsableCredentials(provider) })),
    [providers],
  );
  const [hotProviderId, setHotProviderId] = useState<string | null>(null);
  const [mode, setChosenMode] = useState<AppMode>('Architect');
  const titleId = useId();
  const [stepIndex, setStepIndex] = useState(() => Math.max(0, STEP_IDS.findIndex((id) => id === initialStepId)));
  const [leaving, setLeaving] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stepId = STEP_IDS[stepIndex];
  const isLast = stepIndex === STEP_IDS.length - 1;

  useEffect(() => { titleRef.current?.focus({ preventScroll: true }); }, [stepIndex]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const goTo = (index: number) => {
    setStepIndex(index);
    setHotProviderId(null);
    void saveProgress(STEP_IDS[index]);
  };
  const finish = () => {
    if (leaving) return;
    void saveProgress(stepId, new Date().toISOString());
    const done = () => { setMode(mode); onFinish(); };
    if (prefersReducedMotion()) return done();
    setLeaving(true);
    timer.current = setTimeout(done, SEND_OFF_MS);
  };

  return (
    <main className="flex h-full min-h-0 w-full bg-background text-foreground" aria-label={t('onboarding.pageLabel')}>
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden px-6 py-8 min-[900px]:px-12">
        <div className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col">
          <div className="flex shrink-0 gap-1.5" aria-hidden="true">
            {STEP_IDS.map((id, index) => (
              <span key={id} className={cn('h-1 w-10 rounded-full transition-colors', index <= stepIndex ? 'bg-primary' : 'bg-muted-foreground/25')} />
            ))}
          </div>
          <span className="sr-only">{t('onboarding.progress', { current: stepIndex + 1, total: STEP_IDS.length })}</span>

          {/* The headline keeps one height so nothing below it moves from one step to the next. */}
          <h1 id={titleId} ref={titleRef} tabIndex={-1} className="mb-6 mt-8 min-h-[7rem] shrink-0 text-3xl font-semibold leading-tight tracking-tight outline-none min-[1100px]:min-h-[4.75rem]">
            <span className="block">{t(`onboarding.steps.${stepId}.title`)}</span>{' '}
            <span className="block text-muted-foreground">{t(`onboarding.steps.${stepId}.body`)}</span>
          </h1>

          {stepId === 'welcome' && <WelcomeStep />}
          {stepId === 'ai' && <AiStep providers={providers} onHover={setHotProviderId} />}
          {stepId === 'start' && <StartStep mode={mode} labelledBy={titleId} onChange={setChosenMode} />}

          <footer className="mt-5 flex shrink-0 items-center justify-end gap-2 border-t border-border/60 pt-4">
            {stepIndex > 0 && (
              <Button size="sm" variant="ghost" disabled={leaving} onClick={() => goTo(stepIndex - 1)}>{t('common.previous')}</Button>
            )}
            <Button size="sm" disabled={leaving} onClick={() => (isLast ? finish() : goTo(stepIndex + 1))}>
              {isLast ? t('onboarding.start') : t('common.next')}
            </Button>
          </footer>
        </div>
      </div>

      <div
        className="relative hidden w-[44%] max-w-[640px] shrink-0 items-center overflow-hidden border-l border-border/60 bg-muted/20 min-[900px]:flex"
        style={{
          backgroundImage: 'radial-gradient(rgb(var(--muted-foreground) / 0.28) 1px, transparent 1.2px)',
          backgroundSize: '22px 22px',
        }}
      >
        <div className="h-full w-full px-6 py-8">
          <SetupScene
            step={stepId}
            providers={nodes}
            hotProviderId={hotProviderId}
            mode={mode}
            language={resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language)}
            themeId={themeId}
            leaving={leaving}
          />
        </div>
      </div>
    </main>
  );
};
