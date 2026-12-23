import React, { useEffect, useRef, useState } from 'react';
import { ClipboardCheck, MessageSquarePlus, PenLine, Palette, Search, Send, UserCheck, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SupportedLanguage } from '../../i18n/languages';

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// The board is drawn on a 360 x 600 grid; every size scales with the panel.
const W = 360;
const H = 600;
const CARD_H = 66;
// The colour runs down the board one connection at a time: arrow, card, arrow, card.
const STEP_MS = 260;

interface CardDef { id: string; icon: LucideIcon; kind: 'start' | 'agent' | 'human' | 'result'; x: number; y: number; w: number; row: number }
const CARDS: CardDef[] = [
  { id: 'request', icon: MessageSquarePlus, kind: 'start', x: 60, y: 28, w: 240, row: 0 },
  { id: 'research', icon: Search, kind: 'agent', x: 60, y: 126, w: 240, row: 1 },
  { id: 'write', icon: PenLine, kind: 'agent', x: 5, y: 224, w: 170, row: 2 },
  { id: 'illustrate', icon: Palette, kind: 'agent', x: 185, y: 224, w: 170, row: 2 },
  { id: 'review', icon: ClipboardCheck, kind: 'agent', x: 60, y: 322, w: 240, row: 3 },
  { id: 'approve', icon: UserCheck, kind: 'human', x: 60, y: 420, w: 240, row: 4 },
  { id: 'result', icon: Send, kind: 'result', x: 60, y: 518, w: 240, row: 5 },
];

/** `row` is the row of the card the connection leads to. */
interface EdgeDef { id: string; d: string; tip: [number, number]; from?: [number, number]; row: number }
const EDGES: EdgeDef[] = [
  { id: 'e1', d: 'M180 10V28', tip: [180, 28], row: 0 },
  { id: 'e2', d: 'M180 94V126', tip: [180, 126], from: [180, 94], row: 1 },
  { id: 'e3', d: 'M180 192V204Q180 212 172 212H98Q90 212 90 220V224', tip: [90, 224], from: [180, 192], row: 2 },
  { id: 'e4', d: 'M180 192V204Q180 212 188 212H262Q270 212 270 220V224', tip: [270, 224], from: [180, 192], row: 2 },
  { id: 'e5', d: 'M90 290V302Q90 310 98 310H172Q180 310 180 318V322', tip: [180, 322], from: [90, 290], row: 3 },
  { id: 'e6', d: 'M270 290V302Q270 310 262 310H188Q180 310 180 318V322', tip: [180, 322], from: [270, 290], row: 3 },
  { id: 'e7', d: 'M180 388V420', tip: [180, 420], from: [180, 388], row: 4 },
  { id: 'e8', d: 'M180 486V518', tip: [180, 518], from: [180, 486], row: 5 },
];

const cssVars = (values: Record<string, string | number>) => values as React.CSSProperties;
const at = (row: number) => cssVars({ '--at': `${row * STEP_MS}ms`, '--step': `${STEP_MS}ms` });
const pct = (value: number, total: number) => `${(value / total) * 100}%`;

const EdgeEnds: React.FC<{ edge: EdgeDef; on: boolean }> = ({ edge: { tip: [x, y], from, row }, on }) => (
  <g className="sc-ends" data-on={on} style={at(row)}>
    <path className="sc-tip" d={`M${x - 4} ${y - 6}L${x} ${y}L${x + 4} ${y - 6}Z`} />
    {from && <circle className="sc-port" cx={from[0]} cy={from[1]} r="3" />}
  </g>
);

export interface SceneAi { connected: boolean; name?: string }
interface SetupSceneProps {
  /** Set on the AI step: each agent block then names the AI it would work with. */
  ai?: SceneAi;
  language: SupportedLanguage;
  themeId: string;
  leaving?: boolean;
}

/** Decorative sample blueprint. It never plays a run: colour flows down once when the theme changes or an AI connects. */
export const SetupScene: React.FC<SetupSceneProps> = ({ ai, language, themeId, leaving = false }) => {
  const { t } = useTranslation();
  const [wave, setWave] = useState(1);
  const lastTheme = useRef(themeId);
  const lit = !ai || ai.connected;

  useEffect(() => {
    if (lastTheme.current === themeId) return;
    lastTheme.current = themeId;
    setWave((value) => value + 1);
  }, [themeId]);

  return (
    <div aria-hidden="true" className="sc-root" data-lit={lit} data-leaving={leaving}>
      <div className="sc-board" style={cssVars({ '--ratio': W / H })}>
        <svg className="sc-layer" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="presentation">
          {EDGES.map((edge) => (
            <g key={edge.id} style={at(edge.row)}>
              <path className="sc-edge" d={edge.d} />
              {lit && <path key={wave} className="sc-fill" d={edge.d} pathLength={100} />}
            </g>
          ))}
        </svg>

        {CARDS.map((card, index) => {
          const Icon = card.icon;
          return (
            <div
              key={card.id}
              className="sc-card"
              data-id={card.id}
              data-kind={card.kind}
              style={{ ...at(card.row + 1), left: pct(card.x, W), top: pct(card.y, H), width: pct(card.w, W), height: pct(CARD_H, H) }}
            >
              {lit && <span key={`w${wave}`} className="sc-wave" />}
              <span key={`t${lit ? wave : 0}`} className="sc-tile"><Icon strokeWidth={2} /></span>
              <span key={language} className="sc-text" style={cssVars({ '--d': `${index * 60}ms` })}>
                <span className="sc-title">{t(`onboarding.scene.${card.id}.title`)}</span>
                {ai && card.kind === 'agent' ? (
                  <span className="sc-ai" data-on={ai.connected} data-empty={!ai.name}>
                    <span key={ai.name ?? ''} className="sc-ai-name" style={cssVars({ '--d': `${card.row * 25}ms` })}>
                      {ai.name ?? t('onboarding.scene.noAi')}
                    </span>
                  </span>
                ) : <span className="sc-sub">{t(`onboarding.scene.${card.id}.sub`)}</span>}
              </span>
            </div>
          );
        })}

        <svg className="sc-layer" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="presentation">
          {EDGES.map((edge) => (
            <g key={edge.id}>
              <EdgeEnds edge={edge} on={false} />
              {lit && <EdgeEnds key={wave} edge={edge} on />}
            </g>
          ))}
          <circle className="sc-entry" cx="180" cy="10" r="4.5" />
        </svg>
      </div>
    </div>
  );
};
