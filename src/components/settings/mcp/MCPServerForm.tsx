import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe, Terminal } from 'lucide-react';
import type { MCPEntry } from '../../../services/mcp';
import type { MCPServer } from '../../../types';
import { Button } from '../../ui/Button';
import { ConfirmPromptModal } from '../../ui/ConfirmPromptModal';
import { DialogContext } from '../../ui/Dialog';
import { Input } from '../../ui/Input';
import { Switch } from '../../ui/Switch';
import { SettingsSectionHeader } from '../SettingsSectionHeader';
import { MCPEntries } from './MCPEntries';

export interface MCPServerDraft {
  name: string;
  transportType: 'stdio' | 'streamable_http';
  command: string;
  args: string;
  env: MCPEntry[];
  url: string;
  headers: MCPEntry[];
  protocolMode: 'auto' | 'legacy' | 'modern';
  oauth: boolean;
  registration: 'auto' | 'client' | 'metadata';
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
  env: [],
  url: '',
  headers: [],
  protocolMode: 'auto',
  oauth: false,
  registration: 'auto',
  scopes: '',
  oauthClientId: '',
  oauthClientMetadataUrl: '',
  oauthClientSecret: '',
  oauthClientSecretConfigured: false,
  enabled: true,
});

export interface MCPFormErrors {
  name?: string;
  endpoint?: string;
  entry?: { index: number; message: string };
  registration?: string;
}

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
const switchClass = 'ml-auto aria-[checked=false]:bg-foreground/30';

