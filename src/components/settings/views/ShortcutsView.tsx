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
import { Icon } from '../../ui/Icon';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/Switch';
import { cn } from '../../../utils/cn';
import { SettingsSectionHeader } from '../SettingsSectionHeader';
import {
  SettingsCollectionHeader,
  SettingsSearchEmpty,
  useSettingsSearch,
} from '../search/SettingsSearch';

export const ShortcutsView: React.FC = () => {
  const { t } = useTranslation();
  const {
    bindings,
    promptHistoryNavigationMode,
    activeTurnSendBehavior,
    setPromptHistoryNavigationMode,
    setActiveTurnSendBehavior,
    setBinding,
    resetBinding,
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
  const shortcutDefinitions = useMemo(() => commands.map((command) => ({ ...command.definition, id: command.id })), [commands]);
  const { matches } = useSettingsSearch();
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null);
  const [pendingBinding, setPendingBinding] = useState<string | null>(null);
  const [bindingError, setBindingError] = useState<string | null>(null);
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
        label: t(shortcut.labelKey ?? `shortcuts.items.${shortcut.id}.label`, shortcut.label),
        description: t(
          shortcut.descriptionKey ?? `shortcuts.items.${shortcut.id}.description`,
          shortcut.description
        ),
      })),
    [t, shortcutDefinitions]
  );

  const shortcutLabelsById = useMemo(
    () =>
      localizedShortcutDefinitions.reduce<Record<ShortcutId, string>>((acc, shortcut) => {
        acc[shortcut.id] = shortcut.label;
        return acc;
      }, {} as Record<ShortcutId, string>),
    [localizedShortcutDefinitions]
  );

  useEffect(() => {
    if (!recordingId || !shortcutDefinitions.some((entry) => entry.id === recordingId)) return;

    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      if (event.key === 'Escape') {
        setRecordingId(null);
        setPendingBinding(null);
        return;
      }

      const nextBinding = eventToBinding(event);
      if (!nextBinding) return;
      setPendingBinding(nextBinding);
      const conflictingShortcut = shortcutDefinitions.find((shortcut) =>
        shortcut.id !== recordingId &&
        bindings[shortcut.id] === nextBinding &&
        shortcutsCanConflict(recordingId, shortcut.id)
      );
      if (conflictingShortcut) {
        setBindingError(
          `${t('shortcuts.conflictWith', 'Conflict with')}: ${shortcutLabelsById[conflictingShortcut.id]}`
        );
        setRecordingId(null);
        return;
      }
      setBinding(recordingId, nextBinding);
      setBindingError(null);
      setRecordingId(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [bindings, recordingId, setBinding, shortcutLabelsById, shortcutDefinitions, t]);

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

  const filtered = useMemo(
    () => localizedShortcutDefinitions.filter((shortcut) => matches(
      shortcut.label,
      shortcut.description,
      categoryLabels[shortcut.category],
      bindings[shortcut.id],
      formatBindingForDisplay(bindings[shortcut.id])
    )),
    [bindings, categoryLabels, localizedShortcutDefinitions, matches]
  );

  const grouped = useMemo(() => {
    return filtered.reduce<Record<ShortcutCategory, typeof shortcutDefinitions>>((acc, shortcut) => {
      acc[shortcut.category].push(shortcut);
      return acc;
    }, {
      app: [],
      mode: [],
      layout: [],
      chat: [],
      ai: [],
    });
  }, [filtered]);

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-300">
      <div className="rounded-lg border border-border bg-card/50 p-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-foreground">
              {t('shortcuts.activeTurnSendBehavior', 'Default action during a response')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {activeTurnSendBehavior === 'steer'
                ? t('shortcuts.activeTurnSendBehaviorSteer', 'Enter steers the active turn. The secondary shortcut queues the message.')
                : t('shortcuts.activeTurnSendBehaviorQueue', 'Enter queues the message. The secondary shortcut steers the active turn.')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
            <span>{t('shortcuts.queue', 'Queue')}</span>
            <Switch
              checked={activeTurnSendBehavior === 'steer'}
              aria-label={t('shortcuts.activeTurnSendBehavior', 'Default action during a response')}
              onCheckedChange={(checked) => setActiveTurnSendBehavior(checked ? 'steer' : 'queue')}
            />
            <span>{t('shortcuts.steer', 'Steer')}</span>
          </div>
        </div>
      </div>

      {recordingId && shortcutDefinitions.some((entry) => entry.id === recordingId) && (
        <div className="rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-sm text-primary">
          {t('shortcuts.recordingHint', 'Press your shortcut now... (Esc to cancel)')}
        </div>
      )}

      {bindingError && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300" role="alert">
          {bindingError}
        </div>
      )}

      <SettingsCollectionHeader
        searchPlaceholder={t('shortcuts.searchPlaceholder', 'Search shortcuts...')}
        action={(
          <button
            onClick={() => setConfirmResetOpen(true)}
            className="h-9 shrink-0 rounded-lg border border-border px-3 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {t('shortcuts.resetAll', 'Reset all')}
          </button>
        )}
      />

      <div className="space-y-6">
        {filtered.length === 0 && (
          <SettingsSearchEmpty
            message={t('shortcuts.noMatching', 'No shortcuts match your search.')}
          />
        )}
        {(Object.keys(grouped) as ShortcutCategory[]).map((category) => {
          const shortcuts = grouped[category];
          if (shortcuts.length === 0) return null;
          const hints = shortcuts.map(shortcut => commands.find(command => command.id === shortcut.id)?.contextHints ?? []);
          const sharedHints = shortcuts.length > 1
            ? hints[0].filter(hint => hints.every(list => list.includes(hint)))
            : [];
          return (
            <section key={category} className="space-y-3">
              <SettingsSectionHeader title={categoryLabels[category]}
                description={sharedHints.map(hint => contextHintLabels[hint]).join(' · ')} />

              <div className="space-y-2">
                {shortcuts.map((shortcut, index) => {
                  const binding = bindings[shortcut.id];
                  const conflicts = conflictMap[shortcut.id] || [];
                  const conflictLabels = conflicts.map((id) => shortcutLabelsById[id]);
                  const hasConflict = conflicts.length > 0;
                  const contextHints = hints[index].filter(hint => !sharedHints.includes(hint));
                  const isRecording = recordingId === shortcut.id;
                  const isPromptHistoryShortcut =
                    shortcut.id === 'chat.historyPrevious' || shortcut.id === 'chat.historyNext';
                  const isPromptHistoryShortcutDisabled =
                    isPromptHistoryShortcut && promptHistoryNavigationMode !== 'shortcut_only';

                  return (
                    <React.Fragment key={shortcut.id}>
                      {shortcut.id === 'chat.historyPrevious' && (
                        <div className="rounded-lg border border-border bg-card/50 p-3">
                          <div className="flex items-center justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium text-foreground">
                                {t('shortcuts.promptHistoryBehavior', 'Prompt history behavior')}
                              </p>
                              <p className="text-xs text-muted-foreground mt-0.5">
                                {t(
                                  'shortcuts.promptHistoryBehaviorDesc',
                                  'Use dedicated shortcuts (Ctrl/Cmd + ArrowUp/ArrowDown) instead of contextual ArrowUp/ArrowDown.'
                                )}
                              </p>
                            </div>
                            <Switch
                              checked={promptHistoryNavigationMode === 'shortcut_only'}
                              aria-label={t(
                                'shortcuts.promptHistoryBehavior',
                                'Prompt history behavior'
                              )}
                              onCheckedChange={(checked) =>
                                setPromptHistoryNavigationMode(checked ? 'shortcut_only' : 'contextual_arrows')
                              }
                            />
                          </div>
                        </div>
                      )}

                      <div
                        className={cn(
                          'rounded-lg border border-border bg-card/50 p-3',
                          hasConflict && 'border-amber-500/40',
                          isPromptHistoryShortcutDisabled && 'opacity-50'
                        )}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-foreground" title={shortcut.description}>
                              {shortcut.label}
                            </p>
                            {contextHints.length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {contextHints.map((hint) => (
                                  <span
                                    key={hint}
                                    className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground"
                                  >
                                    {contextHintLabels[hint]}
                                  </span>
                                ))}
                              </div>
                            )}
                            {isPromptHistoryShortcutDisabled && (
                              <p className="text-xs text-muted-foreground mt-1">
                                {t(
                                  'shortcuts.disabledInContextualMode',
                                  'Disabled while contextual ArrowUp/ArrowDown mode is active.'
                                )}
                              </p>
                            )}
                            {hasConflict && (
                              <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                                {t('shortcuts.conflictWith', 'Conflict with')}: {conflictLabels.join(', ')}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span className={cn(
                              'text-xs px-2 py-1 rounded border bg-background',
                              isRecording ? 'border-primary text-primary' : 'border-border text-foreground'
                            )}>
                              {isRecording
                                ? (pendingBinding
                                  ? formatBindingForDisplay(pendingBinding)
                                  : t('common.listening', 'Listening...'))
                                : formatBindingForDisplay(binding)}
                            </span>

                            <button
                              onClick={() => {
                                setPendingBinding(null);
                                setRecordingId(shortcut.id);
                              }}
                              disabled={isPromptHistoryShortcutDisabled}
                              className="p-1.5 rounded border border-border hover:bg-accent transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                              title={t('shortcuts.recordShortcut', 'Record shortcut')}
                            >
                              <Icon name="edit" size={12} className="text-muted-foreground" />
                            </button>

                            <button
                              onClick={() => setBinding(shortcut.id, null)}
                              disabled={isPromptHistoryShortcutDisabled}
                              className="p-1.5 rounded border border-border hover:bg-accent transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                              title={t('shortcuts.disableShortcut', 'Disable shortcut')}
                            >
                              <Icon name="minus" size={12} className="text-muted-foreground" />
                            </button>

                            <button
                              onClick={() => resetBinding(shortcut.id)}
                              disabled={isPromptHistoryShortcutDisabled}
                              className="p-1.5 rounded border border-border hover:bg-accent transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                              title={t('shortcuts.resetDefault', 'Reset to default')}
                            >
                              <Icon name="rotate-ccw" size={12} className="text-muted-foreground" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </React.Fragment>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>

      {confirmResetOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="max-h-[calc(100vh-2rem)] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-card shadow-2xl">
            <div className="px-4 py-3 border-b border-border">
              <h3 className="text-sm font-semibold text-foreground">
                {t('shortcuts.resetAllTitle', 'Reset all shortcuts?')}
              </h3>
              <p className="text-xs text-muted-foreground mt-1">
                {t(
                  'shortcuts.resetAllDescription',
                  'This will restore all key bindings to their default values.'
                )}
              </p>
            </div>
            <div className="px-4 py-3 flex items-center justify-end gap-2">
              <button
                onClick={() => setConfirmResetOpen(false)}
                className="h-8 px-3 rounded-md border border-border text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              >
                {t('common.cancel', 'Cancel')}
              </button>
              <Button
                size="sm"
                variant="error"
                onClick={() => {
                  resetAll();
                  setConfirmResetOpen(false);
                }}
                className="h-8 rounded-md"
              >
                {t('shortcuts.resetAll', 'Reset all')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
