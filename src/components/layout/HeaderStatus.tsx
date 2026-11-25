import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { hasUnreadNotifications, useNotificationCenterStore } from '../../stores/useNotificationCenterStore';
import { isTauriAvailable } from '../../services/tauriIpc';
import { listen } from '../../services/tauriRuntimeBridge';
import { cn } from '../../utils/cn';
import { Icon } from '../ui/Icon';
import { NotificationCenterPopover } from './NotificationCenterPopover';

const UpdateStatusButton = React.lazy(() =>
  import('../updates/UpdateStatusButton').then((module) => ({
    default: module.UpdateStatusButton,
  })),
);

export function ArchitectMigrationStatus() {
  const { t } = useTranslation();
  const [migration, setMigration] = useState<{ completed: number; total: number } | null>(null);
  useEffect(() => {
    if (!isTauriAvailable()) return;
    let active = true;
    const subscription = listen<typeof migration>('architect:cutover-progress', ({ payload }) => {
      if (active) setMigration(payload);
    });
    void subscription.catch(console.error);
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten(), () => {});
    };
  }, []);
  return migration && (
    <span role="status" className="truncate text-[11px] text-muted-foreground">
      {t('startup.architectCutoverProgress', migration)}
    </span>
  );
}

export function HeaderStatus() {
  const { t } = useTranslation();
  const hasUnread = useNotificationCenterStore((state) => hasUnreadNotifications(state.items));
  const isNotificationCenterOpen = useNotificationCenterStore((state) => state.isCenterOpen);
  const setNotificationCenterOpen = useNotificationCenterStore((state) => state.setCenterOpen);
  const notificationCenterButtonRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <React.Suspense fallback={null}>
        <UpdateStatusButton />
      </React.Suspense>
      <button
        ref={notificationCenterButtonRef}
        type="button"
        aria-label={t('notifications.centerTitle', 'Notifications')}
        title={t('notifications.centerTitle', 'Notifications')}
        aria-haspopup="dialog"
        aria-expanded={isNotificationCenterOpen}
        aria-controls="notification-center-popover"
        className={cn(
          'macro-titlebar-action relative shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent',
          isNotificationCenterOpen && 'bg-accent text-foreground',
        )}
        onClick={() => setNotificationCenterOpen(!isNotificationCenterOpen)}
        data-tauri-drag-region="false"
        data-tour-id="notification-center"
      >
        <Icon name="bell" size={16} />
        {hasUnread && <span className="absolute right-1 top-1 h-2 w-2 rounded-full border border-card bg-primary" />}
      </button>

      <NotificationCenterPopover
        isOpen={isNotificationCenterOpen}
        anchorRef={notificationCenterButtonRef}
        onClose={() => setNotificationCenterOpen(false)}
      />
    </>
  );
}
