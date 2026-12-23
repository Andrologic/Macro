import React from 'react';
import { Compass, FileText, Flag, MessageCircle, User, Workflow } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SupportedLanguage } from '../../i18n/languages';
import type { AppMode } from '../../types';
import { Board, Card, EdgeEnds, EdgeLine, Layer, type EdgeSpec } from './sceneKit';

const W = 360;
const H = 580;
const SEQUENCE_MS = 300;

const down = (x: number, from: number, to: number): EdgeSpec => ({ d: `M${x} ${from}V${to}`, tips: [{ at: [x, to] }], from: [x, from] });
const EDGES: Record<string, EdgeSpec> = {
  brief: down(120, 78, 128),
  draw: down(120, 194, 252),
  launch: down(120, 308, 366),
  deliver: down(120, 432, 490),
  talk: { d: 'M200 50H297Q305 50 305 58V252', tips: [{ at: [305, 252] }, { at: [200, 50], angle: 90 }] },
};

/** What lights up for each choice, in causal order. */
const PLAN: Record<AppMode, string[]> = {
  Architect: ['you', 'brief', 'architect', 'draw', 'blueprint'],
  Implement: ['blueprint', 'launch', 'operate', 'deliver', 'result'],
  Chat: ['you', 'talk', 'chat'],
};

/** How the three spaces relate; the chosen one draws itself in once. It explains, it never plays a run. */
export const StartDiagram: React.FC<{ mode: AppMode; language: SupportedLanguage }> = ({ mode, language }) => {
  const { t } = useTranslation();
  const order = PLAN[mode];
  const timeline = (id: string) => {
    const index = order.indexOf(id);
    return { on: index >= 0, delay: Math.max(0, index) * SEQUENCE_MS, step: SEQUENCE_MS, runKey: mode };
  };
  const card = (id: string, label: string, sub: string | undefined, rest: Omit<React.ComponentProps<typeof Card>, 'id' | 'title' | 'sub'>) => (
    <Card id={id} title={label} sub={sub} textKey={language} {...timeline(id)} {...rest} />
  );

  return (
    <Board w={W} h={H}>
      <Layer>
        {Object.entries(EDGES).map(([id, edge]) => <EdgeLine key={id} edge={edge} {...timeline(id)} />)}
      </Layer>
      {card('you', t('onboarding.map.you'), undefined, { box: [40, 22, 160, 56], kind: 'human', icon: User })}
      {card('architect', 'Architect', t('onboarding.map.architect'), { box: [10, 128, 220, 66], icon: Compass })}
      {card('blueprint', t('onboarding.map.blueprint'), undefined, { box: [40, 252, 160, 56], kind: 'doc', icon: FileText })}
      {card('operate', 'Operate', t('onboarding.map.operate'), { box: [10, 366, 220, 66], icon: Workflow })}
      {card('result', t('onboarding.map.result'), undefined, { box: [40, 490, 160, 56], kind: 'result', icon: Flag })}
      {card('chat', 'Chat', t('onboarding.map.chat'), { box: [250, 252, 110, 112], icon: MessageCircle, stack: true })}
      <Layer className="sc-ports">
        {Object.entries(EDGES).map(([id, edge]) => <EdgeEnds key={id} edge={edge} {...timeline(id)} />)}
      </Layer>
    </Board>
  );
};
