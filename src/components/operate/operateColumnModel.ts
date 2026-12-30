import type { ControlStatus } from '../../services/operateControls';
import type { Deployment } from '../../services/operateServerInbox';
import type { IconName } from '../ui/Icon';
import type {
  OperateAttentionRow, OperateReason, OperateRunStatus, OperateThreadRow,
} from '../../services/operateInboxModel';

/**
 * Presentation rules of the Operate left column. Classification itself stays in
 * `selectOperateInbox`; this module only decides how a classified row looks and
 * which shortcuts a gesture offers, so both can be tested without rendering.
 */

// The suggested name already carries the system. Keep its distinguishing suffix
// visible on the second line of a narrow card, without parsing localized dates.
export function operateRunLabels(system: string, name: string) {
  const prefix = system + ' · ';
  const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : '';
  return { full: suffix || name === system ? name : prefix + name, suffix };
}

export function serverControlMessage(status?: ControlStatus) {
  return status?.state === 'applied' ? status.operation === 'run.stop' ? 'stopped' : 'answered' : status?.state;
}

export function serverScheduleStamp({ nextAtMs, timeZone }: NonNullable<Deployment['schedule']>,
  language: string | undefined, display: 'held' | 'short' | 'full') {
  const date = new Date(nextAtMs);
  try {
    if (display === 'short') return date.toLocaleString(language, {
      timeZone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
    });
    if (display === 'held') return date.toLocaleTimeString(language, { timeZone, hour: '2-digit', minute: '2-digit' }) + ' · ' + timeZone;
    return date.toLocaleString(language, { timeZone }) + ' (' + timeZone + ')';
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return date.toLocaleString(language, { timeZone: 'UTC' }) + ' UTC (' + timeZone + ')';
  }
}

export const operateToneClass = {
  primary: 'text-primary',
  muted: 'text-muted-foreground',
  foreground: 'text-foreground',
  destructive: 'text-destructive',
};
export type OperateTone = keyof typeof operateToneClass;

export interface OperatePresentation { icon: IconName; tone: OperateTone }

/** Different icons identify actions without relying on colour. */
export const operateReasonPresentation: Record<OperateReason, OperatePresentation> = {
  question: { icon: 'message-circle-question', tone: 'primary' },
  approval: { icon: 'shield', tone: 'primary' },
  interrupted: { icon: 'triangle-alert', tone: 'foreground' },
  error: { icon: 'circle-x', tone: 'destructive' },
  finished: { icon: 'check-circle', tone: 'muted' },
  activity: { icon: 'bell', tone: 'primary' },
  snoozeElapsed: { icon: 'clock', tone: 'primary' },
  snoozed: { icon: 'clock', tone: 'muted' },
};

export const operateRunPresentation: Record<OperateRunStatus, OperatePresentation & { spin?: boolean }> = {
  active: { icon: 'loader', tone: 'muted', spin: true },
  paused: { icon: 'pause', tone: 'primary' },
  interrupted: { icon: 'triangle-alert', tone: 'foreground' },
  stopping: { icon: 'loader', tone: 'primary', spin: true },
  succeeded: { icon: 'check-circle', tone: 'muted' },
  terminated: { icon: 'square', tone: 'muted' },
  failed: { icon: 'circle-x', tone: 'destructive' },
};

/** Words used for a thread listed under its run. */
export type OperateThreadState = 'available' | 'working' | 'done' | 'question' | 'approval' | 'interrupted'
  | 'error' | 'snoozed' | 'activity' | 'snoozeElapsed';
export function operateThreadState(thread: OperateThreadRow, runFinished: boolean): OperateThreadState {
  const reason = thread.reason === 'finished' ? undefined : thread.reason;
  return reason ?? (runFinished ? 'done' : thread.idle ?? 'working');
}

/** The verb printed on a card and carried by its main button: what the click does. */
export type OperateGesture = 'answer' | 'review' | 'viewResult' | 'viewError' | 'open';
type RunAttention = Extract<OperateAttentionRow, { kind: 'runAttention' }>;

export function operateThreadGesture(thread: Pick<OperateThreadRow, 'reason' | 'request'>): OperateGesture {
  if (thread.request) return thread.request.kind === 'question' ? 'answer' : 'review';
  return thread.reason === 'error' ? 'viewError' : thread.reason === 'interrupted' ? 'review' : 'open';
}

export function operateRunAttentionGesture(item: Pick<RunAttention, 'reason' | 'run'>): OperateGesture {
  if (item.reason === 'question') return 'answer';
  if (item.reason === 'approval') return 'review';
  return item.run.status === 'failed' ? 'viewError' : item.run.status === 'interrupted' ? 'review' : 'viewResult';
}

