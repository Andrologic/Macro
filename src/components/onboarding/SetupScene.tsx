import React, { useEffect, useRef, useState } from 'react';
import { Check, ClipboardCheck, MessageSquarePlus, PenLine, Palette, Search, Send, UserCheck, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SupportedLanguage } from '../../i18n/languages';

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// The board is drawn on a 360 x 600 grid; every size scales with the panel.
const W = 360;
const H = 600;

type Kind = 'step' | 'human' | 'result';
interface CardDef { id: string; icon: LucideIcon; kind: Kind; x: number; y: number; w: number; row: number }

const CARDS: CardDef[] = [
  { id: 'request', icon: MessageSquarePlus, kind: 'step', x: 60, y: 28, w: 240, row: 0 },
  { id: 'research', icon: Search, kind: 'step', x: 60, y: 126, w: 240, row: 1 },
  { id: 'write', icon: PenLine, kind: 'step', x: 5, y: 224, w: 170, row: 2 },
  { id: 'illustrate', icon: Palette, kind: 'step', x: 185, y: 224, w: 170, row: 2 },
  { id: 'review', icon: ClipboardCheck, kind: 'step', x: 60, y: 322, w: 240, row: 3 },
  { id: 'approve', icon: UserCheck, kind: 'human', x: 60, y: 420, w: 240, row: 4 },
  { id: 'result', icon: Send, kind: 'result', x: 60, y: 518, w: 240, row: 5 },
];
const CARD_H = 66;

interface EdgeDef { id: string; d: string; tip: [number, number]; from: [number, number]; to: string; row: number }
const EDGES: EdgeDef[] = [
  { id: 'e1', d: 'M180 10V28', tip: [180, 28], from: [180, 10], to: 'request', row: 0 },
  { id: 'e2', d: 'M180 94V126', tip: [180, 126], from: [180, 94], to: 'research', row: 0 },
  { id: 'e3', d: 'M180 192V204Q180 212 172 212H98Q90 212 90 220V224', tip: [90, 224], from: [180, 192], to: 'write', row: 1 },
  { id: 'e4', d: 'M180 192V204Q180 212 188 212H262Q270 212 270 220V224', tip: [270, 224], from: [180, 192], to: 'illustrate', row: 1 },
  { id: 'e5', d: 'M90 290V302Q90 310 98 310H172Q180 310 180 318V322', tip: [180, 322], from: [90, 290], to: 'review', row: 2 },
  { id: 'e6', d: 'M270 290V302Q270 310 262 310H188Q180 310 180 318V322', tip: [180, 322], from: [270, 290], to: 'review', row: 2 },
  { id: 'e7', d: 'M180 388V420', tip: [180, 420], from: [180, 388], to: 'approve', row: 3 },
  { id: 'e8', d: 'M180 486V518', tip: [180, 518], from: [180, 486], to: 'result', row: 4 },
];

// Run order: edge pulses first, then the cards they feed work, then finish.
const GROUPS = [
  { run: ['request'], pulse: ['e1'], work: 900 },
  { run: ['research'], pulse: ['e2'], work: 1200 },
  { run: ['write', 'illustrate'], pulse: ['e3', 'e4'], work: 1300, then: ['write'], extra: 600 },
  { run: ['review'], pulse: ['e5', 'e6'], work: 1100 },
  { run: ['approve'], pulse: ['e7'], work: 1400 },
  { run: ['result'], pulse: ['e8'], work: 0 },
];
type CardState = 'pending' | 'active' | 'done';
type Frame = { states: Record<string, CardState>; pulse: string[]; ms: number };

const buildFrames = (): Frame[] => {
  const states = Object.fromEntries(CARDS.map((card) => [card.id, 'pending'])) as Record<string, CardState>;
  const frames: Frame[] = [{ states: { ...states }, pulse: [], ms: 700 }];
  const push = (pulse: string[], ms: number) => frames.push({ states: { ...states }, pulse, ms });
  for (const group of GROUPS) {
    push(group.pulse, 700);
    if (group.work === 0) { group.run.forEach((id) => { states[id] = 'done'; }); push([], 2800); continue; }
    group.run.forEach((id) => { states[id] = 'active'; });
    push([], group.work);
    if (group.then) {
      group.then.forEach((id) => { states[id] = 'done'; });
      push([], group.extra ?? 0);
    }
    group.run.forEach((id) => { states[id] = 'done'; });
  }
  return frames;
};
const FRAMES = buildFrames();
// Still picture for reduced motion: early steps done, one still working.
const STILL: Record<string, CardState> = { request: 'done', research: 'done', write: 'done', illustrate: 'done', review: 'active', approve: 'pending', result: 'pending' };
const ALL_DONE = Object.fromEntries(CARDS.map((card) => [card.id, 'done'])) as Record<string, CardState>;

