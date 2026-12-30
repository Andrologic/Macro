import { expect, it } from 'bun:test';
import { taskTiming } from './schedule';

it('rejects gaps and elapsed one-offs, skips a missing weekday and uses the first repeated wall time', () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Paris';
    const local = { time_zone: 'Europe/Paris', time: '02:30' };
    const spring = Date.parse('2026-03-28T15:00:00Z');
    expect(taskTiming({ ...local, date: '2026-03-29', repeat: 'once' }, undefined, spring)).toBeUndefined();
    const weekly = taskTiming({ ...local, weekdays: [6], repeat: 'weekly' }, undefined, spring);
    expect(weekly?.firstAtMs).toBe(Date.parse('2026-04-05T00:30:00Z'));
    const once = { ...local, date: '2026-10-25', repeat: 'once' };
    expect(taskTiming(once, undefined, spring)?.firstAtMs).toBe(Date.parse('2026-10-25T00:30:00Z'));
    expect(taskTiming(once, undefined, Date.parse('2026-10-25T00:45:00Z'))).toBeUndefined();
    expect(taskTiming({ ...local, repeat: 'daily' }, {
      timeZone: local.time_zone, repeat: { kind: 'once' }, nextAtMs: spring + 1000,
    }, spring)).toBeUndefined();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});
