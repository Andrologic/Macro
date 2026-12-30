import { useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isSecureProviderEndpoint } from '../../../../services/providerEndpoint';
import { useSpeechToTextStore } from '../../../../stores/useSpeechToTextStore';
import type { SpeechProviderConfig } from '../../../../types';
import { Button } from '../../../ui/Button';
import { ConfirmPromptModal } from '../../../ui/ConfirmPromptModal';
import { DialogContext } from '../../../ui/Dialog';
import { Input } from '../../../ui/Input';
import { Switch } from '../../../ui/Switch';
import { notify } from '../../../ui/toastService';
import { SettingsSectionHeader } from '../../SettingsSectionHeader';

type Props = {
  provider: SpeechProviderConfig | null;
  onClose: () => void;
};

const fieldClass = 'rounded-lg border-border shadow-none';

export function SpeechProviderEditor({ provider, onClose }: Props) {
  const { t } = useTranslation();
  const { createProvider, updateProvider, deleteProvider } = useSpeechToTextStore();
  const [draft, setDraft] = useState({
    name: provider?.name ?? '',
    providerType: provider?.providerType === 'deepgram' ? 'deepgram' as const : 'openai-compatible' as const,
    baseUrl: provider?.baseUrl ?? '',
    model: provider?.model ?? 'whisper-1',
    apiKey: '',
    removeApiKey: false,
    isLocal: provider?.isLocal ?? false,
    isEnabled: provider?.isEnabled ?? true,
  });
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [failure, setFailure] = useState<'url' | { message: string; detail?: string } | null>(null);
  const invalidUrl = failure === 'url';
  const canDelete = provider && provider.id !== 'openai-speech';
  const dialog = useContext(DialogContext);
  useEffect(() => dialog?.registerEscapeHandler(() => {
    if (!busy) onClose();
  }), [busy, dialog, onClose]);

  const save = async () => {
    if (busy) return;
    const { apiKey, removeApiKey, name, model, ...fields } = draft;
    const baseUrl = draft.baseUrl.trim().replace(/\/+$/, '');
    if (!name.trim() || !model.trim() || !baseUrl) {
      setFailure({ message: t('speech.settings.validation', 'Name, address and model are required.') });
      return;
    }
    if (!isSecureProviderEndpoint(baseUrl) || /[?#]/.test(baseUrl)
      || (new URL(baseUrl).protocol === 'http:' && !draft.isLocal)) {
      setFailure('url');
      return;
    }
    setFailure(null);
    setBusy(true);
    try {
      const input = {
        ...fields, name: name.trim(), model: model.trim(), baseUrl,
        ...(removeApiKey ? { apiKey: '' } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      };
      if (provider) await updateProvider(provider.id, input);
      else await createProvider(input);
      notify.success(t('speech.settings.saved', 'Transcription service saved.'));
      onClose();
    } catch (error) {
      setFailure({
        message: t('speech.settings.saveFailed', 'Could not save the service.'),
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!canDelete || busy) return;
    setFailure(null);
    setBusy(true);
    try {
      await deleteProvider(provider.id);
      notify.success(t('speech.settings.deleted', 'Transcription service deleted.'));
      onClose();
    } catch (error) {
      setFailure({
        message: t('speech.settings.deleteFailed', 'Could not delete the service.'),
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  return (
    <>
      <form onSubmit={event => { event.preventDefault(); void save(); }} className="space-y-4 animate-fade-in">
        <SettingsSectionHeader title={provider
          ? t('speech.settings.editProvider', 'Edit service')
          : t('speech.settings.addProvider', 'Add service')}
        />
        <fieldset disabled={busy} className="grid min-w-0 gap-4 text-sm">
          <label className="space-y-1.5">
            <span>{t('common.name', 'Name')}</span>
            <Input required autoFocus className={fieldClass} value={draft.name}
              onChange={event => setDraft({ ...draft, name: event.target.value })} />
          </label>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-4">
            <label className="space-y-1.5">
              <span>{t('speech.settings.protocol', 'Protocol')}</span>
              <select
                className="h-9 w-full rounded-lg border border-border bg-background px-3 text-foreground"
                value={draft.providerType}
                onChange={event => {
                  const providerType = event.target.value === 'deepgram' ? 'deepgram' : 'openai-compatible';
                  const defaults = providerType === 'deepgram'
                    ? { baseUrl: 'https://api.deepgram.com', model: 'nova-3' }
                    : { baseUrl: '', model: 'whisper-1' };
                  setDraft({ ...draft, providerType, ...(!provider && defaults) });
                  setFailure(null);
                }}
              >
                <option value="openai-compatible">{t('providers.types.openaiCompatible', 'OpenAI Compatible')}</option>
                <option value="deepgram">Deepgram</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <span>{t('speech.settings.model', 'Transcription model')}</span>
              <Input required className={fieldClass} value={draft.model}
                onChange={event => setDraft({ ...draft, model: event.target.value })} />
            </label>
          </div>
          <label className="space-y-1.5">
            <span>{t('speech.settings.endpoint', 'Service URL')}</span>
            <Input type="url" required spellCheck={false} className={fieldClass} value={draft.baseUrl}
              placeholder="https://api.example.com/v1" aria-invalid={invalidUrl}
              aria-describedby={invalidUrl ? 'speech-url-error' : undefined}
              onChange={event => {
                setDraft({ ...draft, baseUrl: event.target.value });
                setFailure(null);
              }} />
            {invalidUrl && (
              <span role="alert" id="speech-url-error" className="block text-xs text-destructive">
                {t('speech.settings.invalidUrl', 'Use HTTPS without credentials, parameters or fragments. HTTP requires a local address and keyless access.')}
              </span>
            )}
          </label>
          <div className="space-y-1.5">
            <label htmlFor="speech-key">{t('speech.settings.apiKey', 'API key')}</label>
            <Input id="speech-key" type="password" autoComplete="new-password" className={fieldClass}
              value={draft.apiKey} disabled={draft.removeApiKey}
              placeholder={provider?.hasStoredApiKey && !draft.removeApiKey
                ? t('speech.settings.keepKey', 'Leave blank to keep the saved key') : ''}
              onChange={event => setDraft({ ...draft, apiKey: event.target.value })} />
            {provider?.hasStoredApiKey && (
              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                <input type="checkbox" className="accent-primary" checked={draft.removeApiKey}
                  onChange={event => setDraft({ ...draft, removeApiKey: event.target.checked, apiKey: '' })} />
                {t('speech.settings.removeKey', 'Remove saved API key')}
              </label>
            )}
          </div>
          <div className="settings-group">
            <div className="settings-row min-h-14">
              <label htmlFor="speech-keyless">{t('speech.settings.localProvider', 'Allow access without an API key')}</label>
              <Switch id="speech-keyless" checked={draft.isLocal} className="aria-[checked=false]:bg-foreground/30"
                onCheckedChange={isLocal => {
                  setDraft({ ...draft, isLocal });
                  setFailure(null);
                }} />
            </div>
            <div className="settings-row min-h-14">
              <label htmlFor="speech-enabled">{t('speech.settings.enableService', 'Enable this service for dictation')}</label>
              <Switch id="speech-enabled" checked={draft.isEnabled} className="aria-[checked=false]:bg-foreground/30"
                onCheckedChange={isEnabled => setDraft({ ...draft, isEnabled })} />
            </div>
          </div>
        </fieldset>
        {failure && failure !== 'url' && (
          <div role="alert" className="break-words text-sm text-destructive">
            {failure.message}
            {failure.detail && failure.detail !== failure.message && <p>{failure.detail}</p>}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {canDelete && (
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}
              className="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive">
              {t('common.delete', 'Delete')}
            </Button>
          )}
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onClose}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button type="submit" size="sm" isLoading={busy && !confirmDelete}>
            {t('common.save', 'Save')}
          </Button>
        </div>
      </form>
      <ConfirmPromptModal
        isOpen={confirmDelete}
        title={t('speech.settings.deleteTitle', 'Delete service')}
        description={t('speech.settings.deleteConfirm', 'Delete {{name}} and its locally stored API key?', { name: provider?.name ?? '' })}
        confirmLabel={t('common.delete', 'Delete')}
        cancelLabel={t('common.cancel', 'Cancel')}
        confirmVariant="error"
        isSubmitting={busy}
        onCancel={() => { if (!busy) setConfirmDelete(false); }}
        onConfirm={() => void remove()}
      />
    </>
  );
}
