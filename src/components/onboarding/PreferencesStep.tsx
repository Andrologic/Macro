import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getDesktopNotificationStatus, initializeDesktopNotifications, requestDesktopNotificationPermission, subscribeDesktopNotificationStatus,
} from '../../services/desktopNotifications';
import { isDesktopChannelMode } from '../../services/notificationChannels';
import { loadPreference, PREF_KEYS, savePreference } from '../../services/preferences';
import { useAppStore } from '../../stores/useAppStore';
import type { ToolRiskLevel } from '../../types';
import { cn } from '../../utils/cn';
import { useLaunchFolder } from '../settings/views/useLaunchFolder';
import { Button } from '../ui/Button';
import { Icon, type IconName } from '../ui/Icon';
import { Switch } from '../ui/Switch';
import { ErrorText, errorMessage } from './ErrorText';

const SettingCard: React.FC<{
  icon: IconName; index: number; titleId: string; title: string; hint: string; action?: React.ReactNode; children?: React.ReactNode;
}> = ({ icon, index, titleId, title, hint, action, children }) => (
  <section aria-labelledby={titleId} className="ag-item pf-card" style={{ '--i': index } as React.CSSProperties}>
    <div className="flex items-center gap-4">
      <span aria-hidden="true" className="pf-tile"><Icon name={icon} size={20} /></span>
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="text-[15px] font-semibold text-foreground">{title}</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">{hint}</p>
      </div>
      {action}
    </div>
    {children}
  </section>
);

const NotificationSetting: React.FC = () => {
  const { t } = useTranslation();
  const titleId = useId();
  const status = useSyncExternalStore(subscribeDesktopNotificationStatus, getDesktopNotificationStatus, getDesktopNotificationStatus);
  const wanted = useAppStore((state) => isDesktopChannelMode(state.notificationChannelModes.task_attention_required));
  const setMode = useAppStore((state) => state.setNotificationChannelMode);
  const [asking, setAsking] = useState(false);
  useEffect(() => { void initializeDesktopNotifications(); }, []);
  // Without system notifications Macro shows the same alerts in its own window.
  const allowed = status === 'granted' || status === 'unsupported';

  const change = async (enabled: boolean) => {
    // Turned off, a request still shows inside Macro: a run would otherwise wait unnoticed.
    setMode('task_attention_required', enabled ? 'both' : 'toast');
    setMode('task_run_completed', enabled ? 'desktop' : 'off');
    setMode('task_run_error', enabled ? 'both' : 'toast');
    if (!enabled) return;
    setAsking(true);
    try { await requestDesktopNotificationPermission(); } finally { setAsking(false); }
  };

  return (
    <SettingCard icon="bell" index={0} titleId={titleId} title={t('onboarding.preferences.notifications.title')}
      hint={t('onboarding.preferences.notifications.hint')}
      action={<Switch aria-labelledby={titleId} checked={wanted && allowed} className={wanted && allowed ? undefined : 'bg-muted-foreground/50'} disabled={asking} onCheckedChange={(next) => void change(next)} />}
    >
      {wanted && status === 'denied' && <p role="status" className="pf-note">{t('onboarding.preferences.notifications.denied')}</p>}
    </SettingCard>
  );
};

const AUTONOMY_LEVELS = ['automatic', 'strict'] as const satisfies readonly ToolRiskLevel[];

const AutonomySetting: React.FC = () => {
  const { t } = useTranslation();
  const titleId = useId();
  const [level, setLevel] = useState<ToolRiskLevel>();
  const [error, setError] = useState('');
  const touched = useRef(false);
  useEffect(() => {
    let active = true;
    void loadPreference<ToolRiskLevel>(PREF_KEYS.TOOL_RISK_LEVEL).then((value) => { if (active && !touched.current) setLevel(value); });
    return () => { active = false; };
  }, []);

  const choose = async (next: ToolRiskLevel) => {
    const previous = level;
    touched.current = true;
    setError('');
    setLevel(next);
    try { await savePreference(PREF_KEYS.TOOL_RISK_LEVEL, next); }
    catch (failure) { setLevel(previous); setError(errorMessage(failure)); }
  };

  return (
    <SettingCard icon="shield" index={1} titleId={titleId} title={t('onboarding.preferences.autonomy.title')} hint={t('onboarding.preferences.autonomy.hint')}>
      <div role="group" aria-labelledby={titleId} className="mt-4 grid gap-3 sm:grid-cols-2">
        {AUTONOMY_LEVELS.map((item) => (
          <button key={item} type="button" aria-pressed={level === item} onClick={() => void choose(item)} className="pf-choice">
            <span className="flex items-center justify-between gap-2 text-sm font-semibold text-foreground">
              {t(`tools.security.${item}`)}
              <Icon name="check" size={14} className={cn('text-primary', level !== item && 'invisible')} />
            </span>
            <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{t(`tools.security.${item}Hint`)}</span>
          </button>
        ))}
      </div>
      {error && <ErrorText className="mt-3">{error}</ErrorText>}
    </SettingCard>
  );
};

const FolderSetting: React.FC = () => {
  const { t } = useTranslation();
  const titleId = useId();
  const { folder, busy, failed, changeFolder } = useLaunchFolder();
  return (
    <SettingCard icon="folder" index={2} titleId={titleId} title={t('onboarding.preferences.folder.title')} hint={t('onboarding.preferences.folder.hint')}
      action={<Button size="sm" variant="secondary" className="shrink-0" disabled={busy || (!folder && !failed)} onClick={() => void changeFolder(false)}>
        {t('onboarding.preferences.folder.change')}
      </Button>}
    >
      {folder && <p className="pf-note break-all">{folder.path}</p>}
      {failed && <ErrorText className="mt-3">{t('onboarding.preferences.folder.error')}</ErrorText>}
    </SettingCard>
  );
};

/** Last step: a few settings worth a look, each with a working default. */
export const PreferencesStep: React.FC = () => (
  <div className="-mx-2 flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-2 pt-1">
    <NotificationSetting />
    <AutonomySetting />
    <FolderSetting />
  </div>
);
