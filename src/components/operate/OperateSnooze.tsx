import { useEffect, useMemo, useState, type RefObject } from 'react';
import { ConfirmPromptModal } from '../ui/ConfirmPromptModal';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { SidebarMenu, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { notify } from '../ui/toastService';
import { OperateMenuItem, useOperateFormat } from './OperateColumnParts';
import {
  defaultOperateSnoozeInput, operateSnoozeOptions, parseOperateSnoozeInput, resolveOperateSnoozeOption,
  type OperateSnoozeChoice, type OperateSnoozeOption,
} from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

const HOUR_MS = 3_600_000;

/** Quick choices. Nothing is forbidden: a choice past an approval deadline is only flagged. */
export function OperateSnoozeMenu({ deadline = null, position, triggerRef, onClose, onCustom, onSnooze, onIndefinite, shortcutMinutes, onRemoveShortcut }: {
  deadline?: number | null;
  triggerRef?: RefObject<HTMLElement | null>;
  onSnooze: (until: number) => void | Promise<void>;
  onIndefinite?: () => void;
  shortcutMinutes?: number;
  onRemoveShortcut?: () => void;
  position: SidebarMenuPosition;
  onClose: () => void;
  onCustom: () => void;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const title = onIndefinite ? t('agsdl.inbox.snoozeMenu.taskTitle') : t('agsdl.inbox.snoozeMenu.title');
  const { clock, moment } = useOperateFormat();
  const [now, setNow] = useState(Date.now);
  const options = useMemo(() => operateSnoozeOptions(now, deadline), [now, deadline]);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const crossing = deadline === null ? Infinity : deadline - HOUR_MS;
    const next = Math.min(crossing > now ? crossing : Infinity,
      ...options.filter(option => option.id !== 'hour').map(option => option.untilMs));
    const timer = setTimeout(refresh, Math.max(0, next - Date.now()));
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [deadline, now, options]);
  const label = (id: OperateSnoozeChoice, untilMs: number) => id === 'hour'
    ? t('agsdl.inbox.snoozeMenu.hour') : t(`agsdl.inbox.snoozeMenu.${id}`, { time: clock(untilMs) });
  const warning = deadline === null ? undefined : t('agsdl.inbox.snoozeMenu.deadlineWarn', { time: moment(deadline) });
  const choose = (untilMs: number) => {
    onClose();
    void Promise.resolve().then(() => onSnooze(untilMs)).catch(() => notify.error(t('agsdl.inbox.actionFailed')));
  };
  const chooseOption = (option: OperateSnoozeOption) => {
    const clickedAt = Date.now();
    const untilMs = resolveOperateSnoozeOption(option, clickedAt);
    if (untilMs === null) {
      setNow(clickedAt);
      notify.warning(t('agsdl.inbox.snoozeDialog.past'));
      return;
    }
    // A suspended window can receive the click before the warning timer fires.
    if (!option.warns && deadline !== null && untilMs >= deadline && warning) notify.warning(warning);
    choose(untilMs);
  };
  const shortcutUnit = shortcutMinutes && shortcutMinutes % 1440 === 0 ? 'day'
    : shortcutMinutes && shortcutMinutes % 60 === 0 ? 'hour' : 'minute';
  const shortcutLabel = shortcutMinutes === undefined ? null
    : new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'unit', unit: shortcutUnit, unitDisplay: 'long' })
      .format(shortcutMinutes / (shortcutUnit === 'day' ? 1440 : shortcutUnit === 'hour' ? 60 : 1));
  return <SidebarMenu position={position} triggerRef={triggerRef} onClose={onClose} aria-label={title} className="w-52">
    <p className="px-2 py-1 text-[10px] font-medium text-muted-foreground">{title}</p>
    {options.map(option => <OperateMenuItem key={option.id} icon="clock" title={option.warns ? warning : undefined}
      onClick={() => chooseOption(option)}>
      <span className="min-w-0 flex-1 truncate">{label(option.id, option.untilMs)}</span>
      {option.warns && <Icon name="triangle-alert" size={11} className="shrink-0 text-foreground" />}
    </OperateMenuItem>)}
    {shortcutLabel && shortcutMinutes !== undefined && <OperateMenuItem icon="clock" onClick={() => choose(Date.now() + shortcutMinutes * 60_000)}>
      {t('agsdl.inbox.snoozeMenu.shortcut', { duration: shortcutLabel })}
    </OperateMenuItem>}
    <OperateMenuItem icon="edit" onClick={() => { onClose(); onCustom(); }}>
      {onIndefinite ? t('agsdl.inbox.snoozeMenu.customTask') : t('agsdl.inbox.snoozeMenu.custom')}
    </OperateMenuItem>
    {onIndefinite && <OperateMenuItem icon="clock" onClick={() => { onClose(); onIndefinite(); }}>
      {t('agsdl.inbox.snoozeMenu.indefinite')}
    </OperateMenuItem>}
    {shortcutLabel && onRemoveShortcut && <OperateMenuItem icon="x" onClick={() => {
      onClose(); onRemoveShortcut(); triggerRef?.current?.focus();
    }}>
      {t('agsdl.inbox.snoozeMenu.removeShortcut')}
    </OperateMenuItem>}
    {deadline !== null && options.some(option => option.warns) &&
      <p className="px-2 pb-1 pt-1.5 text-[10px] text-foreground">{t('agsdl.inbox.snoozeMenu.deadlineNote', { time: moment(deadline) })}</p>}
  </SidebarMenu>;
}

