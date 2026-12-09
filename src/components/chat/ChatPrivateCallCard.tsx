import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { replyToChatPrivateCall, type ChatPrivateCallRequest } from '../../services/chatPrivateCall';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { PrivateSecretInput } from '../ui/PrivateSecretInput';

export function ChatPrivateCallCard({ request }: { request: ChatPrivateCallRequest }) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const title = t('chatPrivateCall.title', 'Service access');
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
    <form
      aria-label={title}
      className="mx-2 mb-2 max-w-xl space-y-1.5 rounded-md border border-border bg-card px-2.5 py-2 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        void respond(true);
      }}
    >
      <p className="flex items-start gap-1.5">
        <Icon name="lock" size={13} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 break-words">{request.reason}</span>
      </p>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <dl className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          <dt className="text-muted-foreground">{t('chatPrivateCall.destination', 'Recipient')}</dt>
          <dd dir="ltr" className="min-w-0 break-all font-mono">{request.destination}</dd>
        </dl>
        <details className="min-w-0 max-w-full open:w-full">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            {t('chatPrivateCall.details', 'Request details')}
          </summary>
          <dl className="mt-1.5 space-y-2 rounded-md bg-muted/40 p-2.5">
            <div>
              <dt className="text-muted-foreground">{t('chatPrivateCall.operation', 'MCP tool')}</dt>
              <dd dir="ltr" className="break-all font-mono">{request.serverId} / {request.toolName}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('chatPrivateCall.arguments', 'Arguments')}</dt>
              <dd><pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all">{request.argumentsText}</pre></dd>
            </div>
          </dl>
          <p id={`${id}-privacy`} className="mt-1.5 text-muted-foreground">
            {t('chatPrivateCall.privacy', 'Macro shares your token only with this service.')}
          </p>
        </details>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="sr-only" htmlFor={`${id}-token`}>{t('chatPrivateCall.token', 'Access token')}</label>
        <PrivateSecretInput ref={input} id={`${id}-token`} aria-describedby={`${id}-privacy`}
          required maxLength={4096} pattern="[!-~]+" disabled={submitted}
          placeholder={t('chatPrivateCall.token', 'Access token')}
          className="h-7 min-w-32 flex-1 basis-32 px-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/50" />
        <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1.5">
          <Button type="button" variant="ghost" size="sm" className="min-h-7 px-2 py-0.5 text-xs" disabled={submitted} onClick={() => void respond(false)}>
            {t('chatPrivateCall.decline', 'Decline')}
          </Button>
          <Button type="submit" size="sm" className="min-h-7 px-2 py-0.5 text-xs" disabled={submitted}>
            {t('chatPrivateCall.submit', 'Allow access')}
          </Button>
        </div>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{t('chatPrivateCall.error', 'Could not submit the response. Try again or decline.')}</p>}
    </form>
  );
}
