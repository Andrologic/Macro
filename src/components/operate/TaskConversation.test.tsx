import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as journal from '../../services/operateRevocationJournal';
import * as turns from '../../services/operateAgent/turn';
import { taskHistory } from '../../services/operateAgent/history';
import type { Proposal } from '../../services/operateAgent/actions';
import type { TaskSnapshot } from '../../services/operateAgent/task';
import { database, observed, serverExample } from '../../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../../services/operateServerInbox';
import { serverTarget } from '../../services/operateServerSelection';
import { taskRequests } from './OperateServerPanel';
import { TaskConversation } from './TaskConversation';

let host: HTMLElement;
let root: Root;
let restore: () => void;
let db: ReturnType<typeof database>;
const proposal = { kind: 'launch' as const, label: 'Sample', key: 'never-persist-this', server: 'Test host', version: 3,
  launchContext: { models: ['Example model'], capabilities: ['custom_scripts'] } };
let proposed: Proposal;
let sends = 0;
const task: TaskSnapshot = {
  scope: 'test', offline: false, state: 'active', runs: [], report: async () => undefined,
  commands: [{ ...proposal, async perform() { sends++; return 'confirmed'; } }],
};

beforeEach(async () => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  sends = 0;
  proposed = proposal;
  db = database();
  const storage = spyOn(journal, 'desktopRevocationStorage').mockReturnValue(db);
  const model = spyOn(turns, 'runTaskTurn').mockImplementation(async input => ({
    question: input.question, answer: '', proposal: proposed,
  }));
  restore = () => { storage.mockRestore(); model.mockRestore(); };
  const draft = taskHistory(db, task.scope);
  await draft.read();
  await draft.save({ draft: 'Run once', turns: [] });
  await act(async () => root.render(<TaskConversation task={task} read={() => task} />));
  expect(model).not.toHaveBeenCalled();
  expect(host.querySelector('textarea')?.value).toBe('Run once');
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  restore();
});

async function submit() {
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(host.textContent).toContain('Example model');
  expect(host.textContent).toContain('Sample · v3 · Test host');
  expect(sends).toBe(0);
}

it('keeps the draft and explains a missing report verification in the existing chat', async () => {
  const draft = 'Compare the two latest reports.';
  const entry = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(entry, draft);
    entry.dispatchEvent(new Event('input', { bubbles: true }));
  });
  spyOn(turns, 'runTaskTurn').mockRejectedValueOnce(new turns.UnverifiedReportsError());
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not verify the two latest reports');
  expect(host.querySelector('textarea')?.value).toBe(draft);
  expect(await taskHistory(db, task.scope).read()).toEqual({ draft, turns: [] });
  expect(sends).toBe(0);
});

it('requires a separate decision and stores only the visible outcome even after two clicks', async () => {
  await submit();
  const confirm = [...host.querySelectorAll('button')].at(-1)!;
  await act(async () => { confirm.click(); confirm.click(); });
  expect(sends).toBe(1);
  const saved = await taskHistory(db, task.scope).read();
  expect(saved.draft).toBe('');
  expect(saved.turns).toHaveLength(1);
  expect(saved.turns[0].answer).toContain('Test host');
  expect([...db.values.values()].join('')).not.toContain(proposal.key);
});

it('shows both deadlines in the chat and keeps the approved recurrence without internal identifiers', async () => {
  const timeZone = 'Europe/Paris';
  const timing = { firstAtMs: Date.parse('2040-01-02T08:00:00Z'), timeZone,
    repeat: { kind: 'weekly' as const, weekdays: [0, 1, 2, 3, 4, 5] } };
  proposed = { ...proposal, kind: 'reschedule', timing, previous: {
    nextAtMs: timing.firstAtMs - 3600000, timeZone, repeat: { kind: 'daily' }, scheduleId: 'private-id',
  } };
  const editing: TaskSnapshot = { ...task, commands: [{ ...proposed, async perform(approved) {
    expect(approved).toEqual(timing);
    sends++;
    return 'confirmed';
  } }] };
  await act(async () => root.render(<TaskConversation task={editing} read={() => editing} />));
  await submit();
  const text = host.textContent!;
  expect(text).toContain(' → ');
  expect(text.match(/Europe\/Paris/g)).toHaveLength(2);
  expect(text).not.toContain('private-id');
  expect(host.querySelector('details')).toBeNull();
  await act(async () => [...host.querySelectorAll('button')].at(-1)!.click());
  expect(sends).toBe(1);
  const saved = await taskHistory(db, task.scope).read();
  expect(saved.turns[0].answer).toContain('Europe/Paris');
  expect(saved.turns[0].answer).not.toContain('private-id');
});

it('names the actual interval before clearing an existing hourly schedule', async () => {
  proposed = { ...proposal, kind: 'clear_schedule', previous: {
    nextAtMs: Date.parse('2040-01-02T08:00:00Z'), timeZone: 'Europe/Paris',
    repeat: { kind: 'hourly', hours: 17 }, scheduleId: 'private-id',
  } };
  const clearing: TaskSnapshot = { ...task, commands: [{ ...proposed, async perform() { return 'confirmed'; } }] };
  await act(async () => root.render(<TaskConversation task={clearing} read={() => clearing} />));
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(host.textContent).toContain('17');
  expect(host.textContent).toContain('Europe/Paris');
  expect(host.textContent).not.toContain('private-id');
});

it('withdraws consent when a human question arrives and keeps the model draft separate', async () => {
  await submit();
  await act(async () => root.render(<TaskConversation task={task} read={() => task} responding>
    <input aria-label="Human answer" />
  </TaskConversation>));
  expect(host.querySelector('textarea')).toBeNull();
  expect(host.querySelector('input')).not.toBeNull();
  await act(async () => root.render(<TaskConversation task={task} read={() => task} />));
  expect(host.querySelector('textarea')?.value).toBe('Run once');
  expect(sends).toBe(0);
});

it('keeps multiple questions distinct even when a selection is answered on another device', () => {
  const example = serverExample();
  const rows = selectOperateServerRows(example, {}, observed);
  const run = rows.find(row => row.kind === 'run' && row.runId === 'two')!;
  const questions = taskRequests(run, rows, serverTarget(run));
  expect(questions.map(q => q.requestId)).toEqual(['q', 'a']);
  const target = serverTarget(questions[0]);
  expect(taskRequests(questions[0], rows, target)).toEqual([questions[0]]);
  expect(taskRequests(run, rows.filter(r => r !== questions[0]), target)).toEqual([]);
});
