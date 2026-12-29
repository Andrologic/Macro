import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isMacroAiSpeechProvider, MACRO_AI_PROVIDER_ICON_PATH } from '../../../../config/macroAi';
import { providerLogo } from '../../../../config/providerLogos';
import { isLoopbackProviderUrl } from '../../../../services/providerEndpoint';
import { prepareAudioForSpeechProvider } from '../../../../services/speech/andrologicAudio';
import { classifyMicrophoneError } from '../../../../services/speech/microphoneError';
import { MicrophoneRecorder } from '../../../../services/speech/microphoneRecorder';
import { maxSpeechDuration, speechProviderNeedsKey } from '../../../../services/speech/providerSelection';
import { SpeechSettingsTestSession } from '../../../../services/speech/speechSettingsTest';
import { useSpeechToTextStore } from '../../../../stores/useSpeechToTextStore';
import type { SpeechProviderConfig } from '../../../../types';
import { SettingsEmptyState } from '../../../shared/SettingsEmptyState';
import { Button } from '../../../ui/Button';
import { DialogContext } from '../../../ui/Dialog';
import { Icon } from '../../../ui/Icon';
import { Switch } from '../../../ui/Switch';
import { notify } from '../../../ui/toastService';
import { SettingsSectionHeader } from '../../SettingsSectionHeader';
import { ConnectionIdentity } from './ConnectionRow';
import { SpeechProviderEditor } from './SpeechProviderEditor';

const TEST_SECONDS = 15;
const selectClass = 'ml-auto h-9 w-48 max-w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground';

function RecordingTime() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = performance.now();
    const timer = window.setInterval(() => {
      setSeconds(Math.min(TEST_SECONDS, Math.floor((performance.now() - started) / 1000)));
    }, 250);
    return () => window.clearInterval(timer);
  }, []);
  return <span role="timer" className="text-sm font-medium tabular-nums">0:{String(seconds).padStart(2, '0')} / 0:{TEST_SECONDS}</span>;
}

