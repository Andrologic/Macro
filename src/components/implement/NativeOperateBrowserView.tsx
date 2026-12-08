import { useEffect, useEffectEvent, useRef } from 'react';
import { closeOperateBrowser, listenToOperateBrowserPage, syncOperateBrowser } from '../../services/tauriIpc';
import { useAppStore } from '../../stores/useAppStore';
import { getEffectiveUiZoomScale } from '../../utils/uiZoom';
import { hasOpenDialog } from '../ui/dialogPresence';

type Navigation = { url: string; reload: boolean };

export default function NativeOperateBrowserView({ navigation, onPage, onError }: {
  navigation: Navigation;
  onPage: (url: string) => void;
  onError: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const syncNavigation = useRef<() => void>(null);
  const zoom = useAppStore(state => getEffectiveUiZoomScale(state.uiZoomMode, state.uiZoomLevel));
  const readNavigation = useEffectEvent(() => navigation);
  const readZoom = useEffectEvent(() => zoom);
  const receivePage = useEffectEvent(onPage);
  const reportFailure = useEffectEvent(onError);

  useEffect(() => {
    const node = host.current!;
    const label = `operate-browser-${crypto.randomUUID()}`;
    let active = true;
    let loaded: Navigation | undefined;
    let lastBounds = '';
    let pending = false;
    let frame = 0;
    let request = Promise.resolve();
    const listener = listenToOperateBrowserPage(label, url => {
      if (active) receivePage(url);
    }).catch(() => undefined);

    const schedule = () => {
      if (active && !frame) frame = requestAnimationFrame(sync);
    };
    const sync = () => {
      frame = 0;
      if (!active || pending) return;
      const { x, y, width, height } = node.getBoundingClientRect();
      const visible = width > 0 && height > 0 && !hasOpenDialog() && !document.querySelector('[role="menu"]');
      const scale = readZoom();
      const bounds = visible ? { x: x * scale, y: y * scale, width: width * scale, height: height * scale } : null;
      const boundsKey = JSON.stringify(bounds);
      const next = readNavigation();
      const changed = visible && next !== loaded;
      if (boundsKey === lastBounds && !changed) return;

      pending = true;
      request = listener.then(async () => {
        if (!active) return;
        try {
          await syncOperateBrowser({
            label, bounds,
            url: changed ? next.url : null,
            reload: changed && next.reload,
          });
          lastBounds = boundsKey;
          if (changed) loaded = next;
          schedule();
        } catch {
          lastBounds = boundsKey;
          if (changed) loaded = next;
          if (active) reportFailure();
        } finally {
          pending = false;
        }
      });
    };

    const resize = new ResizeObserver(schedule);
    resize.observe(node);
    const overlays = new MutationObserver(schedule);
    overlays.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', schedule);
    syncNavigation.current = schedule;
    schedule();
    return () => {
      active = false;
      syncNavigation.current = null;
      cancelAnimationFrame(frame);
      resize.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', schedule);
      void listener.then(unlisten => unlisten?.());
      void request.then(() => closeOperateBrowser(label)).catch(() => undefined);
    };
  }, []);

  useEffect(() => { syncNavigation.current?.(); }, [navigation, zoom]);

  return <div ref={host} className="min-h-0 flex-1" />;
}
