import React, { useState } from 'react';
import { Board, Card, EdgeEnds, EdgeLine, Layer, cssVars, type EdgeSpec } from './sceneKit';

export interface ProviderNode { id: string; name: string; connected: boolean }

const W = 360;
const H = 600;
const CX = 180;
const CY = 304;
const RX = 128;
const RY = 222;
const NODE = 44;
const HUB = 40;
const DRAW_MS = 600;
const STAGGER_MS = 160;
const PLACEHOLDERS = 5;
const LOGO = 'M12 3L4 20C9 18 15 18 20 20Z';

interface Slot { key: string; x: number; y: number; edge: EdgeSpec; name?: string; connected: boolean }

/** Nodes sit on an ellipse around the hub; each link is a curve swirling in the same direction. */
const arrange = (items: Array<{ id: string; name?: string; connected: boolean }>): Slot[] =>
  items.map((item, index) => {
    const angle = ((-90 + (360 * index) / items.length) * Math.PI) / 180;
    const x = CX + RX * Math.cos(angle);
    const y = CY + RY * Math.sin(angle);
    const length = Math.hypot(CX - x, CY - y);
    const [ux, uy] = [(CX - x) / length, (CY - y) / length];
    const start: [number, number] = [x + ux * (NODE / 2 + 7), y + uy * (NODE / 2 + 7)];
    const end: [number, number] = [CX - ux * (HUB + 9), CY - uy * (HUB + 9)];
    const bend = Math.hypot(end[0] - start[0], end[1] - start[1]) * 0.22;
    const control = [(start[0] + end[0]) / 2 - uy * bend, (start[1] + end[1]) / 2 + ux * bend];
    const heading = (Math.atan2(end[1] - control[1], end[0] - control[0]) * 180) / Math.PI - 90;
    const edge: EdgeSpec = {
      d: `M${start[0].toFixed(1)} ${start[1].toFixed(1)}Q${control[0].toFixed(1)} ${control[1].toFixed(1)} ${end[0].toFixed(1)} ${end[1].toFixed(1)}`,
      tips: [{ at: end, angle: heading }],
      from: start,
    };
    return { key: item.id, x, y, edge, name: item.name, connected: item.connected };
  });

const PLACEHOLDER_SLOTS = arrange(Array.from({ length: PLACEHOLDERS }, (_, index) => ({ id: `slot-${index}`, connected: false })));

/** Macro at the centre and the listed providers around it: a link draws itself once when a provider connects. */
export const ConnectionsDiagram: React.FC<{ providers: ProviderNode[]; hotId: string | null }> = ({ providers, hotId }) => {
  const slots = providers.length > 0 ? arrange(providers) : PLACEHOLDER_SLOTS;
  const placeholder = providers.length === 0;
  // Links already connected when the page opens draw top to bottom; later ones start at once.
  const [openingDelays] = useState(() => new Map(
    slots.filter((slot) => slot.connected).sort((a, b) => a.y - b.y).map((slot, rank) => [slot.key, rank * STAGGER_MS] as const),
  ));
  const delayOf = (key: string) => openingDelays.get(key) ?? 0;
  const connectedCount = slots.filter((slot) => slot.connected).length;

  return (
    <Board w={W} h={H}>
      <Layer>
        <ellipse className="sc-orbit" cx={CX} cy={CY} rx={RX} ry={RY} />
        {slots.map((slot) => (
          <EdgeLine
            key={slot.key}
            edge={slot.edge}
            on={slot.connected}
            hot={hotId === slot.key}
            quiet={!slot.connected}
            delay={delayOf(slot.key)}
            step={DRAW_MS}
          />
        ))}
      </Layer>
      {slots.map((slot) => (
        <React.Fragment key={slot.key}>
          <Card
            id={slot.key}
            kind="node"
            box={[slot.x - NODE / 2, slot.y - NODE / 2, NODE, NODE]}
            glyph={slot.name ? Array.from(slot.name)[0]?.toUpperCase() : undefined}
            on={slot.connected}
            hot={hotId === slot.key}
            ghost={placeholder}
            delay={delayOf(slot.key)}
            step={DRAW_MS}
          />
          {slot.name && (
            <span
              className="sc-node-label"
              data-on={slot.connected}
              data-hot={hotId === slot.key}
              style={cssVars({ left: `${(slot.x / W) * 100}%`, top: `${((slot.y + (slot.y < CY ? -1 : 1) * 36) / H) * 100}%` })}
            >
              {slot.name}
            </span>
          )}
        </React.Fragment>
      ))}
      <Layer className="sc-ports">
        {slots.map((slot) => (
          <EdgeEnds
            key={slot.key}
            edge={slot.edge}
            on={slot.connected}
            hot={hotId === slot.key}
            quiet={!slot.connected}
            delay={delayOf(slot.key)}
            step={DRAW_MS}
          />
        ))}
      </Layer>
      <div
        className="sc-hub"
        data-on={connectedCount > 0}
        style={cssVars({ left: `${((CX - HUB) / W) * 100}%`, top: `${((CY - HUB) / H) * 100}%`, width: `${((HUB * 2) / W) * 100}%`, height: `${((HUB * 2) / H) * 100}%`, '--at': `${DRAW_MS}ms` })}
      >
        <span className="sc-hub-halo" />
        <svg viewBox="0 0 24 24" className="sc-hub-logo"><path d={LOGO} /></svg>
        <svg viewBox="0 0 24 24" className="sc-hub-logo sc-hub-logo-on"><path d={LOGO} /></svg>
      </div>
    </Board>
  );
};
