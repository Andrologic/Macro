import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import type { OperateBrowserSession } from '../../services/operateBrowserSession';
import { useAppStore } from '../../stores/useAppStore';
import { getEffectiveUiZoomScale } from '../../utils/uiZoom';
import { hasOpenDialog } from '../ui/dialogPresence';

const overlay = '[role="menu"],[role="dialog"][aria-modal="true"],[data-macro-dialog-root]';

function touchesOverlay(records: MutationRecord[]) {
  return records.some(record => record.type === 'attributes' ||
    [...record.addedNodes, ...record.removedNodes].some(node =>
      node instanceof window.Element && (node.matches(overlay) || node.querySelector(overlay))));
}

export default function NativeOperateBrowserView({ session, active, pageZoom, position }: {
  session: OperateBrowserSession;
  active: boolean;
  pageZoom: number;
  position?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const schedule = useRef<() => void>(null);
  const zoom = useAppStore(state => getEffectiveUiZoomScale(state.uiZoomMode, state.uiZoomLevel));
  const scales = useEffectEvent(() => ({ zoom, pageZoom }));

  useLayoutEffect(() => {
    const node = host.current;
    if (!active || !node) return;
    let frame = 0;
    let masked = false;
    const sync = () => {
      frame = 0;
      if (masked) return;
      const { x, y, width, height } = node.getBoundingClientRect();
      const scale = scales();
      session.present(width > 0 && height > 0 ? {
        bounds: {
          x: Math.max(0, x) * scale.zoom, y: Math.max(0, y) * scale.zoom,
          width: width * scale.zoom, height: height * scale.zoom,
        },
        zoom: Math.min(4, Math.max(0.1, scale.pageZoom * scale.zoom)),
      } : null);
    };
    const request = () => {
      if (!frame && !masked) frame = requestAnimationFrame(sync);
    };
    const visibility = () => {
      const next = document.hidden || hasOpenDialog() || Boolean(document.querySelector('[role="menu"]'));
      if (masked === next) return;
      masked = next;
      if (masked) session.present(null);
      else request();
    };
    const resize = new ResizeObserver(request);
    resize.observe(node);
    const overlays = new MutationObserver(records => { if (touchesOverlay(records)) visibility(); });
    overlays.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['role', 'aria-modal', 'data-macro-dialog-root'],
    });
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('resize', request);
    window.addEventListener('transitionend', request);
    schedule.current = request;
    visibility();
    request();

    // History API mutations may not trigger a page load. Ask the engine only
    // while the tab can be seen, without installing a bridge in the page.
    const history = window.setInterval(() => { if (!masked) void session.navigate('status'); }, 1500);
    return () => {
      schedule.current = null;
      cancelAnimationFrame(frame);
      window.clearInterval(history);
      resize.disconnect();
      overlays.disconnect();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('resize', request);
      window.removeEventListener('transitionend', request);
      session.present(null);
    };
  }, [active, session]);

  useEffect(() => { schedule.current?.(); }, [zoom, pageZoom, position]);
  return <div ref={host} className="min-h-0 min-w-0 flex-1" />;
}
