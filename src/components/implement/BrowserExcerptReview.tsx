import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { addBrowserDraft, formatBrowserExcerpt, type BrowserExcerpt } from '../../services/operateBrowserShare';
import { imageDataUrlByteLength, MAX_CONVERSATION_ATTACHMENT_FILE_BYTES } from '../../services/conversationFileAttachments';

export function BrowserExcerptReview({ task, excerpt, dismiss, png }: {
  task?: string;
  excerpt: BrowserExcerpt;
  dismiss: () => void;
  png?: string;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useState('');
  const [issue, setIssue] = useState('');
  const [includeImage, setIncludeImage] = useState(false);
  const [busy, setBusy] = useState(false);
  const imageBytes = png ? imageDataUrlByteLength(png) : 0;
  const oversized = imageBytes > MAX_CONVERSATION_ATTACHMENT_FILE_BYTES;
  const text = formatBrowserExcerpt(excerpt, t('implement.operatePanel.excerpt'), note);
  return <section className="space-y-2 border-t border-border pt-2 text-xs">
    <strong>{t('implement.operatePanel.review')}</strong>
    <p className="break-all text-muted-foreground" dir="ltr">{excerpt.origin} · &lt;{excerpt.tag}&gt;</p>
    {excerpt.area && <p className="font-mono text-muted-foreground">
      ({excerpt.area.x}, {excerpt.area.y}) · {excerpt.area.w} × {excerpt.area.h} / {excerpt.viewport}
    </p>}
    <blockquote dir="auto" className="max-h-32 overflow-auto whitespace-pre-wrap break-words border-l-2 border-primary pl-2">{excerpt.text}</blockquote>
    <textarea className="min-h-14 w-full resize-y rounded-md border border-border bg-background p-2 text-xs"
      aria-label={t('implement.operatePanel.note')} placeholder={t('implement.operatePanel.note')}
      value={note} maxLength={2000} onChange={event => setNote(event.target.value)} />
    {task && png && <label className="flex items-start gap-2">
      <input type="checkbox" className="mt-0.5" disabled={oversized} checked={includeImage}
        onChange={event => setIncludeImage(event.target.checked)} />
      {t(oversized ? 'implement.operatePanel.tooLarge' : 'implement.operatePanel.includeImage')}
    </label>}
    {issue && <p role="alert" className="text-destructive">{issue}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {task && <button disabled={busy} className="rounded-md bg-primary px-2 py-1.5 text-primary-foreground" onClick={async () => {
        setBusy(true);
        const added = await addBrowserDraft(task, text, includeImage ? png : undefined).catch(() => false);
        setBusy(false);
        if (added) dismiss();
        else setIssue(t('implement.operatePanel.draftUnavailable'));
      }}>{t('implement.operatePanel.toDraft')}</button>}
      <button className="hover:underline" onClick={() => {
        void navigator.clipboard.writeText(text).then(dismiss, () => setIssue(t('implement.operatePanel.draftUnavailable')));
      }}>{t('implement.operatePanel.copyExcerpt')}</button>
      <button className="text-muted-foreground hover:underline" onClick={dismiss}>{t('common.cancel')}</button>
    </div>
  </section>;
}
