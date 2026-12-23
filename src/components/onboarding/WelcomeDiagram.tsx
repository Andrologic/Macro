import React, { useEffect, useRef, useState } from 'react';
import { ClipboardCheck, MessageSquarePlus, PenLine, Palette, Search, Send, UserCheck, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SupportedLanguage } from '../../i18n/languages';
import { Board, Card, EdgeEnds, EdgeLine, Layer, STEP_MS, type CardKind, type EdgeSpec } from './sceneKit';

interface CardDef { id: string; icon: LucideIcon; kind: CardKind; box: [number, number, number, number]; row: number }
const CARD_H = 66;
const CARDS: CardDef[] = [
  { id: 'request', icon: MessageSquarePlus, kind: 'step', box: [60, 28, 240, CARD_H], row: 0 },
  { id: 'research', icon: Search, kind: 'step', box: [60, 126, 240, CARD_H], row: 1 },
  { id: 'write', icon: PenLine, kind: 'step', box: [5, 224, 170, CARD_H], row: 2 },
  { id: 'illustrate', icon: Palette, kind: 'step', box: [185, 224, 170, CARD_H], row: 2 },
  { id: 'review', icon: ClipboardCheck, kind: 'step', box: [60, 322, 240, CARD_H], row: 3 },
  { id: 'approve', icon: UserCheck, kind: 'human', box: [60, 420, 240, CARD_H], row: 4 },
  { id: 'result', icon: Send, kind: 'result', box: [60, 518, 240, CARD_H], row: 5 },
];

const edge = (d: string, tip: [number, number], from?: [number, number]): EdgeSpec => ({ d, tips: [{ at: tip }], from });
const EDGES: Array<EdgeSpec & { id: string; row: number }> = [
  { id: 'e1', row: 0, ...edge('M180 10V28', [180, 28]) },
  { id: 'e2', row: 1, ...edge('M180 94V126', [180, 126], [180, 94]) },
  { id: 'e3', row: 2, ...edge('M180 192V204Q180 212 172 212H98Q90 212 90 220V224', [90, 224], [180, 192]) },
  { id: 'e4', row: 2, ...edge('M180 192V204Q180 212 188 212H262Q270 212 270 220V224', [270, 224], [180, 192]) },
  { id: 'e5', row: 3, ...edge('M90 290V302Q90 310 98 310H172Q180 310 180 318V322', [180, 322], [90, 290]) },
  { id: 'e6', row: 3, ...edge('M270 290V302Q270 310 262 310H188Q180 310 180 318V322', [180, 322], [270, 290]) },
  { id: 'e7', row: 4, ...edge('M180 388V420', [180, 420], [180, 388]) },
  { id: 'e8', row: 5, ...edge('M180 486V518', [180, 518], [180, 486]) },
];

/** A colour wave runs down the board, one arrow and one card at a time; it replays when the theme changes. */
export const WelcomeDiagram: React.FC<{ language: SupportedLanguage; themeId: string }> = ({ language, themeId }) => {
  const { t } = useTranslation();
  const [wave, setWave] = useState(1);
  const lastTheme = useRef(themeId);

  useEffect(() => {
    if (lastTheme.current === themeId) return;
    lastTheme.current = themeId;
    setWave((value) => value + 1);
  }, [themeId]);

  return (
    <Board w={360} h={600}>
      <Layer>
        {EDGES.map((item) => <EdgeLine key={item.id} edge={item} delay={item.row * STEP_MS} runKey={wave} />)}
      </Layer>
      {CARDS.map((card, index) => (
        <Card
          key={card.id}
          id={card.id}
          box={card.box}
          kind={card.kind}
          icon={card.icon}
          title={t(`onboarding.scene.${card.id}.title`)}
          sub={t(`onboarding.scene.${card.id}.sub`)}
          wave
          runKey={wave}
          delay={(card.row + 1) * STEP_MS}
          textKey={language}
          textDelay={index * 60}
        />
      ))}
      <Layer className="sc-ports">
        {EDGES.map((item) => <EdgeEnds key={item.id} edge={item} delay={item.row * STEP_MS} runKey={wave} />)}
        <circle className="sc-entry" cx="180" cy="10" r="4.5" />
      </Layer>
    </Board>
  );
};
