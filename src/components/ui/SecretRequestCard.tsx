import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PrivateResultSelection, SecretStoreTarget } from '../../services/ipc/mcp';
import { isSendableSecretValue, secretValuePattern, type SecretField } from '../../services/chatPrivateCall';
import { openExternalUrl } from '../../services/externalUrlOpener';
import { Button } from './Button';
import { Icon } from './Icon';
import { Input } from './Input';
import { PrivateSecretInput } from './PrivateSecretInput';

interface SecretRequestCardBase {
  reason: string;
  /** Who wrote the reason. A workflow gives its step path. Defaults to the assistant. */
  reasonSource?: 'assistant' | 'workflow';
  /** Defaults to a single access token. */
  fields?: SecretField[];
  url?: string;
}

/** One masked value sent as a credential header for one MCP tool call. */
export interface McpCallSecretRequest extends SecretRequestCardBase {
  kind?: 'mcp_call';
  toolName: string;
  destination: string;
  serverId: string;
  /** Header that carries the value; `authorization` means a Bearer token. */
  headerName?: string;
  argumentsText?: string;
  resultSelection?: PrivateResultSelection;
}

/** Values saved in Macro's local vault under references the configuration declares. */
export interface StoreSecretRequest extends SecretRequestCardBase {
  kind: 'store';
  /** One per field, in field order. */
  targets: SecretStoreTarget[];
}

