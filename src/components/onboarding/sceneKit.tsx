import React, { createContext, useContext } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** One step of a causal sequence: an arrow draws for this long, then the card it feeds lights up. */
export const STEP_MS = 260;

export const cssVars = (values: Record<string, string | number>) => values as React.CSSProperties;
export const timing = (delay: number, step = STEP_MS) => cssVars({ '--at': `${delay}ms`, '--step': `${step}ms` });
const pct = (value: number, total: number) => `${(value / total) * 100}%`;

const BoardSize = createContext({ w: 360, h: 600 });

/** A drawing grid of w x h units; every length inside scales with the panel. */
export const Board: React.FC<{ w: number; h: number; children: React.ReactNode }> = ({ w, h, children }) => (
  <BoardSize.Provider value={{ w, h }}>
    <div className="sc-board" style={cssVars({ '--ratio': w / h, aspectRatio: `${w} / ${h}`, fontSize: `calc(var(--w) / ${w})` })}>{children}</div>
  </BoardSize.Provider>
);

export const Layer: React.FC<{ className?: string; children: React.ReactNode }> = ({ className, children }) => {
  const { w, h } = useContext(BoardSize);
  return <svg className={cn('sc-layer', className)} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="presentation">{children}</svg>;
};

/** An arrowhead: `angle` is in degrees, 0 pointing down. */
export interface Tip { at: [number, number]; angle?: number }
export interface EdgeSpec { d: string; tips: Tip[]; from?: [number, number] }

interface EdgeProps {
  edge: EdgeSpec;
  on?: boolean;
  hot?: boolean;
  quiet?: boolean;
  delay?: number;
  step?: number;
  runKey?: React.Key;
}

/** The line of an edge: a quiet base, and a coloured copy that draws itself over it when `on`. */
export const EdgeLine: React.FC<EdgeProps> = ({ edge, on = true, hot, quiet, delay = 0, step, runKey }) => (
  <g data-on={on} data-hot={hot} data-quiet={quiet} style={timing(delay, step)}>
    <path className="sc-edge" d={edge.d} />
    <path key={runKey} className="sc-fill" d={edge.d} pathLength={100} />
    <path className="sc-hot" d={edge.d} />
  </g>
);

/** Ports and arrowheads of an edge, drawn above the cards. */
export const EdgeEnds: React.FC<EdgeProps> = ({ edge, on = true, hot, quiet, delay = 0, step, runKey }) => (
  <g data-on={on} data-hot={hot} data-quiet={quiet} style={timing(delay, step)}>
    {edge.from && <circle className="sc-port" cx={edge.from[0]} cy={edge.from[1]} r="3" />}
    {edge.from && <circle key={runKey} className="sc-port-on" cx={edge.from[0]} cy={edge.from[1]} r="3" />}
    {edge.tips.map(({ at, angle = 0 }) => {
      const transform = `translate(${at[0]} ${at[1]}) rotate(${angle})`;
      return (
        <g key={`${at[0]}-${at[1]}`} transform={transform}>
          <path className="sc-tip" d="M-4 -6L0 0L4 -6Z" />
          <path key={runKey} className="sc-tip-on" d="M-4 -6L0 0L4 -6Z" />
        </g>
      );
    })}
  </g>
);

export type CardKind = 'step' | 'human' | 'result' | 'doc' | 'node';
interface CardProps {
  id: string;
  box: [x: number, y: number, w: number, h: number];
  kind?: CardKind;
  icon?: LucideIcon;
  glyph?: React.ReactNode;
  title?: string;
  sub?: string;
  on?: boolean;
  hot?: boolean;
  ghost?: boolean;
  stack?: boolean;
  delay?: number;
  step?: number;
  /** Restarts the colour wave (welcome) or the light-up (other diagrams) when it changes. */
  runKey?: React.Key;
  wave?: boolean;
  textKey?: string;
  textDelay?: number;
}

export const Card: React.FC<CardProps> = ({
  id, box: [x, y, w, h], kind = 'step', icon: Icon, glyph, title, sub, on = true, hot, ghost, stack, delay = 0, step, runKey, wave, textKey, textDelay = 0,
}) => {
  const { w: W, h: H } = useContext(BoardSize);
  return (
    <div
      className="sc-card"
      data-id={id}
      data-kind={kind}
      data-on={on}
      data-hot={hot}
      data-ghost={ghost}
      data-stack={stack}
      style={{ ...timing(delay, step), left: pct(x, W), top: pct(y, H), width: pct(w, W), height: pct(h, H) }}
    >
      <span className="sc-clip">
        {wave ? <span key={runKey} className="sc-wave" /> : <span key={runKey} className="sc-on">{kind === 'node' && glyph}</span>}
      </span>
      {kind === 'node' ? <span className="sc-glyph">{glyph}</span> : Icon && (
        <span key={wave ? runKey : undefined} className="sc-tile" data-fill={wave ? 'wave' : undefined}>
          <Icon strokeWidth={2} />
          {!wave && <span key={runKey} className="sc-tile-on"><Icon strokeWidth={2} /></span>}
        </span>
      )}
      {title && (
        <span key={textKey} className="sc-text" style={cssVars({ '--d': `${textDelay}ms` })}>
          <span className="sc-title">{title}</span>
          {sub && <span className="sc-sub">{sub}</span>}
        </span>
      )}
    </div>
  );
};