const cssVars = (values: Record<string, string | number>) => values as React.CSSProperties;
const pct = (value: number, total: number) => `${(value / total) * 100}%`;

interface SetupSceneProps {
  awake: boolean;
  working?: boolean;
  language: SupportedLanguage;
  themeId: string;
  leaving?: boolean;
}

/** Decorative workflow: a draft until an AI is connected, then a run that plays on a loop. */
export const SetupScene: React.FC<SetupSceneProps> = ({ awake, working = false, language, themeId, leaving = false }) => {
  const { t } = useTranslation();
  const [reduced] = useState(prefersReducedMotion);
  const [frame, setFrame] = useState(0);
  const [wave, setWave] = useState(0);
  const last = useRef({ themeId, awake });

  useEffect(() => {
    const before = last.current;
    last.current = { themeId, awake };
    if (before.themeId !== themeId || (awake && !before.awake)) setWave((value) => value + 1);
  }, [themeId, awake]);

  const running = working && !reduced && !leaving;
  useEffect(() => {
    if (!running) { setFrame(0); return undefined; }
    let index = 0;
    let timer = 0;
    const next = () => {
      timer = window.setTimeout(() => { index = (index + 1) % FRAMES.length; setFrame(index); next(); }, FRAMES[index].ms);
    };
    setFrame(0);
    next();
    return () => window.clearTimeout(timer);
  }, [running]);

  const live = leaving || working;
  const states: Record<string, CardState> | null = leaving ? ALL_DONE : !working ? null : reduced ? STILL : FRAMES[frame].states;
  const pulse = running ? FRAMES[frame].pulse : [];
  const lit = (edge: EdgeDef) => (states ? states[edge.to] !== 'pending' : awake);
  const mode = live ? 'run' : awake ? 'ready' : 'draft';

  return (
    <div aria-hidden="true" className="sc-root" data-awake={awake} data-working={working} data-leaving={leaving} data-mode={mode}>
      <div className="sc-board" style={cssVars({ '--ratio': W / H })}>
        <svg className="sc-layer" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="presentation">
          <circle className="sc-entry-ring" cx="180" cy="10" r="9" data-pulse={running && frame > 0 && frame < 3 ? 'on' : 'off'} />
          {EDGES.map((edge) => (
            <g key={edge.id}>
              <path className="sc-edge" d={edge.d} data-lit={lit(edge)} />
              {pulse.includes(edge.id) && <path key={frame} className="sc-pulse" d={edge.d} pathLength={100} />}
              {wave > 0 && !reduced && (
                <path key={`w${wave}`} className="sc-wave-edge" d={edge.d} pathLength={100} style={{ animationDelay: `${edge.row * 150 + 80}ms` }} />
              )}
            </g>
          ))}
        </svg>

        {CARDS.map((card, index) => {
          const state = states?.[card.id] ?? 'idle';
          const Icon = card.icon;
          return (
            <div
              key={card.id}
              className="sc-card"
              data-id={card.id}
              data-kind={card.kind}
              data-state={state}
              style={{ left: pct(card.x, W), top: pct(card.y, H), width: pct(card.w, W), height: pct(CARD_H, H), '--i': index } as React.CSSProperties}
            >
              <span className="sc-clip">
                {wave > 0 && !reduced && <span key={`w${wave}`} className="sc-wave" style={{ animationDelay: `${card.row * 150}ms` }} />}
                <span className="sc-bar" />
              </span>
              <span className="sc-tile">
                <Icon strokeWidth={2} />
                <span className="sc-status"><Check strokeWidth={4} /></span>
              </span>
              <span key={language} className="sc-text" style={cssVars({ '--d': `${index * 60}ms` })}>
                <span className="sc-title">{t(`onboarding.scene.${card.id}.title`)}</span>
                <span className="sc-sub">{t(`onboarding.scene.${card.id}.sub`)}</span>
              </span>
            </div>
          );
        })}

        <svg className="sc-layer sc-ports" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="presentation">
          {EDGES.map((edge) => (
            <g key={edge.id} data-lit={lit(edge)}>
              <path className="sc-tip" d={`M${edge.tip[0] - 4} ${edge.tip[1] - 6}L${edge.tip[0]} ${edge.tip[1]}L${edge.tip[0] + 4} ${edge.tip[1] - 6}Z`} />
              {edge.id !== 'e1' && <circle className="sc-port" cx={edge.from[0]} cy={edge.from[1]} r="3" />}
            </g>
          ))}
          <circle className="sc-entry" cx="180" cy="10" r="4.5" />
        </svg>
      </div>
    </div>
  );
};
