import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Cpu, Folder, Monitor, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ConsumerReader, ReaderPanel } from '../../services/macroPilot/consumerReader';
import { NewRemoteChat, type ChatOptions } from '../../services/macroPilot/newRemoteChat';
import { remoteMessageLimit } from '../../services/macroPilot/remoteChat';
import { ChatConversationPanel, ChatFooter, ChatSurface, ChatTranscript, ChatTranscriptContent, chatTranscriptPaddingClass, chatComposerWidthClass } from '../chat/ChatLayout';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import { ChatComposerNotice, ChatComposerNoticeStack } from '../chat/ChatComposerNotices';
import { ScrollSeparator } from '../chat/ScrollSeparator';
import { SidebarMenu, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { Button } from '../ui/Button';
import { OutgoingMessage, RemoteChatHeader, SendingFooter } from './RemoteChatComposer';

function Choice({ icon: Icon, label, value, items, disabled, onChange }: {
  icon: LucideIcon; label: string; value: string; disabled: boolean;
  items: { id: string; label: string }[]; onChange(value: string): void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<SidebarMenuPosition>();
  const current = items.find(item => item.id === value);
  return <>
    <button type="button" ref={button} disabled={disabled || items.length < 2 && !!current}
      className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground enabled:hover:bg-accent enabled:hover:text-foreground"
      aria-label={label} aria-haspopup="menu" aria-expanded={!!menu} onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu(menu ? undefined : { left: rect.left, top: rect.bottom + 4, alignBottom: true });
      }}>
      <Icon size={14} className="shrink-0" />
      <span className="truncate">{current?.label ?? label}</span>
      {(items.length > 1 || !current) && <ChevronDown size={12} className="shrink-0" />}
    </button>
    {menu && !disabled && <SidebarMenu position={menu} onClose={() => setMenu(undefined)} triggerRef={button}
      className="w-64 max-h-64" aria-label={label}>
      {items.map(item => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === value}
        className="flex w-full items-center justify-between gap-2 rounded px-2 py-2 text-left hover:bg-accent"
        onClick={() => { setMenu(undefined); onChange(item.id); }}>
        <span className="truncate">{item.label}</span>{item.id === value && <Check size={14} className="shrink-0 text-primary" />}
      </button>)}
    </SidebarMenu>}
  </>;
}

const modelKey = (model: ChatOptions['models'][number]) => JSON.stringify([model.provider_id, model.model_id]);

