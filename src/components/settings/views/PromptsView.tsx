import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  PROMPT_PREFERENCE_DEFINITIONS,
  PROMPT_PREFERENCE_KEYS,
  getDefaultPromptForPreferenceKey,
  type PromptPreferenceDefinition,
} from '../../../services/preferences';
import { usePromptDraft } from './promptDraft';
import { Icon } from '../../ui/Icon';
import { cn } from '../../../utils/cn';
import { notify } from '../../ui/toastService';

export const PromptsView: React.FC = () => {
  const { t } = useTranslation();
  const { prompts, savedPrompts, changePrompt, restoreAll, loadState, retryLoad, save, isSaving, saveSuccess } = usePromptDraft();

  const hasAnyModifiedPrompt = useMemo(
    () =>
      PROMPT_PREFERENCE_KEYS.some((key) => prompts[key] !== getDefaultPromptForPreferenceKey(key)),
    [prompts]
  );
  const isDirty = useMemo(
    () => PROMPT_PREFERENCE_KEYS.some((key) => prompts[key] !== savedPrompts[key]),
    [prompts, savedPrompts]
  );
  const handleSave = async () => {
    try {
      await save();
    } catch (error) {
      notify.error(t('prompts.saveFailed', 'Unable to save system prompts.'), {
        description: error instanceof Error ? error.message : undefined,
      });

    }
  };

  const renderPromptEditor = (definition: PromptPreferenceDefinition) => {
    const key = definition.key;
    const isModified = prompts[key] !== getDefaultPromptForPreferenceKey(key);

    return (
      <details key={key} className="group/prompt open:pb-3">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-2 py-3 text-sm font-medium hover:bg-accent/50">
          <Icon name="chevron-right" size={14} className="text-muted-foreground group-open/prompt:rotate-90" />
          <span id={`${key}-label`}>{t(`prompts.editors.${key}.label`, definition.label)}</span>
          {isModified && <span className="size-1.5 rounded-full bg-primary" role="img"
            aria-label={t('prompts.customized', 'Customized')} title={t('prompts.customized', 'Customized')} />}
        </summary>
        <div className="mb-2 flex items-center justify-between gap-3 pl-2">
          <p id={`${key}-help`} className="text-xs text-muted-foreground">
            {t(`prompts.editors.${key}.description`, definition.description)}
          </p>
          {isModified && <button
            type="button"
            onClick={() => changePrompt(key, getDefaultPromptForPreferenceKey(key))}
            className="shrink-0 rounded-md px-2 py-1 text-xs hover:bg-accent"
          >
            {t('common.restore', 'Restore')}
          </button>}
        </div>
        <textarea
          id={key}
          aria-labelledby={`${key}-label`}
          aria-describedby={`${key}-help`}
          value={prompts[key]}
          onChange={(event) => changePrompt(key, event.target.value)}
          className="w-full min-h-56 p-3 rounded-lg bg-background border border-border/50 text-sm focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary resize-y font-mono"
          spellCheck={false}
        />
      </details>
    );
  };

  return (
    <div className="space-y-3">
      {loadState === 'loading' && <p role="status">{t('common.loading', 'Loading...')}</p>}
      {loadState === 'error' && (
        <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>{t('prompts.loadFailed', 'Unable to load system prompts. Retry before saving.')}</p>
          <button type="button" onClick={retryLoad} className="rounded-md border border-border px-3 py-1.5">
            {t('common.retry', 'Retry')}
          </button>
        </div>
      )}

      <div className="divide-y divide-border/60">
        {PROMPT_PREFERENCE_DEFINITIONS.map(renderPromptEditor)}
      </div>
      <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 bg-background">
        {hasAnyModifiedPrompt && <button type="button" onClick={restoreAll} disabled={isSaving}
          className="rounded-md px-3 py-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
          {t('prompts.restoreAll', 'Restore All')}
        </button>}
        <button type="button" onClick={handleSave}
          disabled={loadState !== 'ready' || isSaving || !isDirty}
          className={cn('items-center gap-2 rounded-md px-3 py-2 text-xs font-medium',
            isDirty || isSaving || saveSuccess ? 'flex' : 'hidden',
            isDirty ? 'bg-primary text-primary-foreground' : 'text-muted-foreground')}
        >
          {isSaving && <Icon name="loader" size={14} className="animate-spin" />}
          {saveSuccess && !isDirty ? t('common.saved', 'Saved') : t('common.saveChanges', 'Save Changes')}
        </button>
      </div>
    </div>
  );
};
