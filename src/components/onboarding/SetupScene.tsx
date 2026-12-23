import React, { useEffect, useState } from 'react';
import type { SupportedLanguage } from '../../i18n/languages';
import type { AppMode } from '../../types';
import { ConnectionsDiagram, type ProviderNode } from './ConnectionsDiagram';
import { StartDiagram } from './StartDiagram';
import { WelcomeDiagram } from './WelcomeDiagram';

export { prefersReducedMotion } from './sceneKit';

export type SceneStep = 'welcome' | 'ai' | 'start';
const SWAP_MS = 420;

interface SetupSceneProps {
  step: SceneStep;
  language: SupportedLanguage;
  themeId: string;
  providers: ProviderNode[];
  hotProviderId: string | null;
  mode: AppMode;
  leaving?: boolean;
}

/** Each diagram only appears while its own step is shown; the previous one fades out, then the next one fades in. */
const Stage: React.FC<{ id: SceneStep; role: 'current' | 'out'; entering: boolean; children: React.ReactNode }> = ({ id, role, entering, children }) => {
  // The first diagram appears with the page; later ones wait for the cross-fade before they start drawing.
  const [lead] = useState(entering ? 360 : 0);
  return (
    <div className="sc-stage" data-scene={id} data-role={role} data-entering={role === 'current' && entering} style={{ '--lead': `${lead}ms` } as React.CSSProperties}>
      {children}
    </div>
  );
};

/** Decorative, hidden from assistive technology: one diagram per setup step. */
export const SetupScene: React.FC<SetupSceneProps> = ({ step, language, themeId, providers, hotProviderId, mode, leaving = false }) => {
  const [previous, setPrevious] = useState(step);
  const [out, setOut] = useState<SceneStep | null>(null);
  if (step !== previous) {
    setPrevious(step);
    setOut(previous);
  }
  useEffect(() => {
    if (!out) return undefined;
    const timer = setTimeout(() => setOut(null), SWAP_MS);
    return () => clearTimeout(timer);
  }, [out, step]);

  const diagram = (id: SceneStep) => {
    if (id === 'welcome') return <WelcomeDiagram language={language} themeId={themeId} />;
    if (id === 'ai') return <ConnectionsDiagram providers={providers} hotId={hotProviderId} />;
    return <StartDiagram mode={mode} language={language} />;
  };
  const shown = out && out !== step ? [out, step] : [step];

  return (
    <div aria-hidden="true" className="sc-root" data-step={step} data-leaving={leaving}>
      {shown.map((id) => (
        <Stage key={id} id={id} role={id === step ? 'current' : 'out'} entering={out !== null}>{diagram(id)}</Stage>
      ))}
    </div>
  );
};
