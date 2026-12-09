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
      aria-labelledby={`${id}-title`}
      className="mx-2 mb-2 max-w-xl space-y-2.5 rounded-lg border border-border bg-card p-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void respond(true);
      }}
    >
      <h3 id={`${id}-title`} className="flex items-center gap-2 text-sm font-medium">
        <Icon name="lock" size={14} className="text-muted-foreground" aria-hidden="true" />
        {title}
      </h3>
      <p className="whitespace-pre-wrap break-words">{request.reason}</p>
      <dl className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t('chatPrivateCall.destination', 'Recipient')}</dt>
        <dd dir="ltr" className="min-w-0 break-all font-mono">{request.destination}</dd>
      </dl>
      <p id={`${id}-privacy`} className="text-xs text-muted-foreground">
        {t('chatPrivateCall.privacy', 'Macro shares your token only with this service.')}
      </p>
      <details className="text-xs">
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
      </details>
      <label className="block text-xs font-medium" htmlFor={`${id}-token`}>{t('chatPrivateCall.token', 'Access token')}</label>
      <PrivateSecretInput ref={input} id={`${id}-token`} aria-describedby={`${id}-privacy`}
        required maxLength={4096} pattern="[!-~]+" disabled={submitted}
        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary/50" />
      {error && <p role="alert" className="text-xs text-destructive">{t('chatPrivateCall.error', 'Could not submit the response. Try again or decline.')}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" disabled={submitted} onClick={() => void respond(false)}>
          {t('chatPrivateCall.decline', 'Decline')}
        </Button>
        <Button type="submit" size="sm" disabled={submitted}>{t('chatPrivateCall.submit', 'Allow access')}</Button>
      </div>
    </form>
  );
}