export type SecretRequestCardRequest = McpCallSecretRequest | StoreSecretRequest;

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
  const store = request.kind === 'store' ? request : undefined;
  const mcp = request.kind === 'store' ? undefined : request;
  const fields = request.fields?.length ? request.fields : [TOKEN_FIELD];
  // MCP credentials travel in an HTTP header: a Bearer token is one visible ASCII
  // word, a named header also accepts inner spaces.
  const bearer = mcp?.headerName === undefined || mcp.headerName.toLowerCase() === 'authorization';
  const headerRule = t('secretRequest.valueRuleHeader', 'Use unaccented characters. Spaces are allowed inside the value.');
  const bearerRule = t('secretRequest.valueRuleBearer', 'Use unaccented characters, without spaces.');
  // A saved value is free text, except one Rust says is later sent in an HTTP header.
  const valueRule = (index: number): { pattern: string; title: string } | undefined => {
    const rule = store ? store.targets[index]?.rule : bearer ? 'bearer' : 'header';
    if (rule === 'bearer') return { pattern: secretValuePattern(true), title: bearerRule };
    return rule === 'header' ? { pattern: secretValuePattern(false), title: headerRule } : undefined;
  };
  const targetName = (target: SecretStoreTarget): string => {
    if (target.kind === 'webSearch') {
      return t('secretRequest.targetWebSearch', 'Web search key ({{provider}})', {
        provider: target.provider === 'brave' ? 'Brave' : 'Tavily',
      });
    }
    const server = target.serverName || target.serverId;
    if (target.kind === 'mcpOauthClient') return t('secretRequest.targetOauthClient', 'OAuth client secret of {{server}}', { server });
    return target.header
      ? t('secretRequest.targetHeader', '{{key}} header of {{server}}', { key: target.key, server })
      : t('secretRequest.targetVariable', '{{key}} variable of {{server}}', { key: target.key, server });
  };
  const savedAs = (target: SecretStoreTarget) => t('secretRequest.savedAs', 'Saved as {{name}}', { name: targetName(target) });
  const replacesNote = t('secretRequest.replaces', 'Replaces the saved value');
  const [showDetails, setShowDetails] = useState(false);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState(false);
  const [invalid, setInvalid] = useState(false);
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
      // Rust refuses these too; checking first keeps what the user typed.
      if (!Object.values(values).every(isSendableSecretValue)) {
        setInvalid(true);
        return;
      }
    }
    busy.current = true;
    setError(false);
    setInvalid(false);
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
  const delivery = mcp?.headerName === undefined ? null
    : bearer
      ? t('secretRequest.deliveryBearer', 'Bearer token in the Authorization header')
      : t('secretRequest.deliveryHeader', '{{name}} header', { name: mcp.headerName });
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

  const renderInput = (field: SecretField, index: number) => {
    const rule = valueRule(index);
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
    if (!field.secret) {
      return <Input {...common} autoComplete="off" spellCheck={false} pattern={rule?.pattern} title={rule?.title} />;
    }
    const shown = revealed.has(field.name);
    return (
      <span className="relative block">
        <PrivateSecretInput {...common} revealed={shown} pattern={rule?.pattern} title={rule?.title}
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
        {store ? t('secretRequest.save', 'Save') : t('secretRequest.submit', 'Allow access')}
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
            {mcp && <dd dir="ltr" className="break-all">
              <span className="text-foreground/90">{mcp.toolName}</span> · {mcp.destination}
            </dd>}
            {store && (store.targets.length === 1 ? <>
              <dd dir="ltr" className="break-words text-foreground/90">{savedAs(store.targets[0])}</dd>
              {store.targets[0].replaces && <dd className="break-words text-amber-600 dark:text-amber-400">{replacesNote}</dd>}
            </> : <dd className="break-words text-foreground/90">
              {t('secretRequest.savedInVault', 'Saved in Macro’s local vault')}
            </dd>)}
          </dl>
          {mcp?.resultSelection && <p className="break-words text-muted-foreground">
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
          {mcp && <div>
            <dt className="text-muted-foreground">{t('secretRequest.operation', 'MCP tool')}</dt>
            <dd dir="ltr" className="break-all font-mono">{mcp.serverId} / {mcp.toolName}</dd>
          </div>}
          {store?.targets.map((target, index) => <div key={fields[index]?.name ?? index}>
            <dt className="text-muted-foreground">{fieldLabel(fields[index] ?? TOKEN_FIELD)}</dt>
            <dd dir="ltr" className="break-all font-mono">
              {target.kind === 'mcpEnv' ? `${target.serverId} / ${target.key}`
                : target.kind === 'mcpOauthClient' ? target.serverId : target.provider}
            </dd>
            {target.rule !== 'text' && <dd className="break-words">
              {t('secretRequest.sentInHeader', 'Sent later in an HTTP header')}
            </dd>}
          </div>)}
          {delivery && <div>
            <dt className="text-muted-foreground">{t('secretRequest.delivery', 'Delivery')}</dt>
            <dd dir="ltr" className="break-words">{delivery}</dd>
          </div>}
          {mcp?.argumentsText !== undefined && <div>
            <dt className="text-muted-foreground">{t('secretRequest.arguments', 'Arguments')}</dt>
            <dd><pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all">{mcp.argumentsText}</pre></dd>
          </div>}
          {mcp?.resultSelection && <div>
            <dt className="text-muted-foreground">{t('secretRequest.resultChoices', 'Possible results')}</dt>
            <dd dir="ltr" className="break-words">{mcp.resultSelection.field} · {mcp.resultSelection.choices.join(' / ')}</dd>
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
            <div className="min-w-32 flex-1 basis-32">{renderInput(fields[0], 0)}</div>
            {actions}
          </div>
        </div>
      ) : (
        <div className="mt-2.5 space-y-2">
          {fields.map((field, index) => <div key={field.name} className="space-y-1">
            {renderLabel(field)}
            {renderInput(field, index)}
            {store?.targets[index] && <p className="break-words leading-4 text-muted-foreground">
              {savedAs(store.targets[index])}
              {store.targets[index].replaces && <span className="text-amber-600 dark:text-amber-400"> · {replacesNote}</span>}
            </p>}
          </div>)}
          <div className="flex">{actions}</div>
        </div>
      )}
      <p id={`${id}-privacy`} className="mt-1.5 text-muted-foreground">
        {store
          ? t('secretRequest.privacyStore', 'Macro saves these values in its local vault and never shows them to the assistant.')
          : t('secretRequest.privacy', 'Macro sends these values only to this destination and never shows them to the assistant.')}
      </p>
      {invalid && <p role="alert" className="text-xs text-destructive">
        {t('secretRequest.valueInvalid', 'A value is longer than 4,096 bytes or contains a control character such as a line break.')}
      </p>}
      {error && <p role="alert" className="text-xs text-destructive">{t('secretRequest.error', 'Could not submit the response. Try again or decline.')}</p>}
    </form>
  );
}
