import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { addBrowserDraft, formatBrowserExcerpt, type BrowserExcerpt } from '../../services/operateBrowserShare';

export function BrowserExcerptReview({ task, excerpt, dismiss }: {
  task: string;
  excerpt: BrowserExcerpt;
  dismiss: () => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useState('');
  const [issue, setIssue] = useState('');
  const text = formatBrowserExcerpt(excerpt, t('implement.operatePanel.excerpt'), note);
  return <section className="space-y-2 border-t border-border pt-2 text-xs">
    <strong>{t('implement.operatePanel.review')}</strong>
    <p className="break-all text-muted-foreground" dir="ltr">{excerpt.origin} · &lt;{excerpt.tag}&gt;</p>
    <blockquote dir="auto" className="max-h-32 overflow-auto whitespace-pre-wrap break-words border-l-2 border-primary pl-2">{excerpt.text}</blockquote>
    <textarea className="min-h-14 w-full resize-y rounded-md border border-border bg-background p-2 text-xs"
      aria-label={t('implement.operatePanel.note')} placeholder={t('implement.operatePanel.note')}
      value={note} maxLength={2000} onChange={event => setNote(event.target.value)} />
    {issue && <p role="alert" className="text-destructive">{issue}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button className="rounded-md bg-primary px-2 py-1.5 text-primary-foreground" onClick={() => {
        if (addBrowserDraft(task, text)) dismiss();
        else setIssue(t('implement.operatePanel.draftUnavailable'));
      }}>{t('implement.operatePanel.toDraft')}</button>
      <button className="hover:underline" onClick={() => {
        void navigator.clipboard.writeText(text).then(dismiss, () => setIssue(t('implement.operatePanel.draftUnavailable')));
      }}>{t('implement.operatePanel.copyExcerpt')}</button>
      <button className="text-muted-foreground hover:underline" onClick={dismiss}>{t('common.cancel')}</button>
    </div>
  </section>;
}
