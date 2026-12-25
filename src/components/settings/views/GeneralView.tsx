import { BackupSettingsSection } from "./BackupSettingsSection";
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, resolveSupportedLanguage } from '../../../i18n';
import { SUPPORTED_LANGUAGE_METADATA } from '../../../i18n/languages';
import {
    CHAT_MAX_TURNS_DEFAULT,
    CHAT_MAX_TURNS_DISABLED,
    CHAT_MAX_TURNS_MAX,
    CHAT_MAX_TURNS_MIN,
    type ChatMaxTurnsPreference,
    normalizeChatMaxTurns,
} from '../../../services/chatTurnLimits';
import { loadPreference, PREF_KEYS, savePreference } from '../../../services/preferences';
import { Select } from '../../ui/Select';
import { Input } from '../../ui/Input';
import { Icon } from '../../ui/Icon';
import { Switch } from '../../ui/Switch';
import { ToolSecuritySettingsSection } from './ToolSecuritySettingsSection';
import { notify } from '../../ui/toastService';
import { UpdateChannelSettings } from './UpdateChannelSettings';
import { LaunchFolderSettings } from './LaunchFolderSettings';

export const GeneralView: React.FC = () => {
    const { t, i18n } = useTranslation();
    const selectedLanguage = resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language);
    const [chatMaxTurns, setChatMaxTurns] = useState(CHAT_MAX_TURNS_DEFAULT);
    const [chatMaxTurnsDraft, setChatMaxTurnsDraft] = useState(
        String(CHAT_MAX_TURNS_DEFAULT)
    );
    const chatMaxTurnsTouchedRef = useRef(false);
    const chatMaxTurnsSaveRevisionRef = useRef(0);
    const [isChatMaxTurnsEnabled, setIsChatMaxTurnsEnabled] = useState(true);

    const reportSaveFailure = (error: unknown) => {
        notify.error(t('settings.configuration.saveFailed', 'Could not save configuration'), {
            description: error instanceof Error ? error.message : String(error),
        });
    };

    const persistChatMaxTurns = async (
        value: ChatMaxTurnsPreference,
        previous: { enabled: boolean; maxTurns: number; draft: string }
    ) => {
        const revision = ++chatMaxTurnsSaveRevisionRef.current;
        try {
            await savePreference(PREF_KEYS.CHAT_MAX_TURNS, value);
        } catch (error) {
            if (chatMaxTurnsSaveRevisionRef.current === revision) {
                setIsChatMaxTurnsEnabled(previous.enabled);
                setChatMaxTurns(previous.maxTurns);
                setChatMaxTurnsDraft(previous.draft);
            }
            reportSaveFailure(error);
        }
    };

    useEffect(() => {
        let cancelled = false;

        void loadPreference<ChatMaxTurnsPreference>(PREF_KEYS.CHAT_MAX_TURNS).then((maxTurns) => {
            if (cancelled || chatMaxTurnsTouchedRef.current) {
                return;
            }

            const normalizedMaxTurns = normalizeChatMaxTurns(maxTurns);
            if (normalizedMaxTurns === CHAT_MAX_TURNS_DISABLED) {
                setIsChatMaxTurnsEnabled(false);
                setChatMaxTurnsDraft(String(CHAT_MAX_TURNS_DEFAULT));
                return;
            }

            const committedMaxTurns = normalizedMaxTurns ?? CHAT_MAX_TURNS_DEFAULT;
            setIsChatMaxTurnsEnabled(true);
            setChatMaxTurns(committedMaxTurns);
            setChatMaxTurnsDraft(String(committedMaxTurns));
        });

        return () => {
            cancelled = true;
        };
    }, []);

    const commitChatMaxTurnsDraft = () => {
        chatMaxTurnsTouchedRef.current = true;
        if (!isChatMaxTurnsEnabled) {
            setChatMaxTurnsDraft(String(chatMaxTurns));
            return;
        }

        const trimmedValue = chatMaxTurnsDraft.trim();
        if (!trimmedValue) {
            setChatMaxTurnsDraft(String(chatMaxTurns));
            return;
        }

        const numericValue = Number(trimmedValue);
        if (!Number.isFinite(numericValue)) {
            setChatMaxTurnsDraft(String(chatMaxTurns));
            return;
        }

        const nextValue = normalizeChatMaxTurns(numericValue) ?? CHAT_MAX_TURNS_DEFAULT;
        const previous = {
            enabled: isChatMaxTurnsEnabled,
            maxTurns: chatMaxTurns,
            draft: String(chatMaxTurns),
        };
        setChatMaxTurns(nextValue);
        setChatMaxTurnsDraft(String(nextValue));
        if (nextValue !== chatMaxTurns) {
            void persistChatMaxTurns(nextValue, previous);
        }
    };

    const updateChatMaxTurnsEnabled = (enabled: boolean) => {
        chatMaxTurnsTouchedRef.current = true;
        const previous = {
            enabled: isChatMaxTurnsEnabled,
            maxTurns: chatMaxTurns,
            draft: chatMaxTurnsDraft,
        };
        setIsChatMaxTurnsEnabled(enabled);
        if (enabled) {
            const nextValue = normalizeChatMaxTurns(chatMaxTurns);
            if (nextValue === CHAT_MAX_TURNS_DISABLED) {
                setChatMaxTurns(CHAT_MAX_TURNS_DEFAULT);
                setChatMaxTurnsDraft(String(CHAT_MAX_TURNS_DEFAULT));
                void persistChatMaxTurns(CHAT_MAX_TURNS_DEFAULT, previous);
                return;
            }

            setChatMaxTurns(nextValue);
            setChatMaxTurnsDraft(String(nextValue));
            void persistChatMaxTurns(nextValue, previous);
            return;
        }

        setChatMaxTurnsDraft(String(chatMaxTurns));
        void persistChatMaxTurns(CHAT_MAX_TURNS_DISABLED, previous);
    };

    const handleChatMaxTurnsKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== 'Enter') {
            return;
        }
        event.preventDefault();
        commitChatMaxTurnsDraft();
    };

    return (
        <div className="space-y-3 animate-in fade-in slide-in-from-bottom-2 duration-300">
            <section aria-label={t('settings.application', 'Application')} className="divide-y divide-border/60 rounded-xl border border-border bg-card/40 px-4">
                <div className="flex flex-wrap items-center justify-between gap-3 py-2">
                    <label htmlFor="settings-language" className="text-sm font-medium text-foreground">{t('settings.language', 'Language')}</label>
                    <div className="w-[220px] max-w-full">
                        <Select
                            id="settings-language"
                            value={selectedLanguage}
                            onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                                void changeLanguage(resolveSupportedLanguage(e.target.value))
                            }
                        >
                            {SUPPORTED_LANGUAGE_METADATA.map((language) => (
                                <option key={language.code} value={language.code}>
                                    {language.nativeName}
                                </option>
                            ))}
                        </Select>
                    </div>
                </div>

                <ToolSecuritySettingsSection />
                <LaunchFolderSettings />
                <section aria-label={t('settings.updates', 'Updates')} className="py-2">
                    <UpdateChannelSettings />
                </section>
            </section>

            <div className="divide-y divide-border/60 rounded-xl border border-border bg-card/40 px-4">
                <details className="open:pb-3">
                    <summary className="settings-disclosure">{t('settings.advanced', 'Advanced settings')}<Icon name="chevron-right" size={14} /></summary>
                    <div className="flex flex-col gap-3">
                        <div className="space-y-1">
                            <label htmlFor="chat-max-turns-enabled" className="text-sm font-medium text-foreground">
                                {t('settings.agentLoop.limitEnabledLabel', 'Limit agent turns')}
                            </label>
                            <p className="text-xs text-muted-foreground">
                                {t(
                                    'settings.agentLoop.limitEnabledDescription',
                                    'Stop long tool loops by forcing a final answer after a configured number of cycles.'
                                )}
                            </p>
                        </div>
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex items-center gap-3">
                                <Switch
                                    id="chat-max-turns-enabled"
                                    checked={isChatMaxTurnsEnabled}
                                    onCheckedChange={updateChatMaxTurnsEnabled}
                                />
                            </div>
                            <div className={isChatMaxTurnsEnabled ? "flex items-center gap-3" : "hidden"}>
                                <label htmlFor="chat-max-turns" className="text-sm font-medium text-foreground">
                                    {t('settings.agentLoop.maxTurnsLabel', 'Max agent turns')}
                                </label>
                                <Input
                                    id="chat-max-turns"
                                    type="number"
                                    min={CHAT_MAX_TURNS_MIN}
                                    max={CHAT_MAX_TURNS_MAX}
                                    step={1}
                                    value={chatMaxTurnsDraft}
                                    disabled={!isChatMaxTurnsEnabled}
                                    onChange={(event) => {
                                        chatMaxTurnsTouchedRef.current = true;
                                        setChatMaxTurnsDraft(event.target.value);
                                    }}
                                    onBlur={commitChatMaxTurnsDraft}
                                    onKeyDown={handleChatMaxTurnsKeyDown}
                                    className="w-28"
                                    aria-label={t('settings.agentLoop.maxTurnsLabel', 'Max agent turns')}
                                />
                            </div>
                        </div>
                    </div>
                </details>
                <BackupSettingsSection />
            </div>
        </div>
    );
};
