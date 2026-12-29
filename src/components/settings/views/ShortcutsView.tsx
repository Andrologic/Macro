import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ShortcutCategory, ShortcutId } from '../../../shortcuts/catalog';
import {
  commandRegistry,
  shortcutsCanConflict,
  type ShortcutContextHint,
} from '../../../shortcuts/runtime';
import { eventToBinding, formatBindingForDisplay, normalizeBinding } from '../../../shortcuts/utils';
import { useShortcutsStore } from '../../../stores/useShortcutsStore';
import { useAppStore } from '../../../stores/useAppStore';
import { useChatStore } from '../../../stores/useChatStore';
import { SettingsSectionHeader } from '../SettingsSectionHeader';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { ConfirmPromptModal } from '../../ui/ConfirmPromptModal';
import { cn } from '../../../utils/cn';
import {
  SettingsCollectionHeader,
  SettingsSearchEmpty,
  useSettingsSearch,
} from '../search/SettingsSearch';

const keyNames: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc', Enter: '↵' };

export const ShortcutsView: React.FC = () => {
  const { t } = useTranslation();
  const {
    bindings,
    promptHistoryNavigationMode,
    activeTurnSendBehavior,
    setPromptHistoryNavigationMode,
    setActiveTurnSendBehavior,
    setBinding,
    resetAll,
  } = useShortcutsStore();
  const commandRevision = useSyncExternalStore(commandRegistry.subscribe, commandRegistry.getRevision, commandRegistry.getRevision);
  const mode = useAppStore((state) => state.mode);
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const isStreaming = useChatStore((state) => Boolean(state.selectedConversationId && state.getConversationRuntime(state.selectedConversationId).phase === 'streaming'));
  const commands = useMemo(() => commandRegistry.list({
    mode, settingsOpen, isStreaming, promptHistoryNavigationMode,
    editable: false, isChatInputFocused: false,
  // Registry mutations change the revision without changing the registry identity.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [commandRevision, mode, settingsOpen, isStreaming, promptHistoryNavigationMode]);
  const shortcutDefinitions = useMemo(() => commands.map((command) => ({ ...command.definition, id: command.id, contextHints: command.contextHints })), [commands]);
  const { matches } = useSettingsSearch();
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null);
  const [bindingError, setBindingError] = useState<{ id: ShortcutId; message: string } | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  const categoryLabels = useMemo<Record<ShortcutCategory, string>>(
    () => ({
      app: t('shortcuts.categories.app', 'Application'),
      mode: t('shortcuts.categories.mode', 'Modes'),
      layout: t('shortcuts.categories.layout', 'Layout'),
      chat: t('shortcuts.categories.chat', 'Chat'),
      ai: t('shortcuts.categories.ai', 'AI'),
    }),
    [t]
  );

  const contextHintLabels = useMemo<Record<ShortcutContextHint, string>>(
    () => ({
      settingsOpen: t('shortcuts.contextHints.settingsOpen', 'Only when settings are open'),
      chatMode: t('shortcuts.contextHints.chatMode', 'Chat mode only'),
      outsideSettings: t('shortcuts.contextHints.outsideSettings', 'Disabled in settings'),
      streaming: t('shortcuts.contextHints.streaming', 'Only while responding'),
      composerShortcutMode: t(
        'shortcuts.contextHints.composerShortcutMode',
        'Composer focus and shortcut history mode'
      ),
    }),
    [t]
  );

  const localizedShortcutDefinitions = useMemo(
    () =>
      shortcutDefinitions.map((shortcut) => ({
        ...shortcut,
        contextualKey: promptHistoryNavigationMode !== 'contextual_arrows' ? null
          : shortcut.id === 'chat.historyPrevious' ? 'ArrowUp'
          : shortcut.id === 'chat.historyNext' ? 'ArrowDown' : null,
        label: t(shortcut.labelKey ?? `shortcuts.items.${shortcut.id}.label`, shortcut.label),
        description: t(
          shortcut.descriptionKey ?? `shortcuts.items.${shortcut.id}.description`,
          shortcut.description
        ),
      })),
    [t, shortcutDefinitions, promptHistoryNavigationMode]
  );

  const shortcutLabelsById = useMemo(
    () =>
      localizedShortcutDefinitions.reduce<Record<ShortcutId, string>>((acc, shortcut) => {
        acc[shortcut.id] = shortcut.label;
        return acc;
      }, {} as Record<ShortcutId, string>),
    [localizedShortcutDefinitions]
  );

  const applyBinding = React.useCallback((id: ShortcutId, binding: string | null, recorder?: HTMLButtonElement | null) => {
    const conflict = binding && shortcutDefinitions.find(shortcut =>
      shortcut.id !== id && bindings[shortcut.id] === binding && shortcutsCanConflict(id, shortcut.id)
    );
    if (conflict) {
      setBindingError({
        id,
        message: t('shortcuts.bindingTaken', '{{keys}} is already used by {{command}}.', {
          keys: formatBindingForDisplay(binding),
          command: shortcutLabelsById[conflict.id],
        }),
      });
      return;
    }
    setBindingError(null);
    setBinding(id, binding);
    recorder?.focus();
  }, [bindings, setBinding, shortcutDefinitions, shortcutLabelsById, t]);

  useEffect(() => {
    if (!recordingId || !shortcutDefinitions.some((entry) => entry.id === recordingId)) return;

    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || event.isComposing) return;

      if (event.key === 'Escape') {
        setRecordingId(null);
        return;
      }

      const nextBinding = eventToBinding(event);
      if (!nextBinding) return;
      applyBinding(recordingId, nextBinding);
      setRecordingId(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [applyBinding, recordingId, shortcutDefinitions]);

  const conflictMap = useMemo(() => {
    const map: Record<ShortcutId, ShortcutId[]> = {} as Record<ShortcutId, ShortcutId[]>;

    shortcutDefinitions.forEach((definition) => {
      const current = bindings[definition.id];
      if (!current) {
        map[definition.id] = [];
        return;
      }
      const normalized = normalizeBinding(current);
      const conflicts = shortcutDefinitions
        .filter((other) =>
          other.id !== definition.id &&
          bindings[other.id] &&
          normalizeBinding(bindings[other.id] || '') === normalized &&
          shortcutsCanConflict(definition.id, other.id)
        )
        .map((other) => other.id);
      map[definition.id] = conflicts;
    });

    return map;
  }, [bindings, shortcutDefinitions]);

  const sendLabel = t('shortcuts.activeTurnSendBehavior', 'Enter during a response');
  const historyLabel = t('shortcuts.promptHistoryBehavior', 'Prompt history');
  const recordLabel = t('shortcuts.recordShortcut', 'Record shortcut');
  const resetLabel = t('shortcuts.resetDefault', 'Reset to default');
  const disableLabel = t('shortcuts.disableShortcut', 'Disable shortcut');
  const queueLabel = t('shortcuts.queue', 'Queue');
  const steerLabel = t('shortcuts.steer', 'Steer');
  const sendOptions = { queue: queueLabel, steer: steerLabel };
  const historyOptions = {
    contextual_arrows: t('shortcuts.arrows', '↑ ↓'),
    shortcut_only: t('shortcuts.customKeys', 'Custom shortcuts'),
  };

  const alternateAction = activeTurnSendBehavior === 'queue' ? steerLabel : queueLabel;
  const filtered = localizedShortcutDefinitions.filter(shortcut => matches(
    shortcut.label,
    shortcut.description,
    shortcut.id === 'chat.secondarySend' && alternateAction,
    categoryLabels[shortcut.category],
    shortcut.contextualKey ?? bindings[shortcut.id],
    formatBindingForDisplay(shortcut.contextualKey ?? bindings[shortcut.id])
  ));

  const grouped: Record<ShortcutCategory, typeof filtered> = {
    app: [], mode: [], layout: [], chat: [], ai: [],
  };
  for (const shortcut of filtered) grouped[shortcut.category].push(shortcut);

  const showSend = matches(sendLabel, ...Object.values(sendOptions));
  const showHistory = matches(historyLabel, ...Object.values(historyOptions))
    || filtered.some(item => item.id.startsWith('chat.history'));

  return (
    <div className="readable-controls space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-300">
      <SettingsCollectionHeader
        searchPlaceholder={t('shortcuts.searchPlaceholder', 'Search shortcuts...')}
        action={(
          <Button size="sm" variant="secondary" onClick={() => setConfirmResetOpen(true)}>
            {t('shortcuts.resetAll', 'Reset all')}
          </Button>
        )}
      />

      {(showSend || showHistory) && (
        <div className="settings-group">
          {showSend && (
            <div className="settings-row">
              <span className="text-sm font-medium">{sendLabel}</span>
              <div className="settings-segments" role="group" aria-label={sendLabel}>
                {(['queue', 'steer'] as const).map(value => (
                  <button key={value} aria-pressed={activeTurnSendBehavior === value}
                    onClick={() => setActiveTurnSendBehavior(value)}>{sendOptions[value]}</button>
                ))}
              </div>
            </div>
          )}
          {showHistory && (
            <div className="settings-row">
              <span className="text-sm font-medium">{historyLabel}</span>
              <div className="settings-segments" role="group" aria-label={historyLabel}>
                {(['contextual_arrows', 'shortcut_only'] as const).map(value => (
                  <button key={value} aria-pressed={promptHistoryNavigationMode === value}
                    onClick={() => setPromptHistoryNavigationMode(value)}>{historyOptions[value]}</button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {filtered.length === 0 && !showSend && !showHistory && (
        <SettingsSearchEmpty message={t('shortcuts.noMatching', 'No shortcuts match your search.')} />
      )}
      {(Object.keys(grouped) as ShortcutCategory[]).map(category => {
        const shortcuts = grouped[category];
        if (!shortcuts.length) return null;
        const outsideSettings = shortcuts.every(shortcut => shortcut.contextHints.includes('outsideSettings'));
        return (
          <section key={category} className="space-y-1.5">
            <SettingsSectionHeader
              title={categoryLabels[category]}
              action={outsideSettings && <span className="text-xs text-muted-foreground">{contextHintLabels.outsideSettings}</span>}
              className="items-center px-1"
            />
            <div className="settings-group">
              {shortcuts.map(shortcut => {
                const { id, contextualKey } = shortcut;
                const label = id === 'chat.secondarySend' ? alternateAction : shortcut.label;
                const binding = contextualKey ?? bindings[id];
                const display = formatBindingForDisplay(binding);
                const recorder = React.createRef<HTMLButtonElement>();
                const isRecording = recordingId === id;
                const defaultBinding = shortcut.defaultBinding ? normalizeBinding(shortcut.defaultBinding) : null;
                const custom = binding !== defaultBinding;
                const hints = shortcut.contextHints;
                const visibleHints = hints.filter(hint => hint === 'chatMode' || hint === 'streaming'
                  || (hint === 'outsideSettings' && !outsideSettings));
                const detail = [shortcut.description, ...hints.map(hint => contextHintLabels[hint])].join(' · ');
                const conflicts = conflictMap[id] ?? [];
                const error = bindingError?.id === id ? bindingError.message : conflicts.length
                  ? `${t('shortcuts.conflictWith', 'Conflict with')} · ${conflicts.map(key => shortcutLabelsById[key]).join(', ')}`
                  : null;
                return (
                  <div key={id} className="settings-row group">
                    <div className="min-w-0 text-sm font-medium text-foreground">
                      <span title={detail}>{label}</span>
                      {visibleHints.length > 0 && (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">
                          {visibleHints.map(hint => contextHintLabels[hint]).join(' · ')}
                        </span>
                      )}
                      {error && !contextualKey && (
                        <p role="alert" className="mt-1 flex items-center gap-1.5 text-xs font-normal text-foreground">
                          <Icon name="triangle-alert" size={14} className="shrink-0 text-destructive" />
                          {error}
                        </p>
                      )}
                    </div>
                    {contextualKey ? (
                      <span className="ml-auto flex min-h-8 items-center gap-2 text-xs text-muted-foreground" title={historyLabel}>
                        {t('shortcuts.fixed', 'Fixed')}
                        <span className="w-5 text-center text-base">{keyNames[contextualKey]}</span>
                      </span>
                    ) : (
                      <div className="ml-auto flex items-center gap-1">
                        {!isRecording && (
                          <>
                            {custom && (
                              <button title={resetLabel} aria-label={`${resetLabel} · ${label}`}
                                className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                                onClick={() => applyBinding(id, defaultBinding, recorder.current)}>
                                <Icon name="rotate-ccw" size={14} />
                              </button>
                            )}
                            {binding && (
                              <button title={disableLabel} aria-label={`${disableLabel} · ${label}`}
                                className="rounded-md p-1.5 text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                                onClick={() => applyBinding(id, null, recorder.current)}>
                                <Icon name="minus" size={14} />
                              </button>
                            )}
                          </>
                        )}
                        <button
                          ref={recorder}
                          title={recordLabel}
                          aria-label={`${recordLabel} · ${label} · ${display}`}
                          aria-description={detail}
                          onBlur={() => { if (isRecording) setRecordingId(null); }}
                          onClick={() => { setBindingError(null); setRecordingId(isRecording ? null : id); }}
                          className={cn('flex min-h-8 flex-wrap items-center justify-end gap-1 rounded-md text-[13px] focus-visible:outline-2 focus-visible:outline-ring',
                            isRecording && 'bg-primary/10 px-2 text-foreground',
                            !binding && 'px-2 text-muted-foreground hover:bg-muted')}
                        >
                          {isRecording ? <span role="status">{t('shortcuts.recordingHint', 'Press your shortcut now... (Esc to cancel)')}</span>
                            : binding ? display.split(' + ').map((key, index) => (
                              <kbd key={index} className="min-w-7 rounded-md border border-border bg-secondary px-2 py-1 font-sans font-medium text-secondary-foreground group-hover:border-primary/50">
                                {keyNames[key] ?? key}
                              </kbd>
                            )) : display}
                          {!isRecording && <Icon name="edit" size={14} className="ml-1.5 mr-0.5 text-muted-foreground group-hover:text-foreground" />}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
      <ConfirmPromptModal
        isOpen={confirmResetOpen}
        title={t('shortcuts.resetAllTitle', 'Reset all shortcuts?')}
        description={t('shortcuts.resetAllDescription', 'This will restore all key bindings to their default values.')}
        confirmLabel={t('shortcuts.resetAll', 'Reset all')}
        cancelLabel={t('common.cancel', 'Cancel')}
        confirmVariant="error"
        onCancel={() => setConfirmResetOpen(false)}
        onConfirm={() => { resetAll(); setBindingError(null); setConfirmResetOpen(false); }}
      />
    </div>
  );
};