export function MCPServerForm({ draft, server, onCancel, onChange, onSave, onDelete, onLogout, errors }: Props) {
  const { t } = useTranslation();
  const dialog = useContext(DialogContext);
  const formRef = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const local = draft.transportType === 'stdio';

  useEffect(() => dialog?.registerEscapeHandler(() => {
    if (!busy) onCancel();
  }), [busy, dialog, onCancel]);

  useEffect(() => {
    if (!busy) formRef.current?.querySelector<HTMLInputElement>('[aria-invalid=true]')?.focus();
  }, [busy, errors]);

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
      <form ref={formRef} className="space-y-4 animate-fade-in" onSubmit={event => {
        event.preventDefault();
        void submit(onSave);
      }}>
        <SettingsSectionHeader title={server
          ? t('tools.mcp.editServer', 'Edit MCP server')
          : t('tools.mcp.addServer', 'Add MCP server')}
        />
        {(server?.lastError || server?.lastErrorCode) && (
          <p className="break-words text-xs text-muted-foreground" title={server.lastErrorCode ?? undefined}>
            {server.lastError || server.lastErrorCode}
          </p>
        )}
        <fieldset disabled={busy} className="grid min-w-0 gap-3 text-sm">
          <div className={pair}>
            <label className="min-w-0 space-y-1.5">
              <span>{t('tools.mcp.namePlaceholder', 'Server name')}</span>
              <Input autoFocus id="mcp-name" className={field}
                value={draft.name} aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? 'mcp-name-error' : undefined}
                onChange={event => onChange({ ...draft, name: event.target.value })} />
              {errors.name && <span id="mcp-name-error" className="block text-xs text-destructive">{errors.name}</span>}
            </label>
            <div className="min-w-0 space-y-1.5">
              <span id="mcp-connection">{t('tools.mcp.connection', 'Connection type')}</span>
              <div id="mcp-transport" role="group" aria-labelledby="mcp-connection" className="settings-segments min-h-9 [&_svg]:shrink-0">
                <button type="button" className="flex-1 !px-1" title={t('tools.mcp.transport.stdio', 'Local (stdio)')}
                  aria-pressed={local} onClick={() => onChange({ ...draft, transportType: 'stdio' })}>
                  <Terminal size={14} aria-hidden="true" />{t('tools.mcp.command', 'Command')}
                </button>
                <button type="button" className="flex-1 !px-1" title={t('tools.mcp.transport.streamableHttp', 'Streamable HTTP')}
                  aria-pressed={!local} onClick={() => onChange({ ...draft, transportType: 'streamable_http' })}>
                  <Globe size={14} aria-hidden="true" />HTTP
                </button>
              </div>
            </div>
          </div>
          <div className={local ? 'flex min-w-0 flex-wrap gap-3' : pair}>
            <label className="min-w-0 flex-1 basis-32 space-y-1.5">
              <span>{local ? t('tools.mcp.command', 'Command') : t('tools.mcp.address', 'Server URL')}</span>
              <Input id="mcp-endpoint" type={local ? 'text' : 'url'}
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
          <MCPEntries headers={!local} entries={local ? draft.env : draft.headers} error={errors.entry}
            onChange={entries => onChange({ ...draft, [local ? 'env' : 'headers']: entries })} />
          {!local && (
            <div className="settings-group">
              <label className="settings-row min-h-12">
                {t('tools.mcp.oauth.enable', 'Use OAuth')}
                <Switch className={switchClass} aria-label={t('tools.mcp.oauth.enable', 'Use OAuth')}
                  checked={draft.oauth} onCheckedChange={oauth => onChange({ ...draft, oauth })} />
              </label>
              {draft.oauth && (
                <div className="grid min-w-0 gap-3 py-3">
                  <div className={pair}>
                    <label className="min-w-0 space-y-1.5">
                      <span>{t('tools.mcp.oauth.registration', 'Client registration')}</span>
                      <select id="mcp-registration" className={select} value={draft.registration}
                        onChange={event => onChange({ ...draft, registration: event.target.value as MCPServerDraft['registration'] })}>
                        <option value="auto">{t('tools.mcp.oauth.automatic', 'Automatic')}</option>
                        <option value="client">{t('tools.mcp.oauth.idLabel', 'Client ID')}</option>
                        <option value="metadata">{t('tools.mcp.oauth.metadataLabel', 'Client metadata URL')}</option>
                      </select>
                    </label>
                    <label className="min-w-0 space-y-1.5">
                      <span>{t('tools.mcp.oauth.permissions', 'Requested permissions')}</span>
                      <Input className={field} id="mcp-scopes" spellCheck={false} placeholder="tools.read tools.call"
                        value={draft.scopes} onChange={event => onChange({ ...draft, scopes: event.target.value })} />
                    </label>
                  </div>
                  {draft.registration === 'client' && <div className={pair}>
                    <label className="min-w-0 space-y-1.5">
                      <span>{t('tools.mcp.oauth.idLabel', 'Client ID')}</span>
                      <Input className={field} id="mcp-client-id" value={draft.oauthClientId} spellCheck={false}
                        aria-invalid={Boolean(errors.registration)} aria-describedby={errors.registration ? 'mcp-registration-error' : undefined}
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
                        placeholder={draft.oauthClientSecretConfigured ? t('tools.mcp.stored', 'Saved ••••') : ''}
                        value={draft.oauthClientSecret} disabled={!draft.oauthClientId.trim()}
                        onChange={event => onChange({ ...draft, oauthClientSecret: event.target.value })} />
                    </label>
                  </div>}
                  {draft.registration === 'metadata' && <label className="space-y-1.5">
                    <span>{t('tools.mcp.oauth.metadataLabel', 'Client metadata URL')}</span>
                    <Input className={field} id="mcp-client-metadata" type="url" spellCheck={false}
                      aria-invalid={Boolean(errors.registration)} aria-describedby={errors.registration ? 'mcp-registration-error' : undefined}
                      value={draft.oauthClientMetadataUrl}
                      onChange={event => onChange({ ...draft, oauthClientMetadataUrl: event.target.value })} />
                  </label>}
                  {errors.registration && <p id="mcp-registration-error" className="text-xs text-destructive">{errors.registration}</p>}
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
