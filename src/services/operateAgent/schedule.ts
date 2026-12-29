import { localDailyTiming, type TaskTiming } from '../operateSchedules';
import type { Deployment } from '../operateServerInbox';

export const scheduleFields = {
  time: { type: 'string', description: 'Local 24-hour time, HH:mm.' },
  time_zone: { type: 'string', description: 'Exact local_time_zone from task_status.' },
  repeat: { type: 'string', enum: ['once', 'daily', 'weekly'] },
  date: { type: 'string', description: 'Required only for once. Local calendar date YYYY-MM-DD.' },
  weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, uniqueItems: true,
    minItems: 1, maxItems: 7, description: 'Required only for weekly. Monday = 0, Sunday = 6.' },
};

// Resolve the proposal once, before displaying it. Consent never moves an
// expired deadline to the next day and never silently changes a time zone.
export function taskTiming(args: Record<string, unknown>, previous?: Deployment['schedule'], now = Date.now()): TaskTiming | undefined {
  const { time, repeat, date, weekdays } = args;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || args.time_zone !== timeZone
    || (previous && previous.timeZone !== timeZone) || (previous?.repeat?.kind === 'once' && repeat !== 'once')) return;
  const [hour, minute] = time.split(':').map(Number);
  if (repeat === 'once') {
    if (weekdays !== undefined || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const [year, month, day] = date.split('-').map(Number);
    const first = new Date(year, month - 1, day, hour, minute);
    if (first.getFullYear() !== year || first.getMonth() + 1 !== month || first.getDate() !== day
      || first.getHours() !== hour || first.getMinutes() !== minute || first.getTime() <= now) return;
    return { firstAtMs: first.getTime(), timeZone, repeat: { kind: 'once' } };
  }
  if (date !== undefined) return;
  if (repeat === 'daily' && weekdays === undefined) {
    const first = localDailyTiming(hour, minute, now);
    return first && { ...first, repeat: { kind: 'daily' } };
  }
  if (repeat !== 'weekly' || !Array.isArray(weekdays) || !weekdays.length || weekdays.length > 7
    || new Set(weekdays).size !== weekdays.length || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return;
  const days = [...weekdays].sort((a, b) => a - b);
  const first = localDailyTiming(hour, minute, now, days);
  return first && { ...first, repeat: { kind: 'weekly', weekdays: days } };
}
