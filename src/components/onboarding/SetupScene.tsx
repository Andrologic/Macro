import React, { useEffect, useRef, useState } from 'react';
import type { SupportedLanguage } from '../../i18n/languages';

export const GREETINGS: Record<SupportedLanguage, string> = {
  en: 'Hello', fr: 'Bonjour', de: 'Hallo', es: 'Hola', ja: 'こんにちは', ko: '안녕하세요',
};

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const c = (variable: string, alpha = 1) => `rgb(var(--${variable}) / ${alpha})`;
const vars = (values: Record<string, string | number>) => values as React.CSSProperties;

// Every agent is Macro's triangle (public/logo.svg, upright) in a 24-unit box.
const BODY = 'M12 3L4 20C9 18 15 18 20 20Z';

type Personality = 'lead' | 'planner' | 'builder' | 'helper';

const SOFT_FOREGROUND = `color-mix(in srgb, rgb(var(--foreground)) 86%, rgb(var(--background)))`;

const LOOKS: Record<Personality, { fill: string; stroke: string; width: number; ink: string }> = {
  lead: { fill: c('primary'), stroke: c('primary'), width: 3, ink: c('primary-foreground') },
  planner: { fill: c('background'), stroke: c('primary'), width: 2.2, ink: c('foreground') },
  builder: { fill: SOFT_FOREGROUND, stroke: SOFT_FOREGROUND, width: 3, ink: c('background') },
  helper: { fill: c('muted'), stroke: c('muted-foreground', 0.7), width: 2.2, ink: c('foreground') },
};

const Face: React.FC<{ kind: Personality; ink: string; delay: number }> = ({ kind, ink, delay }) => {
  const eye = kind === 'helper' ? [0.85, 1.25, 1.1, 1.1] : [0.95, 1.3, 0.95, 1.3];
  const line = { fill: 'none', stroke: ink, strokeWidth: 0.7, strokeLinecap: 'round' as const };
  return (
    <g className="sc-face" style={vars({ '--follow': kind === 'lead' ? 0.5 : 0.35 })}>
      <g className="sc-eyes-open">
        <g className="sc-blink" style={{ animationDelay: `${delay}s` }}>
          <ellipse cx="9.7" cy="13.3" rx={eye[0]} ry={eye[1]} fill={ink} />
          <ellipse cx="14.3" cy="13.3" rx={eye[2]} ry={eye[3]} fill={ink} />
        </g>
        {kind === 'builder' && <path d="M8.5 11.6h2.4M13.1 11.6h2.4" stroke={LOOKS.builder.fill} strokeWidth="1.4" />}
        {kind === 'lead' && <path d="M10.6 16.2Q12 17.5 13.4 16.2" {...line} />}
        {kind === 'planner' && <path d="M13.3 11.1L15 10.5" {...line} />}
        {kind === 'builder' && <path d="M10.9 16.2Q12 16.9 13.1 16.2" {...line} />}
        {kind === 'helper' && <circle cx="12" cy="16.4" r="0.6" {...line} strokeWidth={0.5} />}
      </g>
      <g className="sc-eyes-shut" {...line}>
        <path d="M8.6 13.2Q9.7 14.4 10.8 13.2M13.2 13.2Q14.3 14.4 15.4 13.2" />
      </g>
    </g>
  );
};

interface AgentProps {
  kind: Personality; x: number; y: number; scale: number; index: number; bump: number; fly: [number, number];
}

const Agent: React.FC<AgentProps> = ({ kind, x, y, scale, index, bump, fly }) => {
  const look = LOOKS[kind];
  return (
    <g transform={`translate(${x} ${y})`}>
      <g className="sc-leave" style={vars({ '--dx': `${fly[0]}px`, '--dy': `${fly[1]}px`, '--d': `${index * 45}ms` })}>
        <g className="sc-float" style={{ animationDelay: `${-index * 1.7}s` }}>
          <g key={bump} className={bump ? 'sc-hop' : undefined} style={{ animationDelay: `${index * 70}ms` }}>
            {/* Keeps the canvas from showing through a dimmed agent. */}
            <path d={BODY} transform={`scale(${scale}) translate(-12 -12)`} fill={c('background')} stroke={c('background')} strokeWidth={look.width} strokeLinejoin="round" />
            <g className="sc-agent" transform={`scale(${scale}) translate(-12 -12)`}>
              <path d={BODY} fill={look.fill} stroke={look.stroke} strokeWidth={look.width} strokeLinejoin="round" />
              {kind === 'planner' && (
                <>
                  <path d="M12 3V0.4" stroke={look.stroke} strokeWidth="1.2" strokeLinecap="round" />
                  <circle cx="12" cy="-0.6" r="1.3" fill={c('primary')} />
                </>
              )}
              <Face kind={kind} ink={look.ink} delay={index * 1.3} />
            </g>
          </g>
        </g>
      </g>
    </g>
  );
};

const EDGES = [
  'M240 76C240 98 96 90 96 112', 'M240 76C240 98 388 100 388 120',
  'M96 252C96 282 240 270 240 298', 'M388 254C388 282 240 270 240 298',
  'M240 462C240 482 110 474 110 496', 'M240 462C240 480 392 466 392 486',
];
// Where each edge starts and ends, drawn as the little ports of a blueprint.
const PORTS: [number, number][] = [[240, 76], [96, 112], [388, 120], [96, 252], [388, 254], [240, 298], [240, 462], [110, 496], [392, 486]];

