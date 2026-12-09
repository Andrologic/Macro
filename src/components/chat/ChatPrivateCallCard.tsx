import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { chatPrivateCallCard, replyToChatPrivateCall } from '../../services/chatPrivateCall';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';

function PrivateCallCard({ request }: { request: NonNullable<ReturnType<typeof chatPrivateCallCard.getState>> }) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const title = t('chatPrivateCall.title', 'Private token request');
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState(false);
  const busy = useRef(false);
  const respond = async (send: boolean) => {
    if (busy.current) return;
    const value = send ? input.current?.value : null;
    if (send && !value) return;
    busy.current = true;
    setError(false);
    if (input.current) input.current.value = '';
    setSubmitted(true);
    try {
      await replyToChatPrivateCall(request.id, value ?? null);
    } catch {
      busy.current = false;
      setSubmitted(false);
      setError(true);
    }
  };

  return (
    <Dialog
      title={title}
      onClose={() => void respond(false)}
      closeOnEscape={!submitted}
      initialFocusRef={input}
      panelClassName="max-h-full w-full max-w-md overflow-y-auto rounded-lg border border-border bg-popover shadow-lg"
    >
      <form className="space-y-3 p-4 text-sm" onSubmit={(event) => {
        event.preventDefault();
        void respond(true);
      }}>
        <p className="font-semibold" aria-hidden="true">{title}</p>
        <p className="whitespace-pre-wrap break-words">{request.reason}</p>
        <dl className="space-y-2 rounded-md border border-border p-3 text-xs">
          <div>
            <dt className="text-muted-foreground">{t('chatPrivateCall.destination', 'Destination')}</dt>
            <dd dir="ltr" className="break-all font-mono">{request.destination}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('chatPrivateCall.operation', 'MCP tool')}</dt>
            <dd dir="ltr" className="break-all font-mono">{request.serverId} / {request.toolName}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('chatPrivateCall.arguments', 'Arguments')}</dt>
            <dd><pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all">{request.argumentsText}</pre></dd>
          </div>
        </dl>
        <p className="text-xs text-muted-foreground">
          {t('chatPrivateCall.privacy', 'Macro sends this token only to the destination above for this operation. The model receives the call status.')}
        </p>
        <label className="block" htmlFor={inputId}>{t('chatPrivateCall.token', 'Access token')}</label>
        <input ref={input} id={inputId} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
          required maxLength={4096} pattern="[!-~]+" disabled={submitted}
          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary/50" />
        {error && <p role="alert" className="text-xs text-destructive">{t('chatPrivateCall.error', 'Could not submit the response. Try again or decline.')}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" disabled={submitted} onClick={() => void respond(false)}>
            {t('chatPrivateCall.decline', 'Decline')}
          </Button>
          <Button type="submit" size="sm" disabled={submitted}>{t('chatPrivateCall.submit', 'Use token')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function ChatPrivateCallCard() {
  const request = useStore(chatPrivateCallCard);
  return request ? <PrivateCallCard key={request.id} request={request} /> : null;
}
