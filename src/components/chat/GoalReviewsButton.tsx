import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listConversationGoalAudits } from '../../services/ipc/conversationGoals';
import { useConversationGoalStore } from '../../stores/useConversationGoalStore';
import type { ConversationGoalAudit } from '../../types/generated/ipc';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';

const DiffMergeView = lazy(() =>
  import('../ui/DiffMergeView').then((module) => ({ default: module.DiffMergeView })),
);

const SETTLED: ReadonlySet<ConversationGoalAudit['status']> = new Set(['applied', 'failed', 'interrupted']);

interface Props { conversationId: string; refreshKey: number }

/** Reviews of every Goal this conversation has had, read from the local database. */
export const GoalReviewsButton: React.FC<Props> = ({ conversationId, refreshKey }) => {
  const { t } = useTranslation();
  const reviewRevision = useConversationGoalStore((state) => state.reviewRevisionByConversationId[conversationId] ?? 0);
  const [reviews, setReviews] = useState<ConversationGoalAudit[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    setReviews([]); setSelectedId(null); setError(null); setIsOpen(false);
  }, [conversationId]);

  useEffect(() => {
    let active = true;
    void listConversationGoalAudits(conversationId).then((items) => {
      if (!active) return;
      setReviews(items.filter((item) => SETTLED.has(item.status)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.auditId.localeCompare(b.auditId)));
      setError(null);
    }).catch((cause) => {
      if (active) { setReviews([]); setError(cause instanceof Error ? cause.message : String(cause)); }
    });
    return () => { active = false; };
  }, [conversationId, refreshKey, retryKey, reviewRevision]);

  if (!reviews.length && !error) return null;
  const selected = reviews.find((review) => review.auditId === selectedId) ?? reviews.at(-1);
  return <>
    <button type="button" className="inline-flex h-8 items-center gap-2 rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent" onClick={() => { setSelectedId(null); setIsOpen(true); }}>
      <Icon name="file-text" size={14} />
      {t('goal.artifacts', 'Goal reviews')} {reviews.length}
    </button>
    {isOpen && <Dialog title={t('goal.artifacts', 'Goal reviews')} onClose={() => setIsOpen(false)} panelClassName="flex h-full w-full max-w-5xl justify-center">
      <div className="flex h-full w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-border bg-card shadow-xl">
        <header className="flex items-center justify-between border-b border-border px-4 py-3 text-sm font-medium">
          <span>{t('goal.artifacts', 'Goal reviews')}</span>
          <button type="button" onClick={() => setIsOpen(false)} aria-label={t('common.close', 'Close')}><Icon name="x" size={16} /></button>
        </header>
        <div className="flex min-h-0 flex-1">
          <nav className="w-52 shrink-0 overflow-y-auto border-r border-border p-2">
            {reviews.map((review) => {
              const outcome = review.verdict?.verdict ?? review.status;
              return <button key={review.auditId} type="button" aria-pressed={review === selected} className="block w-full rounded px-2 py-2 text-left text-xs hover:bg-accent" onClick={() => setSelectedId(review.auditId)}>
                {t('goal.artifactTitle', 'Goal review')} · {t(`goal.artifactStatus.${outcome}`, outcome)}
              </button>;
            })}
          </nav>
          <div className="min-w-0 flex-1">
            {error ? <div className="p-4 text-xs text-destructive"><p role="alert">{error}</p><button type="button" className="mt-2 rounded border border-border px-2 py-1" onClick={() => setRetryKey((value) => value + 1)}>{t('common.retry', 'Retry')}</button></div> : selected && (
              <Suspense fallback={null}>
                <DiffMergeView original="" modified={JSON.stringify(selected, null, 2)} language="javascript" layout="right-only" presentationMode="full" className="h-full w-full border-none" editable={false} />
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </Dialog>}
  </>;
};
