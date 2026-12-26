import { MessageSquare, Workflow } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  INTERNAL_AGENT_PROFILE_PROMPT_KEYS,
  MODE_PROMPT_KEYS_BY_MODE,
  PROMPT_PREFERENCE_KEYS,
  getDefaultPromptForPreferenceKey,
  type PromptPreferenceKey,
} from '../../../services/preferences';
import { Button } from '../../ui/Button';
import { Tabs, TabsContent } from '../../ui/Tabs';
import { Textarea } from '../../ui/Textarea';
import { notify } from '../../ui/toastService';
import { SettingsNotice, noticeActionClass } from '../SettingsNotice';
import { SettingsSectionHeader } from '../SettingsSectionHeader';
import { SettingsTabsList } from '../SettingsTabsList';
import { usePromptDraft } from './promptDraft';

const { Architect, Chat } = MODE_PROMPT_KEYS_BY_MODE;
const planning = INTERNAL_AGENT_PROFILE_PROMPT_KEYS.plan_explorer;

export function PromptsView() {
  const { t } = useTranslation();
  const {
    mode, setMode, prompts, dirtyKeys, changePrompt, restoreAll, discardChanges,
    loadState, retryLoad, save, isSaving, saveSuccess,
  } = usePromptDraft();
  const isDirty = dirtyKeys.length > 0;
  const customized = PROMPT_PREFERENCE_KEYS.filter(key => prompts[key] !== getDefaultPromptForPreferenceKey(key));
  const unsaved = t('prompts.unsaved', 'Unsaved changes');
  const canReset = loadState === 'ready' && !isSaving;

  const handleSave = async () => {
    try {
      await save();
    } catch (error) {
      notify.error(t('prompts.saveFailed', 'Unable to save system prompts.'), {
        description: error instanceof Error ? error.message : undefined,
      });
    }
  };

  const editor = (key: PromptPreferenceKey, label: string, help?: string) => (
    <section className="space-y-2">
      <SettingsSectionHeader
        title={<label id={`${key}-label`} htmlFor={key}>{label}</label>}
        description={help && <span id={`${key}-help`}>{help}</span>}
        action={customized.includes(key) && (
          <Button type="button" size="sm" variant="ghost" className="block h-5 px-2 py-0 text-xs"
            aria-labelledby={`${key}-restore ${key}-label`} id={`${key}-restore`}
            disabled={!canReset} onClick={() => changePrompt(key, getDefaultPromptForPreferenceKey(key))}>
            {t('common.restore', 'Restore')}
          </Button>
        )}
      />
      <Textarea
        id={key}
        aria-describedby={help ? `${key}-help` : undefined}
        value={prompts[key]}
        placeholder={t('prompts.empty', 'No instructions')}
        onChange={event => changePrompt(key, event.target.value)}
        rows={key === Chat ? 9 : 5}
        className="block min-h-28 resize-y border-border bg-card/50 p-3 leading-relaxed"
        spellCheck={false}
      />
    </section>
  );

  return (
    <Tabs defaultValue="Architect" value={mode} onValueChange={setMode} className="space-y-4">
      <SettingsTabsList label={t('prompts.title', 'System Prompts')} tabs={[
        { value: 'Architect', label: t('header.architect', 'Architect'), icon: Workflow,
          indicator: dirtyKeys.includes(Architect) || dirtyKeys.includes(planning) ? unsaved : undefined },
        { value: 'Chat', label: t('header.chat', 'Chat'), icon: MessageSquare,
          indicator: dirtyKeys.includes(Chat) ? unsaved : undefined },
      ]} />
      {loadState === 'loading' && (
        <p role="status" className="text-sm text-muted-foreground">{t('common.loading', 'Loading...')}</p>
      )}
      {loadState === 'error' && (
        <SettingsNotice inline role="alert">
          <span>{t('prompts.loadFailed', 'Unable to load system prompts. Retry before saving.')}</span>
          <Button size="sm" variant="secondary" className={noticeActionClass} onClick={retryLoad}>
            {t('common.retry', 'Retry')}
          </Button>
        </SettingsNotice>
      )}
      <TabsContent value="Architect" className="space-y-5">
        {editor(Architect, t('prompts.editors.promptArchitect.label', 'Main instructions'))}
        {editor(planning, t('prompts.editors.promptPlanExplorer.label', 'Planning'),
          t('prompts.editors.promptPlanExplorer.description', 'These instructions supplement the main Architect instructions.'))}
      </TabsContent>
      <TabsContent value="Chat">
        {editor(Chat, t('prompts.editors.promptChat.label', 'Chat instructions'))}
      </TabsContent>
      <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 bg-background">
        {!isDirty && customized.length > 1 && (
          <Button type="button" size="sm" variant="ghost" disabled={!canReset} onClick={restoreAll}>
            {t('prompts.restoreAll', 'Restore all prompts')}
          </Button>
        )}
        {isDirty && (
          <Button type="button" size="sm" variant="ghost" disabled={!canReset} onClick={discardChanges}>
            {t('common.cancel', 'Cancel')}
          </Button>
        )}
        <Button type="button" size="sm" onClick={handleSave} isLoading={isSaving}
          disabled={loadState !== 'ready' || !isDirty}
          variant={isDirty ? 'primary' : 'ghost'}
          className={!isDirty && !isSaving && !saveSuccess ? 'hidden' : undefined}>
          {saveSuccess && !isDirty ? t('common.saved', 'Saved') : t('common.saveChanges', 'Save Changes')}
        </Button>
      </div>
    </Tabs>
  );
}
