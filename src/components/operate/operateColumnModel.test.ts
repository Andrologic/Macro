import { execFileSync } from 'node:child_process';
import { expect, it } from 'bun:test';
import type { OperateRunRow, OperateThreadRow } from '../../services/operateInboxModel';
import {
  defaultOperateSnoozeInput, formatOperateElapsed, operateElapsed, operateRunAttentionGesture, operateSnoozeOptions,
  operateThreadGesture, operateThreadState, parseOperateSnoozeInput, resolveOperateSnoozeOption,
} from './operateColumnModel';

const local = (...parts: [number, number, number, number, number]) => new Date(...parts).getTime();
const MINUTE = 60_000, HOUR = 60 * MINUTE;

it('keeps elapsed time to one short unit and calls anything under a minute "now"', () => {
  expect(operateElapsed(59_999)).toBeNull();
  expect(operateElapsed(12 * MINUTE + 5_000)).toEqual({ unit: 'minute', value: 12 });
  expect(operateElapsed(60 * MINUTE)).toEqual({ unit: 'hour', value: 1 });
  expect(operateElapsed(47 * HOUR + 59 * MINUTE)).toEqual({ unit: 'hour', value: 47 });
  expect(operateElapsed(72 * HOUR)).toEqual({ unit: 'day', value: 3 });
  expect(operateElapsed(-5)).toBeNull();
  expect(formatOperateElapsed(30_000, 'fr')).toBeNull();
  expect(formatOperateElapsed(3 * HOUR, 'fr')).toContain('3');
});

it('offers snooze choices that fit the moment of the day', () => {
  const monday10 = local(2026, 10, 23, 10, 0);
  const ids = (options: ReturnType<typeof operateSnoozeOptions>) => options.map(option => option.id);
  const plain = operateSnoozeOptions(monday10, null);
  expect(ids(plain)).toEqual(['hour', 'tonight', 'tomorrow', 'monday']);
  expect(plain.find(option => option.id === 'tonight')?.untilMs).toBe(local(2026, 10, 23, 18, 0));
  expect(plain.find(option => option.id === 'tomorrow')?.untilMs).toBe(local(2026, 10, 24, 9, 0));
  expect(plain.find(option => option.id === 'monday')?.untilMs).toBe(local(2026, 10, 30, 9, 0));
  expect(plain.some(option => option.warns)).toBe(false);
  // Too late for "this evening"; Monday is already tomorrow, so it is not offered twice.
  expect(ids(operateSnoozeOptions(local(2026, 10, 22, 17, 0), null))).toEqual(['hour', 'tomorrow']);
  expect(ids(operateSnoozeOptions(local(2026, 10, 26, 20, 0), null))).toEqual(['hour', 'tomorrow', 'monday']);
});

it('flags, never removes, choices that outlast an approval deadline', () => {
  const now = local(2026, 10, 23, 10, 0);
  const deadline = local(2026, 10, 23, 17, 0);
  const options = operateSnoozeOptions(now, deadline);
  expect(options[0]).toEqual({ id: 'beforeDeadline', untilMs: deadline - 30 * MINUTE, warns: false });
  expect(options.filter(option => option.warns).map(option => option.id)).toEqual(['tonight', 'tomorrow', 'monday']);
  expect(options.find(option => option.id === 'hour')?.warns).toBe(false);
  // Nothing sensible to propose just before an imminent deadline, but the others remain.
  const imminent = operateSnoozeOptions(now, now + 10 * MINUTE);
  expect(imminent.map(option => option.id)).not.toContain('beforeDeadline');
  expect(imminent.every(option => option.warns)).toBe(true);
});

it('rejects expired fixed choices before a suspended menu refreshes and rebases only the hour', () => {
  const opened = local(2026, 10, 23, 10, 0);
  const deadline = opened + 36 * MINUTE;
  const [before, hour, tonight, tomorrow] = operateSnoozeOptions(opened, deadline);
  const resumed = opened + 7 * MINUTE;
  expect(resolveOperateSnoozeOption(before, opened)).toBe(opened + 6 * MINUTE);
  expect(resolveOperateSnoozeOption(before, before.untilMs)).toBeNull();
  expect(resolveOperateSnoozeOption(before, resumed)).toBeNull();
  expect(operateSnoozeOptions(resumed, deadline).map(option => option.id)).not.toContain('beforeDeadline');
  expect(resolveOperateSnoozeOption(hour, resumed)).toBe(resumed + HOUR);
  expect(resolveOperateSnoozeOption(tonight, resumed)).toBe(tonight.untilMs);
  expect(resolveOperateSnoozeOption(tomorrow, opened + 24 * HOUR)).toBeNull();
});

