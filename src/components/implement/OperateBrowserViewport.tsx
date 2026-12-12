import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import type { OperateBrowserSession } from '../../services/operateBrowserSession';
import { fitBrowserViewport, previewSizes, type BrowserFormat, type BrowserSize } from '../../services/operateBrowserViewport';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import NativeOperateBrowserView from './NativeOperateBrowserView';

const button = 'size-6 border-transparent bg-transparent';
const zoomLevels = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

export function ViewportControls({ session, close }: { session: OperateBrowserSession; close: () => void }) {
  const { t } = useTranslation();
  const { format, rotated, zoom } = useStore(session.state);
  const position = zoomLevels.indexOf(zoom);
  const formats = {
    fit: t('implement.operatePanel.fit'), phone: t('implement.operatePanel.phone'),
    tablet: t('implement.operatePanel.tablet'), desktop: t('implement.operatePanel.desktop'),
  };
  return <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-muted/25 px-2 py-1 text-xs">
    <select value={format} aria-label={t('implement.operatePanel.viewport')}
      className="h-7 min-w-24 flex-1 truncate rounded-md border border-border bg-background px-1 text-xs"
      onChange={event => session.state.setState({ format: event.target.value as BrowserFormat, rotated: false })}>
      {(Object.keys(formats) as BrowserFormat[]).map(name => {
        if (name === 'fit') return <option key={name} value={name}>{formats.fit}</option>;
        const [width, height] = previewSizes[name];
        const turn = format === name && rotated;
        return <option key={name} value={name}>{formats[name]} · {turn ? height : width} × {turn ? width : height}</option>;
      })}
    </select>
    <PanelHeaderIconButton icon="rotate-ccw" className={button} disabled={format === 'fit'} pressed={rotated}
      label={t('implement.operatePanel.rotate')} onClick={() => session.state.setState({ rotated: !rotated })} />
    <div className="ml-auto flex items-center gap-0.5">
      <PanelHeaderIconButton icon="minus" className={button} label={t('implement.operatePanel.zoomOut')} disabled={position <= 0}
        onClick={() => session.state.setState({ zoom: zoomLevels[position - 1] })} />
      <button className="h-6 w-10 rounded-md tabular-nums hover:bg-accent" type="button" title={t('common.reset')}
        onClick={() => session.state.setState({ zoom: 1 })}>{Math.round(zoom * 100)}%</button>
      <PanelHeaderIconButton icon="plus" className={button} label={t('implement.operatePanel.zoomIn')} disabled={position === zoomLevels.length - 1}
        onClick={() => session.state.setState({ zoom: zoomLevels[position + 1] })} />
      <PanelHeaderIconButton icon="x" className={button} label={t('common.close')} onClick={close} />
    </div>
  </div>;
}

export default function OperateBrowserViewport({ session, active }: { session: OperateBrowserSession; active: boolean }) {
  const { t } = useTranslation();
  const { format, rotated, location, revision, zoom } = useStore(session.state);
  const stage = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<BrowserSize>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = stage.current;
    if (!active || !node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setSpace({ width, height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active]);
  const { width, height, scale } = fitBrowserViewport(space, format, rotated);
  const factor = scale * zoom || 1;
  return <div ref={stage} className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-muted/40">
    <div className="relative flex h-full w-full overflow-hidden" style={format === 'fit' ? undefined : { width, height }}>
      {session.native
        ? <NativeOperateBrowserView session={session} active={active} pageZoom={factor} position={space.width + '/' + space.height} />
        : <iframe key={revision} src={location} title={t('implement.operatePanel.browser')}
          sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" className="absolute left-0 top-0 origin-top-left border-0 bg-white"
          style={{ width: 100 / factor + '%', height: 100 / factor + '%', transform: 'scale(' + factor + ')' }} />}
    </div>
  </div>;
}