const Card: React.FC<{ x: number; y: number; w: number; h: number; done?: boolean }> = ({ x, y, w, h, done }) => (
  <g className="sc-node" transform={`translate(${x} ${y})`}>
    <rect width={w} height={h} rx="11" fill={c('background')} stroke={c('border')} strokeWidth="1.5" />
    {done ? (
      <path className="sc-check" d="M13 23l5 5 9-10" fill="none" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    ) : (
      <circle cx="21" cy="23" r="6.5" fill={c('primary')} />
    )}
    <rect x="38" y={h / 2 - 7} width={w - 56} height="5" rx="2.5" fill={c('muted-foreground', 0.5)} />
    <rect x="38" y={h / 2 + 3} width={(w - 56) * 0.6} height="5" rx="2.5" fill={c('muted-foreground', 0.28)} />
  </g>
);

interface SetupSceneProps {
  awake: boolean;
  working?: boolean;
  language: SupportedLanguage;
  themeId: string;
  leaving?: boolean;
}

/** Decorative blueprint of a small agent team: it greets, reacts to the theme, sleeps until an AI is connected. */
export const SetupScene: React.FC<SetupSceneProps> = ({ awake, working = false, language, themeId, leaving = false }) => {
  const root = useRef<SVGSVGElement>(null);
  const [bump, setBump] = useState(0);
  const [reduced] = useState(prefersReducedMotion);
  const last = useRef({ themeId, awake });

  useEffect(() => {
    const before = last.current;
    last.current = { themeId, awake };
    if (before.themeId !== themeId || (awake && !before.awake)) setBump((value) => value + 1);
  }, [themeId, awake]);

  useEffect(() => {
    if (reduced) return undefined;
    let frame = 0;
    const move = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = root.current?.getBoundingClientRect();
        if (!box?.width) return;
        const clamp = (value: number) => Math.max(-1, Math.min(1, value));
        root.current?.style.setProperty('--px', String(clamp((event.clientX - box.left - box.width / 2) / (box.width / 2))));
        root.current?.style.setProperty('--py', String(clamp((event.clientY - box.top - box.height / 2) / (box.height / 2))));
      });
    };
    window.addEventListener('pointermove', move);
    return () => { window.removeEventListener('pointermove', move); cancelAnimationFrame(frame); };
  }, [reduced]);

  const greeting = GREETINGS[language];
  return (
    <div aria-hidden="true" className="sc-root flex h-full w-full items-center" data-awake={awake} data-working={working} data-leaving={leaving} data-greeting={greeting}>
      <svg ref={root} viewBox="0 0 480 580" className="mx-auto h-full max-h-[620px] w-full" role="presentation">
        <g className="sc-edges">
          {EDGES.map((path, index) => (
            <g key={path}>
              <path d={path} fill="none" stroke={c('border')} strokeWidth="2" strokeDasharray="3 7" strokeLinecap="round" />
              <path className="sc-lit" d={path} fill="none" stroke={c('primary', 0.6)} strokeWidth="2" strokeLinecap="round" />
              {working && !reduced && (
                <circle r="3.6" fill={c('primary')}>
                  <animateMotion dur="2.6s" begin={`${(index % 2) * 0.5 + Math.floor(index / 2) * 0.9}s`} repeatCount="indefinite" path={path} />
                  <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.15;0.85;1" dur="2.6s" begin={`${(index % 2) * 0.5 + Math.floor(index / 2) * 0.9}s`} repeatCount="indefinite" />
                </circle>
              )}
            </g>
          ))}
          {PORTS.map(([x, y]) => (
            <circle key={`${x}-${y}`} className="sc-port" cx={x} cy={y} r="3.5" fill={c('background')} strokeWidth="1.5" />
          ))}
        </g>

        <Card x={190} y={30} w={100} h={46} />
        <Card x={60} y={496} w={100} h={46} done />
        <Agent kind="planner" x={96} y={190} scale={5.5} index={1} bump={bump} fly={[-30, -420]} />
        <Agent kind="builder" x={388} y={190} scale={6} index={2} bump={bump} fly={[40, -430]} />
        <Agent kind="lead" x={240} y={380} scale={8.5} index={0} bump={bump} fly={[0, -560]} />
        <Agent kind="helper" x={392} y={530} scale={3.6} index={3} bump={bump} fly={[60, -600]} />

        {awake ? (
          <g key={`${language}`} className="sc-bubble">
            <path d="M322 354H424a14 14 0 0 1 14 14V384a14 14 0 0 1-14 14H322a14 14 0 0 1-14-14L291 378L308 368a14 14 0 0 1 14-14Z" fill={c('card')} stroke={c('border')} strokeWidth="1.5" strokeLinejoin="round" />
            <text x="373" y="382" textAnchor="middle" fontSize="17" fontWeight="600" fill={c('foreground')}>{greeting}</text>
          </g>
        ) : (
          <g fill={c('muted-foreground')} fontWeight="700">
            {[['z', 14, 0], ['z', 19, 1], ['Z', 25, 2]].map(([glyph, size, step]) => (
              <text key={step} className="sc-zzz" x={312 + Number(step) * 15} y={350 - Number(step) * 17} fontSize={size} style={{ animationDelay: `${Number(step) * 0.6}s` }}>{glyph}</text>
            ))}
          </g>
        )}
      </svg>
    </div>
  );
};