export function NewRemoteConversation({ reader, panelKey, destinations, choose, close }: {
  reader: ConsumerReader; panelKey: string; destinations: ReaderPanel[]; choose(key: string): void; close(): void;
}) {
  const { t } = useTranslation();
  const panel = destinations.find(p => p.key === panelKey);
  const available = !!panel && !panel.archived;
  const [draft, setDraft] = useState(() => reader.outbox?.newDrafts.get(panelKey) ?? { text: '', project: '', model: '', intent: undefined });
  const [options, setOptions] = useState<ChatOptions>();
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [status, setStatus] = useState<'pending' | 'invalid' | 'failed'>();
  const attempt = useRef<AbortController | null>(null);
  const pending = status === 'pending';
  const update = (patch: Partial<typeof draft>) => {
    const next = { ...draft, ...patch };
    reader.outbox?.newDrafts.set(panelKey, next);
    setDraft(next);
    setStatus(undefined);
  };
  useLayoutEffect(() => () => attempt.current?.abort(), []);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    void reader.newChatOptions(panelKey, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setOptions(result);
      const first = result.models[0];
      if (first) setDraft(current => current.model ? current : { ...current, model: modelKey(first) });
      setLoadError(false);
      timer = setTimeout(() => setReload(value => value + 1), Math.max(1000, result.expires - Date.now()));
    }).catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [reader, panelKey, available, reload]);

  const models = options?.models ?? [];
  const model = draft.model ? models.find(m => modelKey(m) === draft.model) : models[0];
  const tooLong = Array.from(draft.text).length > remoteMessageLimit;
  const disabled = pending || !available || !model || loadError || !draft.text.trim() || tooLong ||
    Boolean(draft.project && !options?.projects.some(p => p.project_id === draft.project));
  const send = async () => {
    if (disabled || !panel || !model || attempt.current) return;
    if (!reader.outbox?.validFirstMessage(panel.instanceId, draft.text)) { setStatus('invalid'); return; }
    const controller = new AbortController();
    attempt.current = controller;
    const intent = draft.intent ?? new NewRemoteChat(panel.instanceId, t('chat.newConversation'), draft.project,
      { provider_id: model.provider_id, model_id: model.model_id, reasoning_effort: null });
    update({ intent, model: modelKey(model) });
    setStatus('pending');
    try { await reader.createChat(panelKey, intent, draft.text, controller.signal); }
    catch { if (!controller.signal.aborted) setStatus('failed'); }
    finally { attempt.current = null; }
  };
  const notice = !available ? t('settings.connectReader.phase.error')
    : loadError ? t('settings.connectReader.loadFailed')
    : !options ? t('common.loading')
    : !models.length ? t('chat.transfer.errors.noModels')
    : !model ? t('chat.transfer.errors.modelChanged')
    : tooLong ? t('settings.connectReader.limitMessage', { count: remoteMessageLimit })
    : status === 'invalid' ? t('settings.connectReader.sendState.invalid')
    : draft.intent ? t('settings.connectReader.createFailed') : null;

  const sending = pending && !!panel;
  return <ChatSurface>
    <ChatConversationPanel>
      <RemoteChatHeader title={t('chat.newConversation')} computer={sending ? panel.label : ''} close={close} />
      <ChatTranscript className={`flex-1 ${chatTranscriptPaddingClass}`}>
        {sending && <ChatTranscriptContent><OutgoingMessage text={draft.text} /></ChatTranscriptContent>}
      </ChatTranscript>
      {!sending && notice && <ChatComposerNoticeStack>
        <ChatComposerNotice tone="neutral" icon="alert-circle">
          {notice}
          {draft.intent && !pending && <Button variant="ghost" size="sm" onClick={() => update({ model: '', project: '', intent: undefined })}>{t('common.reset')}</Button>}
          {loadError && available && <Button variant="ghost" size="sm" onClick={() => setReload(value => value + 1)}>{t('common.retry')}</Button>}
        </ChatComposerNotice>
      </ChatComposerNoticeStack>}
      <ScrollSeparator state="idle" />
      {sending ? <SendingFooter /> : <ChatFooter className="shrink-0 px-3">
        <div className={chatComposerWidthClass}>
          <div className="mb-2 flex flex-wrap items-center gap-1">
            <Choice icon={Monitor} label={t('chat.transfer.computer')} value={panelKey} disabled={pending}
              items={destinations.map(p => ({ id: p.key, label: p.label }))} onChange={choose} />
            {available && !!options?.projects.length && <Choice icon={Folder} label={t('settings.connectReader.project')}
              value={draft.project} disabled={pending || !!draft.intent} onChange={project => update({ project })}
              items={[{ id: '', label: t('settings.connectReader.noProject') }, ...options.projects.map(p => ({ id: p.project_id, label: p.name }))]} />}
            {available && !!models.length && <Choice icon={Cpu} label={t('chat.transfer.model')} disabled={pending || !!draft.intent}
              value={model ? modelKey(model) : ''} onChange={value => update({ model: value })}
              items={models.map(m => ({ id: modelKey(m), label: m.provider_name + ' · ' + m.model_name }))} />}
          </div>
          <ChatTextComposer autoFocus value={draft.text} readOnly={pending} sendDisabled={disabled}
            placeholder={t('settings.connectReader.write')} onChange={text => update({ text })} onSend={() => void send()}
            submitOnEnter={!draft.intent} submitLabel={draft.intent ? t('common.retry') : undefined} />
        </div>
      </ChatFooter>}
    </ChatConversationPanel>
  </ChatSurface>;
}