export function SpeechSettings() {
  const { t } = useTranslation();
  const {
    providers, selectedProviderId, language, maxDurationSeconds, enhancementEnabled,
    isLoading, error, initialize, selectProvider, setLanguage, setMaxDurationSeconds,
    setEnhancementEnabled, transcribe, catalogRefreshError, refreshAfterCreate,
  } = useSpeechToTextStore();
  const [refreshing, setRefreshing] = useState(false);
  const [editing, setEditing] = useState<SpeechProviderConfig | 'new' | null>(null);
  const [durationDraft, setDurationDraft] = useState<string | null>(null);
  const [testPhase, setTestPhase] = useState<'idle' | 'requesting' | 'recording' | 'transcribing'>('idle');
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const testSessionRef = useRef<SpeechSettingsTestSession | null>(null);
  const testing = testPhase !== 'idle';
  const enabled = providers.filter(provider => provider.isEnabled);
  const selectedProvider = enabled.find(provider => provider.id === selectedProviderId);
  const needsKey = selectedProvider && speechProviderNeedsKey(selectedProvider);
  const dialog = useContext(DialogContext);

  useEffect(() => {
    if (durationDraft === null) return;
    return dialog?.registerEscapeHandler(() => setDurationDraft(null));
  }, [dialog, durationDraft]);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  useEffect(() => {
    setTestResult(null);
    setTestError(null);
    setTestPhase('idle');
    return () => {
      testSessionRef.current?.cancel();
      testSessionRef.current = null;
    };
  }, [selectedProvider?.id, selectedProvider?.baseUrl, selectedProvider?.model, language, editing]);

  const savePreference = (save: Promise<void>) => {
    void save.catch(() => notify.error(t('settings.configuration.saveFailed', 'Could not save configuration')));
  };

  const privacyText = (provider: SpeechProviderConfig) => {
    if (isMacroAiSpeechProvider(provider.id)) {
      return t('speech.settings.andrologicPrivacy', 'Andrologic processes audio without saving it. Transcripts are logged.');
    }
    // A keyless service can still be hosted on a remote server.
    let url: URL;
    try {
      url = new URL(provider.baseUrl);
    } catch {
      return t('speech.settings.invalidUrl', 'Check the service URL.');
    }
    return isLoopbackProviderUrl(url)
      ? t('speech.settings.localPrivacy', 'Audio goes to {{host}} on this computer.', { host: url.host })
      : t('speech.settings.remotePrivacy', 'Audio is sent to the remote server {{host}}.', { host: url.host });
  };

  const finishMicrophoneTest = async (session: SpeechSettingsTestSession) => {
    if (testSessionRef.current !== session) return;
    setTestPhase('transcribing');
    try {
      const result = await session.finish();
      if (testSessionRef.current !== session) return;
      setTestResult(result.text);
      setTestError(null);
    } catch (error) {
      if (testSessionRef.current !== session) return;
      if (!(error instanceof Error && error.name === 'AbortError')) {
        setTestError(error instanceof Error ? error.message : t(
          'speech.settings.testFailed',
          'The microphone test failed.',
        ));
      }
    } finally {
      if (testSessionRef.current === session) {
        testSessionRef.current = null;
        setTestPhase('idle');
      }
    }
  };

  const startMicrophoneTest = async () => {
    if (!selectedProvider || needsKey || testSessionRef.current) return;
    const recorder = new MicrophoneRecorder();
    const session = new SpeechSettingsTestSession({
      recorder,
      prepareAudio: (recorded, signal) => {
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        return prepareAudioForSpeechProvider(recorded, selectedProvider.id);
      },
      transcribe: async (recorded, signal) => {
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        const audio = new Uint8Array(await recorded.blob.arrayBuffer());
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        return transcribe({
          providerId: selectedProvider.id,
          audio,
          mimeType: recorded.mimeType,
          fileName: recorded.fileName,
        });
      },
    });
    testSessionRef.current = session;
    setTestPhase('requesting');
    setTestResult(null);
    setTestError(null);
    const reportMicrophoneError = (error: unknown) => {
      if (testSessionRef.current !== session) return;
      testSessionRef.current = null;
      session.cancel();
      setTestPhase('idle');
      setTestError(t(
        `speech.errors.${classifyMicrophoneError(error).code}`,
        t('speech.settings.testFailed', 'The microphone test failed.'),
      ));
    };
    let autoStopped = false;
    try {
      await session.start(TEST_SECONDS, () => {
        autoStopped = true;
        void finishMicrophoneTest(session);
      }, reportMicrophoneError);
      if (testSessionRef.current === session && !autoStopped) setTestPhase('recording');
    } catch (error) {
      reportMicrophoneError(error);
    }
  };

  const cancelMicrophoneTest = () => {
    const session = testSessionRef.current;
    testSessionRef.current = null;
    session?.cancel();
    setTestPhase('idle');
    setTestError(null);
    setTestResult(t('speech.settings.testCancelled', 'Microphone test cancelled.'));
  };

  if (editing) {
    return (
      <SpeechProviderEditor
        provider={editing === 'new' ? null : editing}
        onClose={() => setEditing(null)}
      />
    );
  }

  if (isLoading) {
    return <p role="status" className="py-8 text-center text-sm text-muted-foreground">{t('common.loading', 'Loading...')}</p>;
  }
  if (error) {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
        <span className="min-w-0 break-words">{error}</span>
        <Button size="sm" variant="secondary" onClick={() => void initialize()}>{t('common.retry', 'Retry')}</Button>
      </div>
    );
  }

  const addButton = (
    <Button size="sm" disabled={testing} onClick={() => setEditing('new')}>
      <Icon name="plus" size={14} />
      {t('speech.settings.addProvider', 'Add service')}
    </Button>
  );

  if (providers.length === 0) {
    return (
      <SettingsEmptyState
        icon="mic"
        title={t('speech.settings.providers', 'Transcription services')}
        description={t('speech.settings.compatibility', 'Add Deepgram or an OpenAI-compatible service.')}
        action={addButton}
      />
    );
  }

  return (
    <div className="space-y-5 animate-fade-in">
      {catalogRefreshError != null && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <span className="min-w-0 break-words">
            {t('models.catalogRefreshError', 'Latest catalog refresh failed: {{error}}', { error: catalogRefreshError })}
          </span>
          <Button size="sm" variant="secondary" disabled={refreshing || testing} onClick={() => {
            setRefreshing(true);
            void refreshAfterCreate().finally(() => setRefreshing(false));
          }}>
            {t('settings.configuration.reload', 'Reload')}
          </Button>
        </div>
      )}
      {enabled.length > 0 && (
        <section className="settings-group">
          <div className="settings-row min-h-14">
            <div className="min-w-0 flex-1 basis-40">
              <label className="text-sm font-medium" htmlFor="speech-service">
                {t('speech.settings.activeProvider', 'Transcribe with')}
              </label>
              {selectedProvider && (
                <p id="speech-destination" className="mt-0.5 break-words text-xs text-muted-foreground">
                  {privacyText(selectedProvider)}
                </p>
              )}
            </div>
            <select
              id="speech-service"
              aria-describedby={selectedProvider ? 'speech-destination' : undefined}
              value={selectedProvider?.id ?? ''}
              disabled={testing}
              onChange={(event) => savePreference(selectProvider(event.target.value || null))}
              className={selectClass}
            >
              <option value="">{t('speech.settings.noProvider', 'Dictation off')}</option>
              {enabled.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
            </select>
          </div>
          {selectedProvider && (
            <>
              <label className="settings-row min-h-14 text-sm">
                <span className="font-medium">{t('speech.settings.language', 'Spoken language')}</span>
                <select
                  value={language}
                  disabled={testing}
                  onChange={(event) => savePreference(setLanguage(event.target.value))}
                  className={selectClass}
                >
                  <option value="auto">{t('speech.settings.autoLanguage', 'Automatic')}</option>
                  <option value="fr">Français</option>
                  <option value="en">English</option>
                  <option value="de">Deutsch</option>
                  <option value="es">Español</option>
                  <option value="ja">日本語</option>
                  <option value="ko">한국어</option>
                </select>
              </label>
              <label className="settings-row min-h-14 text-sm">
                <span className="font-medium">{t('speech.settings.maxDuration', 'Maximum duration')}</span>
                <span className="ml-auto flex h-9 w-48 max-w-full items-center rounded-lg border border-border bg-background focus-within:ring-2 focus-within:ring-ring">
                  <input
                    type="number"
                    min={10}
                    max={maxSpeechDuration(selectedProvider.id)}
                    value={durationDraft ?? maxDurationSeconds}
                    onChange={(event) => setDurationDraft(event.target.value)}
                    onBlur={(event) => {
                      const seconds = event.currentTarget.valueAsNumber;
                      if (durationDraft !== null && Number.isFinite(seconds)) savePreference(setMaxDurationSeconds(seconds));
                      setDurationDraft(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                    className="min-w-0 flex-1 border-0 bg-transparent pl-3 pr-1 tabular-nums outline-none focus-visible:[box-shadow:none]"
                  />
                  <span className="pr-3 text-xs text-muted-foreground">{t('speech.settings.durationUnit', 'seconds')}</span>
                </span>
              </label>
              <div className="settings-row min-h-14">
                <div className="min-w-0 flex-1 basis-52">
                  <label htmlFor="speech-cleanup" className="text-sm font-medium">
                    {t('speech.settings.enhancementTitle', 'Automatic correction')}
                  </label>
                  <p id="speech-cleanup-detail" className="mt-0.5 text-xs text-muted-foreground">
                    {t('speech.settings.enhancementDescription', 'The chat model corrects and rephrases the transcript using conversation context.')}
                  </p>
                </div>
                <Switch
                  id="speech-cleanup"
                  className="aria-[checked=false]:bg-foreground/30"
                  checked={enhancementEnabled}
                  onCheckedChange={(checked) => savePreference(setEnhancementEnabled(checked))}
                  aria-describedby="speech-cleanup-detail"
                />
              </div>

              <div className="py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1 basis-44">
                    <h4 className="text-sm font-medium">{t('speech.settings.testTitle', 'Dictation test')}</h4>
                    {testPhase === 'recording' ? (
                      <RecordingTime />
                    ) : (
                      <p id="speech-test-info" className="mt-0.5 break-words text-xs text-muted-foreground">
                        {needsKey
                          ? t('speech.errors.api-key-missing', 'Add an API key to use this service.')
                          : t('speech.settings.testDescription', '{{provider}} transcribes up to 15 seconds of audio.', { provider: selectedProvider.name })}
                      </p>
                    )}
                  </div>
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                    {testPhase === 'recording' ? (
                      <Button size="sm" onClick={() => {
                        const session = testSessionRef.current;
                        if (session) void finishMicrophoneTest(session);
                      }}>
                        <Icon name="square" size={13} />
                        {t('speech.settings.testStop', 'Stop and transcribe')}
                      </Button>
                    ) : testPhase === 'idle' ? (
                      <Button size="sm" variant="secondary" disabled={needsKey} aria-describedby="speech-test-info" onClick={() => void startMicrophoneTest()}>
                        <Icon name="mic" size={15} />
                        {t('speech.settings.testStart', 'Test microphone')}
                      </Button>
                    ) : (
                      <span role="status" className="text-sm text-muted-foreground">
                        {testPhase === 'requesting'
                          ? t('speech.settings.testRequesting', 'Requesting microphone access…')
                          : t('speech.settings.testTranscribing', 'Transcribing…')}
                      </span>
                    )}
                    {testing && (
                      <Button variant="ghost" size="sm" onClick={cancelMicrophoneTest}>
                        {t('common.cancel', 'Cancel')}
                      </Button>
                    )}
                  </div>
                </div>
                {testResult && <p role="status" className="mt-2 break-words rounded-lg bg-muted/50 px-3 py-2 text-sm">{testResult}</p>}
                {testError && <p role="alert" className="mt-2 break-words text-sm text-destructive">{testError}</p>}
              </div>
            </>
          )}
        </section>
      )}

      <section className="space-y-2">
        <SettingsSectionHeader
          title={t('speech.settings.providers', 'Transcription services')}
          action={addButton}
          className="flex-wrap items-center gap-2"
        />
        <div className="settings-group">
          {providers.map((provider) => {
            const managed = isMacroAiSpeechProvider(provider.id);
            const missingKey = speechProviderNeedsKey(provider);
            const logo = managed ? MACRO_AI_PROVIDER_ICON_PATH : provider.id === 'openai-speech' ? providerLogo('openai') : undefined;
            return (
              <div key={provider.id} role="group" aria-label={provider.name} className="settings-row min-h-14">
                <ConnectionIdentity name={provider.name} logo={logo}>
                  <p className="truncate text-xs text-muted-foreground" title={provider.baseUrl}>
                    {provider.model}
                    {!managed && !logo && <span> · {provider.baseUrl}</span>}
                  </p>
                </ConnectionIdentity>
                <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                  <span className="text-xs text-muted-foreground">
                    {managed ? t('speech.settings.managedAuth', 'Managed by Macro')
                      : !provider.isEnabled ? t('common.disabled', 'Disabled')
                      : missingKey ? t('speech.settings.keyMissing', 'API key required')
                      : provider.hasStoredApiKey ? t('speech.settings.keyStored', 'API key saved')
                      : t('speech.settings.noKeyRequired', 'No API key required')}
                  </span>
                  {!managed && (
                    <Button
                      variant={missingKey ? 'secondary' : 'ghost'}
                      size="sm"
                      className="min-w-24"
                      disabled={testing}
                      onClick={() => setEditing(provider)}
                    >
                      {missingKey ? t('speech.settings.configure', 'Configure') : t('common.edit', 'Edit')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