export type OperateElapsed = { unit: 'minute' | 'hour' | 'day'; value: number } | null;
/** Short durations only: a fresh minute rounds down, so "now" is anything under one minute. */
export function operateElapsed(ms: number): OperateElapsed {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return null;
  if (minutes < 60) return { unit: 'minute', value: minutes };
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? { unit: 'hour', value: hours } : { unit: 'day', value: Math.floor(hours / 24) };
}

/** `null` stands for "less than a minute"; the caller supplies the localized words. */
export function formatOperateElapsed(ms: number, locale: string | undefined): string | null {
  const parts = operateElapsed(ms);
  return parts && new Intl.NumberFormat(locale, { style: 'unit', unit: parts.unit, unitDisplay: 'short' }).format(parts.value);
}

// ── Snooze ──────────────────────────────────────────────────────────────
export type OperateSnoozeChoice = 'hour' | 'beforeDeadline' | 'tonight' | 'tomorrow' | 'monday';
export interface OperateSnoozeOption { id: OperateSnoozeChoice; untilMs: number; warns: boolean }

const MINUTE = 60_000;
const atLocalTime = (base: Date, dayOffset: number, hours: number, minutes = 0) =>
  new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hours, minutes).getTime();

/**
 * Quick choices of the Reporter menu. Nothing is forbidden: a choice that
 * outlasts an approval deadline is only flagged (`warns`), and a first choice
 * that ends just before the deadline is proposed when there is room for it.
 */
export function operateSnoozeOptions(nowMs: number, deadlineMs: number | null): OperateSnoozeOption[] {
  const now = new Date(nowMs);
  const flagged = (id: OperateSnoozeChoice, untilMs: number): OperateSnoozeOption =>
    ({ id, untilMs, warns: deadlineMs !== null && deadlineMs <= untilMs });
  const options: OperateSnoozeOption[] = [];
  if (deadlineMs !== null) {
    const safe = deadlineMs - 30 * MINUTE;
    if (safe > nowMs + 5 * MINUTE) options.push(flagged('beforeDeadline', safe));
  }
  options.push(flagged('hour', nowMs + 60 * MINUTE));
  const tonight = atLocalTime(now, 0, 18);
  if (tonight - nowMs >= 90 * MINUTE) options.push(flagged('tonight', tonight));
  options.push(flagged('tomorrow', atLocalTime(now, 1, 9)));
  const untilMonday = (8 - now.getDay()) % 7 || 7;
  if (untilMonday > 1) options.push(flagged('monday', atLocalTime(now, untilMonday, 9)));
  return options;
}

/** Only relative choices may move while the menu is open. */
export function resolveOperateSnoozeOption(option: OperateSnoozeOption, nowMs: number): number | null {
  if (option.id === 'hour') return nowMs + 60 * MINUTE;
  return option.untilMs > nowMs ? option.untilMs : null;
}

const pad = (value: number) => String(value).padStart(2, '0');
/** Default of the custom date dialog: tomorrow 09:00, as `type="date"` / `type="time"` values. */
export function defaultOperateSnoozeInput(nowMs: number, initialUntil?: number) {
  const local = new Date(initialUntil ?? atLocalTime(new Date(nowMs), 1, 9));
  return {
    initialUntil,
    date: `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`,
    time: `${pad(local.getHours())}:${pad(local.getMinutes())}`,
  };
}
/** `NaN` for incomplete, malformed or nonexistent local dates and times. */
export function parseOperateSnoozeInput(date: string, time: string, initial?: ReturnType<typeof defaultOperateSnoozeInput>): number {
  // Local minute fields cannot encode seconds or distinguish the two occurrences of a repeated hour.
  if (initial?.initialUntil !== undefined && date === initial.date && time === initial.time) return initial.initialUntil;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date), clock = /^(\d{2}):(\d{2})$/.exec(time);
  if (!day || !clock) return Number.NaN;
  const year = Number(day[1]), month = Number(day[2]) - 1, dayOfMonth = Number(day[3]);
  const hours = Number(clock[1]), minutes = Number(clock[2]);
  const local = new Date(year, month, dayOfMonth, hours, minutes);
  // Date silently advances times in a daylight-saving gap.
  if (local.getFullYear() !== year || local.getMonth() !== month || local.getDate() !== dayOfMonth ||
      local.getHours() !== hours || local.getMinutes() !== minutes) return Number.NaN;
  return local.getTime();
}
