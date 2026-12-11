import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PrivateResultSelection } from '../../services/ipc/mcp';
import { Button } from './Button';
import { Icon } from './Icon';
import { PrivateSecretInput } from './PrivateSecretInput';

export function PrivateAccessCard({ request, onReply, simulation = false }: {
  request: { toolName: string; destination: string; serverId: string; reason: string; argumentsText?: string; resultSelection?: PrivateResultSelection };
  onReply(value: string | null): Promise<void>;
  simulation?: boolean;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const title = t('chatPrivateCall.title', 'Service access');
  const [showDetails, setShowDetails] = useState(false);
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
      await onReply(value ?? null);
    } catch {
      busy.current = false;
      setSubmitted(false);
      setError(true);
    }
  };

  return (
    <form
      aria-label={title}
      className="mx-2 mb-2 max-w-xl rounded-lg border border-border/70 bg-muted/25 p-3 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        void respond(true);
      }}
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-background/80 text-muted-foreground">
          <Icon name="lock" size={14} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p dir="ltr" className="break-all text-[13px] font-medium leading-5 text-foreground">{request.toolName}</p>
          <dl className="leading-5 text-muted-foreground">
            <dt className="sr-only">{t('chatPrivateCall.destination', 'Recipient')}</dt>
            <dd dir="ltr" className="break-all">{request.destination}</dd>
          </dl>
          {simulation && <p id={`${id}-privacy`} className="text-muted-foreground">
            {t('chatPrivateCall.simulation', 'Demo. Use a sample token. Nothing is sent to the service.')}
          </p>}
          {request.resultSelection && <p className="break-words text-muted-foreground">
            {t('chatPrivateCall.resultShared', 'Shares one of the listed results with the assistant.')}
          </p>}
        </div>
        <Button type="button" variant="ghost" size="sm"
          className="-mr-1 min-h-7 shrink-0 gap-1 rounded-md px-1.5 py-0 text-xs"
          aria-expanded={showDetails} aria-controls={`${id}-details`}
          onClick={() => setShowDetails(value => !value)}>
          {t('chatPrivateCall.details', 'Details')}
          <Icon name="chevron-down" size={12} className={showDetails ? 'rotate-180' : undefined} aria-hidden="true" />
        </Button>
      </div>
      <div className="mt-2 border-t border-border/60 pt-2" hidden={!showDetails} id={`${id}-details`}>
        <p className="mb-2 break-words">{request.reason}</p>
        <dl className="space-y-2">
          <div>
            <dt className="text-muted-foreground">{t('chatPrivateCall.operation', 'MCP tool')}</dt>
            <dd dir="ltr" className="break-all font-mono">{request.serverId} / {request.toolName}</dd>
          </div>
          {request.argumentsText !== undefined && <div>
            <dt className="text-muted-foreground">{t('chatPrivateCall.arguments', 'Arguments')}</dt>
            <dd><pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all">{request.argumentsText}</pre></dd>
          </div>}
          {request.resultSelection && <div>
            <dt className="text-muted-foreground">{t('chatPrivateCall.resultChoices', 'Possible results')}</dt>
            <dd dir="ltr" className="break-words">{request.resultSelection.field} · {request.resultSelection.choices.join(' / ')}</dd>
          </div>}
        </dl>
        {!simulation && <p id={`${id}-privacy`} className="mt-1.5 text-muted-foreground">
          {t('chatPrivateCall.privacy', 'Macro shares your token only with this service.')}
        </p>}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <label className="sr-only" htmlFor={`${id}-token`}>{t('chatPrivateCall.token', 'Access token')}</label>
        <PrivateSecretInput ref={input} id={`${id}-token`} aria-describedby={`${id}-privacy`}
          required maxLength={4096} pattern="[!-~]+" disabled={submitted}
          placeholder={t('chatPrivateCall.token', 'Access token')}
          className="h-8 min-w-32 flex-1 basis-32 px-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/70" />
        <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1">
          <Button type="button" variant="ghost" size="sm" className="min-h-8 rounded-md px-2.5 py-1 text-xs" disabled={submitted} onClick={() => void respond(false)}>
            {t('chatPrivateCall.decline', 'Decline')}
          </Button>
          <Button type="submit" size="sm" className="min-h-8 rounded-md px-2.5 py-1 text-xs" disabled={submitted}>
            {t('chatPrivateCall.submit', 'Allow access')}
          </Button>
        </div>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{t('chatPrivateCall.error', 'Could not submit the response. Try again or decline.')}</p>}
    </form>
  );
}
