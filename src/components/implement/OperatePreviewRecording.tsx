import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OperateBrowserSession } from '../../services/operateBrowserSession';
import { startPreviewRecording, type RecordingState } from '../../services/operatePreviewRecording';
import { savePreviewRecording } from '../../services/tauriIpc';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';

export default function OperatePreviewRecording({ session, location, close }: {
  session: OperateBrowserSession;
  location: string;
  close: (failed: boolean) => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<RecordingState>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const recorder = useRef<ReturnType<typeof startPreviewRecording> | null>(null);
  useEffect(() => {
    const current = startPreviewRecording(session, location, setState, close);
    recorder.current = current;
    return current.dispose;
  }, [session, location, close]);

  if (state?.phase !== 'review') {
    return <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-2 py-1 text-xs">
      {state?.phase === 'encoding'
        ? <span role="status" className="flex h-6 items-center gap-1"><Icon name="loader" size={14} className="animate-spin" />{t('implement.operatePanel.encoding')}</span>
        : <>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Icon name="circle-dot" size={14} className="text-destructive" />
            {t('implement.operatePanel.recording')} {Math.floor((state?.elapsedMs ?? 0) / 1000)} / 30 s
          </span>
          <button type="button" className="ml-auto inline-flex h-6 items-center gap-1 rounded bg-primary px-2 text-primary-foreground disabled:opacity-50"
            disabled={!state} onClick={() => void recorder.current?.finish()}>
            <Icon name="square" size={12} />{t('implement.operatePanel.stopTool')}
          </button>
        </>}
      <PanelHeaderIconButton icon="x" className="size-6" label={t('common.discard')} onClick={() => close(false)} />
    </div>;
  }

  const dismiss = () => { if (!saving) close(false); };
  const save = async () => {
    setSaving(true);
    setError(false);
    try {
      if (await savePreviewRecording(state.id)) close(false);
    } catch { setError(true); }
    finally { setSaving(false); }
  };
  const title = t('implement.operatePanel.recordingReview');
  return <Dialog title={title} onClose={dismiss}
    panelClassName="flex max-h-[92vh] w-full max-w-4xl flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-card p-4 shadow-2xl">
    <strong className="text-sm">{title}</strong>
    <div className="flex shrink-0 justify-center overflow-hidden rounded-lg border border-border bg-muted/40">
      <img src={state.src} alt={title} draggable={false} className="max-h-[64vh] max-w-full object-contain" />
    </div>
    <p className="text-xs leading-relaxed text-muted-foreground">{t('implement.operatePanel.reviewHint')}</p>
    {error && <p role="alert" className="text-xs text-destructive">{t('implement.operatePanel.saveRecordingFailed')}</p>}
    <div className="flex flex-wrap justify-end gap-2 text-xs">
      <button type="button" className="rounded border border-border px-3 py-1.5 hover:bg-accent" disabled={saving}
        onClick={dismiss}>{t('common.discard')}</button>
      <button type="button" className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
        disabled={saving} onClick={() => void save()}>{t('implement.operatePanel.saveRecording')}</button>
    </div>
  </Dialog>;
}
