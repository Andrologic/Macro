import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { OperateBrowserSession } from '../../services/operateBrowserSession';
import { startPreviewAccess, stopPreviewAccess, type AccessState } from '../../services/operatePreviewAccess';
import { previewPoint, previewSelection } from '../../services/operatePreviewSelection';
import { captureOperateBrowser, type BrowserCapture, type PreviewArea, type PreviewElement } from '../../services/tauriIpc';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { BrowserExcerptReview } from './BrowserExcerptReview';
import OperatePreviewDiagnostics from './OperatePreviewDiagnostics';
import OperatePreviewRecording from './OperatePreviewRecording';

function CaptureReview({ task, capture, close }: { task?: string; capture: BrowserCapture; close: () => void }) {
  const { t } = useTranslation();
  const { snapshot, origin, png } = capture;
  const { width, height, elements } = snapshot;
  const [picked, setPicked] = useState<PreviewElement | PreviewArea>();
  const [hover, setHover] = useState<PreviewElement | PreviewArea>();
  const start = useRef<{ x: number; y: number } | null>(null);
  const point = (e: PointerEvent) => previewPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), snapshot);
  const box = hover ?? picked;
  const element = picked && 'tag' in picked ? picked : undefined;
  const title = t('implement.operatePanel.capture');
  return <Dialog title={title} onClose={close}
    panelClassName="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-y-auto rounded-xl border border-border bg-card shadow-2xl">
    <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
      <strong className="text-sm">{title}</strong>
      <PanelHeaderIconButton icon="x" label={t('common.close')} onClick={close} />
    </div>
    <div className="grid gap-4 p-4 md:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="flex min-w-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40">
        <div className="relative w-fit max-w-full touch-none select-none"
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary) return;
            start.current = point(event);
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            const next = point(event);
            setHover(previewSelection(elements, start.current ?? next, next));
          }}
          onPointerUp={event => {
            if (!start.current || !event.isPrimary) return;
            setPicked(previewSelection(elements, start.current, point(event)));
            start.current = null;
            setHover(undefined);
          }}
          onPointerCancel={() => { start.current = null; setHover(undefined); }}
          onPointerLeave={() => setHover(undefined)}>
          <img alt={title} draggable={false} src={'data:image/png;base64,' + png} className="block max-h-[64vh] max-w-full cursor-crosshair" />
          {box && <div className="pointer-events-none absolute border-2 border-primary bg-primary/15"
            style={{ left: 100 * box.x / width + '%', top: 100 * box.y / height + '%', width: 100 * box.w / width + '%', height: 100 * box.h / height + '%' }} />}
        </div>
      </div>
      <div className="min-w-0 space-y-3">
        <p className="text-xs leading-relaxed text-muted-foreground">{t('implement.operatePanel.pickHint')}</p>
        <select className="h-8 w-full truncate rounded-md border border-border bg-background px-2 text-xs"
          aria-label={t('implement.operatePanel.element')} value={element ? elements.indexOf(element) : picked ? -2 : -1}
          onChange={event => setPicked(elements[Number(event.target.value)])}>
          <option value="-1">{t('implement.operatePanel.visiblePage')}</option>
          {picked && !element && <option value="-2">{t('implement.operatePanel.region')}</option>}
          {elements.map((entry, index) => <option key={index} value={index}>{entry.tag} · {entry.text.slice(0, 60)}</option>)}
        </select>
        <BrowserExcerptReview task={task} png={png} dismiss={close} excerpt={{
          origin, tag: element?.tag ?? (picked ? 'region' : 'viewport'), text: element?.text ?? '',
          viewport: width + ' × ' + height, area: picked && { x: picked.x, y: picked.y, w: picked.w, h: picked.h },
        }} />
      </div>
    </div>
  </Dialog>;
}

