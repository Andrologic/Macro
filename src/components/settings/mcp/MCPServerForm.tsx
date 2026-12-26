import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MCPServer } from '../../../types';
import { Button } from '../../ui/Button';
import { ConfirmPromptModal } from '../../ui/ConfirmPromptModal';
import { DialogContext } from '../../ui/Dialog';
import { Input } from '../../ui/Input';
import { Switch } from '../../ui/Switch';
import { SettingsSectionHeader } from '../SettingsSectionHeader';

export interface MCPServerDraft {
  name: string;
  transportType: 'stdio' | 'streamable_http';
  command: string;
  args: string;
  env: string;
  url: string;
  headers: string;
  protocolMode: 'auto' | 'legacy' | 'modern';
  oauth: boolean;
  scopes: string;
  oauthClientId: string;
  oauthClientMetadataUrl: string;
  oauthClientSecret: string;
  oauthClientSecretConfigured: boolean;
  enabled: boolean;
}

export const emptyDraft = (): MCPServerDraft => ({
  name: '',
  transportType: 'stdio',
  command: '',
  args: '',
  env: '',
  url: '',
  headers: '',
  protocolMode: 'auto',
  oauth: false,
  scopes: '',
  oauthClientId: '',
  oauthClientMetadataUrl: '',
  oauthClientSecret: '',
  oauthClientSecretConfigured: false,
  enabled: true,
});

export type MCPFormErrors = Partial<Record<'name' | 'endpoint' | 'form', string>>;

interface Props {
  draft: MCPServerDraft;
  server?: MCPServer;
  onCancel: () => void;
  onChange: (draft: MCPServerDraft) => void;
  onSave: () => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onLogout: (id: string) => Promise<void>;
  errors: MCPFormErrors;
}

const pair = 'grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,11.5rem),1fr))] gap-3';
const field = 'rounded-lg border-border shadow-none';
const select = 'block h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground';
const multiline = 'block w-full min-h-16 rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm text-foreground placeholder:text-muted-foreground';
const switchClass = 'ml-auto aria-[checked=false]:bg-foreground/30';