it('defaults the custom date to tomorrow 09:00 and rejects incomplete input', () => {
  const input = defaultOperateSnoozeInput(local(2026, 10, 30, 22, 15));
  expect(input).toEqual({ date: '2026-12-01', time: '09:00', initialUntil: undefined });
  expect(parseOperateSnoozeInput(input.date, input.time)).toBe(local(2026, 11, 1, 9, 0));
  expect(parseOperateSnoozeInput('', '09:00')).toBeNaN();
  expect(parseOperateSnoozeInput('2026-12-01', '')).toBeNaN();
});

it('rejects the Paris spring gap and preserves the exact second occurrence of an unchanged autumn time', () => {
  // Isolate TZ from other tests in this runtime.
  const source = `
    import { defaultOperateSnoozeInput, parseOperateSnoozeInput as parse } from ${JSON.stringify(new URL('./operateColumnModel.ts', import.meta.url).href)};
    const initial = defaultOperateSnoozeInput(Date.UTC(2026, 9, 25, 0, 15), Date.UTC(2026, 9, 25, 1, 15, 42, 123));
    console.log(JSON.stringify([
      parse('2026-10-25', '02:15', initial),
      parse('2026-10-25', '02:16', initial),
      parse('2026-10-26', '02:15', initial),
      Number.isNaN(parse('2027-03-28', '02:30')),
      parse('2027-03-28', '03:30'),
      parse('2027-03-27', '02:30'),
    ]));
  `;
  const output = execFileSync(process.execPath, ['--eval', source], {
    env: { ...process.env, TZ: 'Europe/Paris' }, encoding: 'utf8',
  });
  expect(JSON.parse(output)).toEqual([
    Date.UTC(2026, 9, 25, 1, 15, 42, 123), Date.UTC(2026, 9, 25, 0, 16), Date.UTC(2026, 9, 26, 1, 15),
    true, Date.UTC(2027, 2, 28, 1, 30), Date.UTC(2027, 2, 27, 1, 30),
  ]);
});

it('describes a listed thread in words, never leaking the run-level "finished" motive', () => {
  const thread = (reason: OperateThreadRow['reason']) => ({ reason }) as OperateThreadRow;
  expect(operateThreadState(thread(undefined), false)).toBe('working');
  expect(operateThreadState(thread(undefined), true)).toBe('done');
  expect(operateThreadState(thread('question'), false)).toBe('question');
  expect(operateThreadState(thread('finished'), true)).toBe('done');
});

it('names the main gesture after what the card asks, never after a colour', () => {
  const asks = (kind: 'question' | 'flowChoice' | 'plan' | 'unclassified', title: string | null = null) => ({ reason: kind === 'question' ? 'question' as const : 'approval' as const, request: { kind, title } });
  expect(operateThreadGesture(asks('question'))).toBe('answer');
  for (const kind of ['flowChoice', 'plan', 'unclassified'] as const) expect(operateThreadGesture(asks(kind))).toBe('review');
  expect(operateThreadGesture({ reason: 'error' })).toBe('viewError');
  expect(operateThreadGesture({ reason: 'interrupted' })).toBe('review');
  expect(operateThreadGesture({ reason: 'activity' })).toBe('open');
  expect(operateThreadGesture({ reason: 'snoozeElapsed' })).toBe('open');
  const run = (status: OperateRunRow['status']) => ({ reason: 'finished' as const, run: { status } as OperateRunRow });
  expect(operateRunAttentionGesture(run('succeeded'))).toBe('viewResult');
  expect(operateRunAttentionGesture(run('terminated'))).toBe('viewResult');
  expect(operateRunAttentionGesture(run('failed'))).toBe('viewError');
  expect(operateRunAttentionGesture(run('interrupted'))).toBe('review');
  expect(operateRunAttentionGesture({ reason: 'question', run: {} as OperateRunRow })).toBe('answer');
  expect(operateRunAttentionGesture({ reason: 'approval', run: {} as OperateRunRow })).toBe('review');
});