export default function LocalPreviewTools({ task, session, location }: {
  task?: string; session: OperateBrowserSession; location: string;
}) {
  const { t } = useTranslation();
  const [capture, setCapture] = useState<BrowserCapture>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<'captureFailed' | 'accessFailed' | 'diagnosticFailed' | 'recordingFailed'>();
  const [recording, setRecording] = useState<'confirm' | 'active'>();
  const endRecording = useCallback((failure: boolean) => {
    setRecording(undefined);
    if (failure) setFailed('recordingFailed');
  }, []);
  const [diagnosing, setDiagnosing] = useState(false);
  const endDiagnostic = useCallback((failure: boolean) => {
    setDiagnosing(false);
    if (failure) setFailed('diagnosticFailed');
  }, []);
  const [sharing, setSharing] = useState(false);
  const [access, setAccess] = useState<AccessState | null>(null);
  useLayoutEffect(() => () => stopPreviewAccess(session.label), [session, location, task]);
  // Only a task conversation can receive page access.
  const share = (mode: 'read' | 'interact') => {
    if (!task) return;
    setFailed(undefined);
    setSharing(false);
    void startPreviewAccess(session.label, task, location, mode, setAccess).catch(() => setFailed('accessFailed'));
  };
  const tool = 'inline-flex h-6 items-center gap-1.5 rounded px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50';
  const take = async () => {
    stopPreviewAccess(session.label);
    setFailed(undefined);
    setSharing(false);
    setBusy(true);
    try {
      const signal = session.previewSignal;
      const result = await captureOperateBrowser(session.label, location);
      if (!signal.aborted) setCapture(result);
    } catch { setFailed('captureFailed'); }
    finally { setBusy(false); }
  };
  if (diagnosing) return <OperatePreviewDiagnostics session={session} location={location} close={endDiagnostic} />;
  if (recording === 'active') return <OperatePreviewRecording session={session} location={location} close={endRecording} />;
  if (recording === 'confirm') return <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
    <p className="w-full leading-relaxed text-muted-foreground">{t('implement.operatePanel.recordHint')}</p>
    <button type="button" className="rounded bg-primary px-2 py-1 font-medium text-primary-foreground"
      onClick={() => setRecording('active')}>{t('implement.operatePanel.startRecording')}</button>
    <button type="button" className={tool} onClick={() => endRecording(false)}>{t('common.cancel')}</button>
  </div>;
  return <>
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1 text-xs">
      <button type="button" className={tool}
        disabled={busy} onClick={() => void take()}>
        <Icon name="camera" size={14} />{t('implement.operatePanel.capture')}
      </button>
      {access ? <>
        <span role="status" className="inline-flex items-center gap-1 text-primary">
          <Icon name={access.activity ? 'loader' : 'eye'} size={14} className={access.activity ? 'animate-spin' : ''} />
          {t(access.mode === 'read' ? 'implement.operatePanel.agentReading' : 'implement.operatePanel.agentInteracting')}
        </span>
        <button type="button" className="h-6 rounded bg-primary px-2 font-medium text-primary-foreground"
          onClick={() => stopPreviewAccess(session.label)}>{t('implement.operatePanel.reclaim')}</button>
      </> : task && <button type="button" className={tool} aria-expanded={sharing} disabled={busy}
        onClick={() => { setSharing(!sharing); setFailed(undefined); }}>
        <Icon name="lock" size={14} />{t('implement.operatePanel.sharePreview')}
      </button>}
      {!access && <PanelHeaderIconButton icon="terminal" className="ml-auto size-6 border-transparent bg-transparent"
        disabled={busy} label={t('implement.operatePanel.diagnostic')} onClick={() => {
          setFailed(undefined);
          setSharing(false);
          setDiagnosing(true);
        }} />}
      {!access && <PanelHeaderIconButton icon="circle-dot" className="size-6 border-transparent bg-transparent"
        disabled={busy} label={t('implement.operatePanel.recordPreview')} onClick={() => {
          setFailed(undefined);
          setSharing(false);
          setRecording('confirm');
        }} />}
      {sharing && <div className="w-full space-y-2 px-1 py-1.5">
        <strong className="break-all" dir="ltr">{new URL(location).origin}</strong>
        <p className="leading-relaxed text-muted-foreground">{t('implement.operatePanel.agentConsent')}</p>
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent"
            onClick={() => share('read')}>{t('implement.operatePanel.agentRead')}</button>
          <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent"
            onClick={() => share('interact')}>{t('implement.operatePanel.agentAct')}</button>
          <button type="button" className={tool} onClick={() => setSharing(false)}>{t('common.cancel')}</button>
        </div>
      </div>}
      {failed && <p role="alert" className="w-full text-destructive">{t(`implement.operatePanel.${failed}`)}</p>}
    </div>
    {capture && <CaptureReview task={task} capture={capture} close={() => setCapture(undefined)} />}
  </>;
}