const durationUnits = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

export function OperateSnoozeDialog({ deadline = null, initialUntil, onSaveShortcut, returnFocusRef, onClose, onSnooze }: {
  deadline?: number | null;
  initialUntil?: number;
  onSaveShortcut?: (minutes: number) => void;
  onSnooze: (until: number) => void | Promise<void>;
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { t } = useAgsdlTranslation();
  const { moment } = useOperateFormat();
  const initial = useMemo(() => defaultOperateSnoozeInput(Date.now(), initialUntil), [initialUntil]);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [mode, setMode] = useState<'date' | 'duration'>('date');
  const [duration, setDuration] = useState('1');
  const [unit, setUnit] = useState<keyof typeof durationUnits>('hours');
  const [saveShortcut, setSaveShortcut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const getWakeTime = () => mode === 'duration'
    ? Date.now() + Number(duration) * durationUnits[unit]
    : parseOperateSnoozeInput(date, time, initial);
  const warns = deadline !== null && getWakeTime() >= deadline;
  const submit = async () => {
    const untilMs = getWakeTime();
    if (mode === 'date' && date && time && Number.isNaN(untilMs)) {
      setError(t('agsdl.inbox.snoozeDialog.invalidTime'));
      return;
    }
    if (!(untilMs > Date.now()) || untilMs > 8.64e15 ||
        (mode === 'duration' && !Number.isSafeInteger(Number(duration)))) { setError(t('agsdl.inbox.snoozeDialog.past')); return; }
    setBusy(true); setError('');
    try {
      await onSnooze(untilMs);
      if (mode === 'duration' && saveShortcut) onSaveShortcut?.(Number(duration) * durationUnits[unit] / 60_000);
      onClose();
    }
    catch { setError(t('agsdl.inbox.actionFailed')); setBusy(false); }
  };
  const field = 'mt-1 h-8 text-xs';
  return <ConfirmPromptModal isOpen title={t('agsdl.inbox.snoozeDialog.title')} returnFocusRef={returnFocusRef}
    confirmLabel={t('agsdl.inbox.snooze')} cancelLabel={t('agsdl.cancel')} isSubmitting={busy}
    onCancel={onClose} onConfirm={() => void submit()}>
    <div className="space-y-3">
      {onSaveShortcut && <label className="block text-xs text-muted-foreground">
        {t('agsdl.inbox.snoozeDialog.mode')}
        <select value={mode} className="mt-1 block w-full rounded-md border border-input bg-background p-2 text-foreground"
          onChange={event => { setMode(event.target.value === 'duration' ? 'duration' : 'date'); setError(''); }}>
          <option value="date">{t('agsdl.inbox.snoozeDialog.dateMode')}</option>
          <option value="duration">{t('agsdl.inbox.snoozeDialog.durationMode')}</option>
        </select>
      </label>}
      {mode === 'duration' ? <div className="flex gap-2">
        <label className="min-w-0 flex-1 text-xs text-muted-foreground">{t('agsdl.inbox.snoozeDialog.durationMode')}
          <Input type="number" min={1} step={1} value={duration} className={field}
            onChange={event => { setDuration(event.target.value); setError(''); }} />
        </label>
        <label className="w-28 shrink-0 text-xs text-muted-foreground">{t('agsdl.inbox.snoozeDialog.unit')}
          <select value={unit} className="mt-1 block h-8 w-full rounded-md border border-input bg-background px-2 text-foreground"
            onChange={event => { setUnit(event.target.value as keyof typeof durationUnits); setError(''); }}>
            {Object.keys(durationUnits).map(value => <option key={value} value={value}>{t(`agsdl.inbox.snoozeDialog.${value}`)}</option>)}
          </select>
        </label>
      </div> : <div className="flex gap-2">
        <label className="min-w-0 flex-1 text-xs text-muted-foreground">{t('agsdl.inbox.snoozeDialog.date')}
          <Input type="date" value={date} className={field} onChange={event => { setDate(event.target.value); setError(''); }} /></label>
        <label className="w-28 shrink-0 text-xs text-muted-foreground">{t('agsdl.inbox.snoozeDialog.time')}
          <Input type="time" value={time} className={field} onChange={event => { setTime(event.target.value); setError(''); }} /></label>
      </div>}
      {mode === 'duration' && <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input type="checkbox" className="accent-primary" checked={saveShortcut} onChange={event => setSaveShortcut(event.target.checked)} />
        {t('agsdl.inbox.snoozeDialog.saveShortcut')}
      </label>}
      {warns && <div role="status" className="flex items-start gap-2 rounded-md border border-primary/20 bg-primary/10 px-2 py-1.5 text-[11px] text-foreground">
        <Icon name="triangle-alert" size={12} className="mt-0.5 shrink-0" />
        <span>{t('agsdl.inbox.snoozeDialog.deadlineWarning', { time: moment(deadline!) })}</span>
      </div>}
      {error && <p role="alert" className="text-[11px] text-destructive">{error}</p>}
    </div>
  </ConfirmPromptModal>;
}
