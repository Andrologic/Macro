import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate } from '../../i18n/format';
import { listMessages } from '../../services/tauriIpc';
import type { Conversation } from '../../types';
import { cn } from '../../utils/cn';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { MarkdownRenderer } from './MarkdownRenderer';

type Transcript = Awaited<ReturnType<typeof listMessages>>;

/** Conversations of the tasks Operate used to run. */
export const getOldOperateConversations = (conversations: Conversation[]): Conversation[] =>
  conversations.filter(conversation => conversation.scope_mode === 'Implement')
    .sort((left, right) => new Date(right.updated_at).getTime() - new Date(left.updated_at).getTime());

/** Read only on purpose: these conversations keep their data but no longer run. */
export default function OldConversationsDialog({ conversations, onClose }: { conversations: Conversation[]; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const old = useMemo(() => getOldOperateConversations(conversations), [conversations]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ id: string; messages: Transcript | null }>();
  const selected = old.find(conversation => conversation.id === selectedId);

  useEffect(() => {
    if (!selectedId) return;
    let current = true;
    void listMessages(selectedId).then(
      messages => { if (current) setLoaded({ id: selectedId, messages }); },
      () => { if (current) setLoaded({ id: selectedId, messages: null }); },
    );
    return () => { current = false; };
  }, [selectedId]);

  const transcript = loaded?.id === selectedId ? loaded : undefined;
  const visible = transcript?.messages?.filter(({ role, content }) => (role === 'user' || role === 'assistant') && content.trim());
  const title = t('chat.oldConversations.title');
  return <Dialog title={title} onClose={onClose} closeOnBackdropClick>
    <section className="flex h-[min(80vh,760px)] w-[min(92vw,768px)] flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-2xl">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        {selected && <PanelHeaderIconButton icon="arrow-left" label={t('implement.operatePanel.back')} onClick={() => setSelectedId(null)} />}
        <h2 className="min-w-0 flex-1 truncate px-1 text-sm font-semibold">{selected?.title ?? title}</h2>
        <PanelHeaderIconButton icon="x" label={t('common.close')} onClick={onClose} />
      </header>
      <div key={selectedId ?? 'list'} className="min-h-0 flex-1 overflow-y-auto">
        {!selected ? <>
          <p className="px-4 pb-1 pt-3 text-xs leading-relaxed text-muted-foreground">{t('chat.oldConversations.description')}</p>
          <ul className="p-2">
            {old.map(conversation => <li key={conversation.id}>
              <button type="button" data-old-conversation={conversation.id} onClick={() => setSelectedId(conversation.id)}
                className="flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary">
                <Icon name="message-circle" size={14} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm">{conversation.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatDate(conversation.updated_at, { dateStyle: 'medium' }, i18n.language)}
                </span>
              </button>
            </li>)}
          </ul>
        </> : !transcript ? <p role="status" className="p-4 text-xs text-muted-foreground">{t('common.loading')}</p>
          : !visible ? <p role="alert" className="p-4 text-xs text-muted-foreground">{t('chat.oldConversations.readFailed')}</p>
            : !visible.length ? <p role="status" className="p-4 text-xs text-muted-foreground">{t('chat.oldConversations.empty')}</p>
              : <ol className="mx-auto max-w-2xl space-y-5 p-5">
                {visible.map(message => <li key={message.id} data-old-message={message.role}
                  className={cn(message.role === 'user' && 'ml-auto w-fit max-w-[85%] rounded-xl bg-muted px-3 py-2')}>
                  <MarkdownRenderer content={message.content} />
                </li>)}
              </ol>}
      </div>
    </section>
  </Dialog>;
}