export function MCPServerForm({ draft, server, onCancel, onChange, onSave, onDelete, onLogout, errors }: Props) {
  const { t } = useTranslation();
  const dialog = useContext(DialogContext);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const endpointInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const local = draft.transportType === 'stdio';

  useEffect(() => dialog?.registerEscapeHandler(() => {
    if (!busy) onCancel();
  }), [busy, dialog, onCancel]);

  useEffect(() => {
    if (errors.name) nameInputRef.current?.focus();
    else if (errors.endpoint) endpointInputRef.current?.focus();
  }, [errors]);

  const submit = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  return (
    <>
      <form className="space-y-4 animate-fade-in" onSubmit={event => {
        event.preventDefault();
        void submit(onSave);
      }}>
        <SettingsSectionHeader title={server
          ? t('tools.mcp.editServer', 'Edit MCP server')
          : t('tools.mcp.addServer', 'Add MCP server')}
        />
        {(server?.lastError || server?.lastErrorCode) && (
          <div className="space-y-1 break-words text-xs text-muted-foreground">
            {server.lastError && <p>{server.lastError}</p>}
            {server.lastErrorCode && <code>{server.lastErrorCode}</code>}
          </div>
        )}
        <fieldset disabled={busy} className="grid min-w-0 gap-3 text-sm">
          <div className={pair}>
            <label className="min-w-0 space-y-1.5">
              <span>{t('tools.mcp.namePlaceholder', 'Server name')}</span>
              <Input ref={nameInputRef} autoFocus id="mcp-name" className={field}
                value={draft.name} aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? 'mcp-name-error' : undefined}
                onChange={event => onChange({ ...draft, name: event.target.value })} />
              {errors.name && <span id="mcp-name-error" className="block text-xs text-destructive">{errors.name}</span>}
            </label>
            <label className="min-w-0 space-y-1.5">
              <span>{t('tools.mcp.connection', 'Connection type')}</span>
              <select value={draft.transportType} className={select} id="mcp-transport"
                onChange={event => onChange({ ...draft, transportType: event.target.value === 'stdio' ? 'stdio' : 'streamable_http' })}>
                <option value="stdio">{t('tools.mcp.transport.stdio', 'Local (stdio)')}</option>
                <option value="streamable_http">{t('tools.mcp.transport.streamableHttp', 'Streamable HTTP')}</option>
              </select>
            </label>
          </div>
          <div className={local ? 'flex min-w-0 flex-wrap gap-3' : pair}>
            <label className="min-w-0 flex-1 basis-32 space-y-1.5">
              <span>{local ? t('tools.mcp.command', 'Command') : t('tools.mcp.address', 'Server URL')}</span>
              <Input ref={endpointInputRef} id="mcp-endpoint" type={local ? 'text' : 'url'}
                placeholder={local ? 'npx' : t('tools.mcp.urlPlaceholder', 'https://example.com/mcp')}
                className={field} spellCheck={false} value={local ? draft.command : draft.url}
                aria-invalid={Boolean(errors.endpoint)}
                aria-describedby={errors.endpoint ? 'mcp-endpoint-error' : undefined}
                onChange={event => onChange({ ...draft, [local ? 'command' : 'url']: event.target.value })} />
              {errors.endpoint && <span id="mcp-endpoint-error" className="block text-xs text-destructive">{errors.endpoint}</span>}
            </label>
            {local ? (
              <label className="min-w-0 flex-[2_1_16rem] space-y-1.5">
                <span>{t('tools.mcp.args', 'Command arguments')}</span>
                <textarea className="block min-h-9 w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm [field-sizing:content]"
                  rows={1} id="mcp-args" spellCheck={false} value={draft.args}
                  onChange={event => onChange({ ...draft, args: event.target.value })} />
              </label>
            ) : (
              <label className="min-w-0 space-y-1.5">
                <span>{t('tools.mcp.protocolLabel', 'MCP protocol')}</span>
                <select className={select} value={draft.protocolMode} id="mcp-protocol"
                  onChange={event => onChange({ ...draft, protocolMode: event.target.value as MCPServerDraft['protocolMode'] })}>
                  <option value="auto">{t('tools.mcp.protocol.auto', 'Automatic detection')}</option>
                  <option value="legacy">{t('tools.mcp.protocol.legacy', 'Legacy session')}</option>
                  <option value="modern">{t('tools.mcp.protocol.modern', 'Modern stateless')}</option>
                </select>
              </label>
            )}
          </div>
          <label className="min-w-0 space-y-1.5">
            <span>{local ? t('tools.mcp.environment', 'Environment variables') : t('tools.mcp.headers', 'HTTP headers')}</span>
            <textarea className={multiline} rows={2} spellCheck={false} id={local ? 'mcp-env' : 'mcp-headers'}
              placeholder={local ? t('tools.mcp.envPlaceholder', 'ENV_NAME=value')
                : t('tools.mcp.headersPlaceholder', 'Authorization=Bearer token\nX-API-Key=value')}
              value={local ? draft.env : draft.headers}
              onChange={event => onChange({ ...draft, [local ? 'env' : 'headers']: event.target.value })} />
          </label>
          {!local && (
            <div className="settings-group">
              <label className="settings-row min-h-12">
                {t('tools.mcp.oauth.enable', 'Use OAuth')}
                <Switch className={switchClass} aria-label={t('tools.mcp.oauth.enable', 'Use OAuth')}
                  checked={draft.oauth} onCheckedChange={oauth => onChange({ ...draft, oauth })} />
              </label>
              {draft.oauth && (
                <div className="grid min-w-0 gap-3 py-3">
                  <label className="space-y-1.5">
                    <span>{t('tools.mcp.oauth.permissions', 'Requested permissions')}</span>
                    <Input className={field} id="mcp-scopes" spellCheck={false} placeholder="tools.read tools.call"
                      value={draft.scopes} onChange={event => onChange({ ...draft, scopes: event.target.value })} />
                  </label>
                  <div className={pair}>
                    <label className="min-w-0 space-y-1.5">
                      <span>{t('tools.mcp.oauth.idLabel', 'Client ID')}</span>
                      <Input className={field} id="mcp-client-id" value={draft.oauthClientId} spellCheck={false}
                        onChange={event => onChange({
                          ...draft,
                          oauthClientId: event.target.value,
                          oauthClientSecret: '',
                          oauthClientSecretConfigured: server?.authorization?.type === 'oauth'
                            && Boolean(server.authorization.clientSecretRef)
                            && event.target.value.trim() === server.authorization.clientId,
                        })} />
                    </label>
                    <label className="min-w-0 space-y-1.5">
                      <span>{t('tools.mcp.oauth.secretLabel', 'Client secret')}</span>
                      <Input className={field} id="mcp-client-secret" type="password" autoComplete="new-password"
                        placeholder={draft.oauthClientSecretConfigured ? t('tools.mcp.oauth.clientSecretStored', 'Leave blank to keep it') : ''}
                        value={draft.oauthClientSecret} disabled={!draft.oauthClientId.trim()}
                        onChange={event => onChange({ ...draft, oauthClientSecret: event.target.value })} />
                    </label>
                  </div>
                  <label className="space-y-1.5">
                    <span>{t('tools.mcp.oauth.metadataLabel', 'Client metadata URL')}</span>
                    <Input className={field} id="mcp-client-metadata" type="url" spellCheck={false}
                      value={draft.oauthClientMetadataUrl}
                      onChange={event => onChange({ ...draft, oauthClientMetadataUrl: event.target.value })} />
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {t('tools.mcp.oauth.registrationHint', 'Enter a client ID or a metadata URL. Leave both blank for dynamic registration.')}
                  </p>
                </div>
              )}
            </div>
          )}
          <div className="settings-group">
            <label className="settings-row min-h-12">
              {t('tools.mcp.enableServer', 'Enable server')}
              <Switch checked={draft.enabled} className={switchClass} aria-label={t('tools.mcp.enableServer', 'Enable server')}
                onCheckedChange={enabled => onChange({ ...draft, enabled })} />
            </label>
          </div>
        </fieldset>
        {errors.form && <p role="alert" className="text-sm text-destructive">{errors.form}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {server && (
            <div className="mr-auto flex flex-wrap gap-1">
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive">
                {t('common.delete', 'Delete')}
              </Button>
              {server.authorization?.type === 'oauth' && (
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void submit(() => onLogout(server.id))}>
                  {t('tools.mcp.oauth.logout', 'Remove OAuth authorization')}
                </Button>
              )}
            </div>
          )}
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onCancel}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button type="submit" size="sm" disabled={busy}>
            {server ? t('common.save', 'Save') : t('common.add', 'Add')}
          </Button>
        </div>
      </form>
      {server && <ConfirmPromptModal
        isOpen={confirmDelete}
        title={t('tools.mcp.deleteTitle', 'Remove MCP server')}
        description={t('tools.mcp.deleteConfirm', 'Remove {{name}} and its settings from Macro?', { name: server.name })}
        confirmLabel={t('common.delete', 'Delete')}
        cancelLabel={t('common.cancel', 'Cancel')}
        confirmVariant="error"
        isSubmitting={busy}
        onCancel={() => { if (!busy) setConfirmDelete(false); }}
        onConfirm={() => void submit(() => onDelete(server.id))}
      />}
    </>
  );
}
