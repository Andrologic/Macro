import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PrivateResultSelection } from '../../services/ipc/mcp';
import { secretValuePattern, type SecretField } from '../../services/chatPrivateCall';
import { openExternalUrl } from '../../services/externalUrlOpener';
import { Button } from './Button';
import { Icon } from './Icon';
import { Input } from './Input';
import { PrivateSecretInput } from './PrivateSecretInput';

export interface SecretRequestCardRequest {
  toolName: string;
  destination: string;
  serverId: string;
  reason: string;
  /** Who wrote the reason. A workflow gives its step path. Defaults to the assistant. */
  reasonSource?: 'assistant' | 'workflow';
  /** Header that carries the value; `authorization` means a Bearer token. */
  headerName?: string;
  argumentsText?: string;
  resultSelection?: PrivateResultSelection;
  /** Defaults to a single access token. */
  fields?: SecretField[];
  url?: string;
}

const TOKEN_FIELD: SecretField = { name: 'TOKEN', label: '', secret: true };

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Private card for values only the user knows. They go from the inputs to `onReply` only. */
export function SecretRequestCard({ request, onReply }: {
  request: SecretRequestCardRequest;
  onReply(values: Record<string, string> | null): Promise<void>;
}) {
  const { t } = useTranslation();
  const form = useRef<HTMLFormElement>(null);
  const id = useId();
  const title = t('secretRequest.title', 'Private information requested');
  const fields = request.fields?.length ? request.fields : [TOKEN_FIELD];
  // MCP credentials travel in an HTTP header: a Bearer token is one visible ASCII
  // word, a named header also accepts inner spaces.
  const bearer = request.headerName === undefined || request.headerName.toLowerCase() === 'authorization';
  const valuePattern = secretValuePattern(bearer);
  const valueRule = bearer
    ? t('secretRequest.valueRuleBearer', 'Use unaccented characters, without spaces.')
    : t('secretRequest.valueRuleHeader', 'Use unaccented characters. Spaces are allowed inside the value.');
  const [showDetails, setShowDetails] = useState(false);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState(false);
  const busy = useRef(false);
  const respond = async (send: boolean) => {
    if (busy.current) return;
    const inputs = Array.from(form.current?.querySelectorAll<HTMLInputElement>('input[data-secret-field]') ?? []);
    let values: Record<string, string> | null = null;
    if (send) {
      values = {};
      for (const field of fields) {
        const value = inputs.find(input => input.dataset.secretField === field.name)?.value;
        if (!value) return;
        values[field.name] = value;
      }
    }
    busy.current = true;
    setError(false);
    for (const input of inputs) input.value = '';
    setRevealed(new Set());
    setSubmitted(true);
    try {
      await onReply(values);
    } catch {
      busy.current = false;
      setSubmitted(false);
      setError(true);
    }
  };
  const delivery = request.headerName === undefined ? null
    : bearer
      ? t('secretRequest.deliveryBearer', 'Bearer token in the Authorization header')
      : t('secretRequest.deliveryHeader', '{{name}} header', { name: request.headerName });
  const reasonLabel = request.reasonSource === 'workflow'
    ? t('secretRequest.reasonFromWorkflow', 'Step:')
    : t('secretRequest.reasonFromAssistant', 'Reason given by the assistant:');
  const single = fields.length === 1;
  const fieldLabel = (field: SecretField) => field.label || t('secretRequest.token', 'Access token');
  const toggleReveal = (name: string) => setRevealed(current => {
    const next = new Set(current);
    if (!next.delete(name)) next.add(name);
    return next;
  });

  const renderInput = (field: SecretField) => {
    const inputId = `${id}-${field.name}`;
    const common = {
      'data-secret-field': field.name,
      id: inputId,
      'aria-describedby': `${id}-privacy`,
      required: true,
      maxLength: 4096,
      disabled: submitted,
      placeholder: field.placeholder,
      className: 'h-8 w-full px-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/70',
    };
    if (!field.secret) return <Input {...common} autoComplete="off" spellCheck={false} />;
    const shown = revealed.has(field.name);
    return (
      <span className="relative block">
        <PrivateSecretInput {...common} revealed={shown} pattern={valuePattern} title={valueRule}
          className={`${common.className} pr-8`} />
        <Button type="button" variant="ghost" size="sm" disabled={submitted}
          className="absolute inset-y-0 right-0 h-8 min-h-0 rounded-md px-2 text-muted-foreground"
          aria-controls={inputId} aria-pressed={shown}
          aria-label={shown ? t('secretRequest.hideValue', 'Hide value') : t('secretRequest.showValue', 'Show value')}
          onClick={() => toggleReveal(field.name)}>
          <Icon name={shown ? 'eye-off' : 'eye'} size={13} aria-hidden="true" />
        </Button>
      </span>
    );
  };
  const renderLabel = (field: SecretField) => (
    <label className="block text-muted-foreground" htmlFor={`${id}-${field.name}`}>{fieldLabel(field)}</label>
  );

  const actions = (
    <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1">
      <Button type="button" variant="ghost" size="sm" className="min-h-8 rounded-md px-2.5 py-1 text-xs" disabled={submitted} onClick={() => void respond(false)}>
        {t('secretRequest.decline', 'Decline')}
      </Button>
      <Button type="submit" size="sm" className="min-h-8 rounded-md px-2.5 py-1 text-xs" disabled={submitted}>
        {t('secretRequest.submit', 'Allow access')}
      </Button>
    </div>
  );

  return (
    <form
      ref={form}
      aria-labelledby={`${id}-title`}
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
          <h3 id={`${id}-title`} className="text-[13px] font-medium leading-5 text-foreground">{title}</h3>
          <dl className="leading-5 text-muted-foreground">
            <dt className="sr-only">{t('secretRequest.destination', 'Recipient')}</dt>
            <dd dir="ltr" className="break-all">
              <span className="text-foreground/90">{request.toolName}</span> · {request.destination}
            </dd>
          </dl>
          {request.resultSelection && <p className="break-words text-muted-foreground">
            {t('secretRequest.resultShared', 'Shares one of the listed results with the assistant.')}
          </p>}
        </div>
        <Button type="button" variant="ghost" size="sm"
          className="-mr-1 min-h-7 shrink-0 gap-1 rounded-md px-1.5 py-0 text-xs"
          aria-expanded={showDetails} aria-controls={`${id}-details`}
          onClick={() => setShowDetails(value => !value)}>
          {t('secretRequest.details', 'Details')}
          <Icon name="chevron-down" size={12} className={showDetails ? 'rotate-180' : undefined} aria-hidden="true" />
        </Button>
      </div>
      <p className="mt-2 break-words border-l-2 border-border pl-2 leading-5 text-foreground/85">
        <span className="text-muted-foreground">{reasonLabel} </span>{request.reason}
      </p>
      <div className="mt-2 border-t border-border/60 pt-2" hidden={!showDetails} id={`${id}-details`}>
        <dl className="space-y-2">
          <div>
            <dt className="text-muted-foreground">{t('secretRequest.operation', 'MCP tool')}</dt>
            <dd dir="ltr" className="break-all font-mono">{request.serverId} / {request.toolName}</dd>
          </div>
          {delivery && <div>
            <dt className="text-muted-foreground">{t('secretRequest.delivery', 'Delivery')}</dt>
            <dd dir="ltr" className="break-words">{delivery}</dd>
          </div>}
          {request.argumentsText !== undefined && <div>
            <dt className="text-muted-foreground">{t('secretRequest.arguments', 'Arguments')}</dt>
            <dd><pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all">{request.argumentsText}</pre></dd>
          </div>}
          {request.resultSelection && <div>
            <dt className="text-muted-foreground">{t('secretRequest.resultChoices', 'Possible results')}</dt>
            <dd dir="ltr" className="break-words">{request.resultSelection.field} · {request.resultSelection.choices.join(' / ')}</dd>
          </div>}
        </dl>
      </div>
      {request.url && <div className="mt-2 flex min-w-0 items-start gap-1.5">
        <Icon name="external-link" size={12} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0">
          <button type="button" className="text-left text-foreground underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
            aria-describedby={`${id}-host`}
            onClick={() => void openExternalUrl(request.url!).catch(() => undefined)}>
            {t('secretRequest.openSetup', 'Open the sign-in page suggested by the assistant')}
          </button>
          <p id={`${id}-host`} dir="ltr" className="break-all text-muted-foreground">{hostOf(request.url)}</p>
        </div>
      </div>}
      {single ? (
        <div className="mt-2.5 space-y-1">
          {renderLabel(fields[0])}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <div className="min-w-32 flex-1 basis-32">{renderInput(fields[0])}</div>
            {actions}
          </div>
        </div>
      ) : (
        <div className="mt-2.5 space-y-2">
          {fields.map(field => <div key={field.name} className="space-y-1">
            {renderLabel(field)}
            {renderInput(field)}
          </div>)}
          <div className="flex">{actions}</div>
        </div>
      )}
      <p id={`${id}-privacy`} className="mt-1.5 text-muted-foreground">
        {t('secretRequest.privacy', 'Macro sends these values only to this destination and never shows them to the assistant.')}
      </p>
      {error && <p role="alert" className="text-xs text-destructive">{t('secretRequest.error', 'Could not submit the response. Try again or decline.')}</p>}
    </form>
  );
}
