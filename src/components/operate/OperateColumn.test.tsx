import { afterEach, beforeEach, expect, it, jest, spyOn } from 'bun:test';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import i18n from '../../i18n';
import { operateSelectionSnapshot } from '../../services/operateWorkspace';
import { ALL_PROJECTS_FILTER } from '../../services/viewFilterPreferences';
import { inspectionFixture030 } from '../../services/agsdl/runInspection030.testSupport';
import type { OperateInboxFilter, OperateRunInput } from '../../services/operateInboxModel';
import { openWorkflowRun030, workflowRunTargetSnapshot030 } from '../../services/workflowRunAccess';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { OperateRunFacts } from '../../types/generated/ipc';
import { humanFixture030 } from '../agsdl/HumanRequests030.test-fixtures';
import { controlOperateRun } from '../../stores/useOperateInboxStore';
import { notify } from '../ui/toastService';
import { serverExample, observed } from '../../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../../services/operateServerInbox';
import { OperateServerRowView, type ServerActions } from './OperateServerRow';
import { OperateColumn } from './OperateNavigator';
import { useViewFilterStore } from '../../stores/useViewFilterStore';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const text = (key: string, values?: Record<string, unknown>) => i18n.t(`agsdl.inbox.${key}`, { ns: 'agsdl', ...values }) as string;

let root: Root | undefined;
let host: HTMLDivElement;
let now = Date.now();
beforeEach(() => { now = Date.now(); window.localStorage.clear(); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  useViewFilterStore.setState({ implement: { ...useViewFilterStore.getState().implement, status: 'all', projectId: ALL_PROJECTS_FILTER } });
  document.querySelectorAll('[role="menu"], [role="dialog"]').forEach(node => node.remove());
  openWorkflowRun030(null);
  removeTauriRuntimeMock();
  window.localStorage.clear();
});

const facts = (over: Partial<OperateRunFacts> = {}): OperateRunFacts => ({
  opened: false, startedAtMs: now - HOUR, finishedAtMs: null, stoppedByUser: false, failedInstanceIds: [], threads: [], ...over,
});
function run(id: string, over: Partial<OperateRunInput> = {}, planId = 'sample-plan'): OperateRunInput {
  const base = inspectionFixture030(id).state.scope;
  return {
    scope: { ...base, source: { ...base.source, owner: { ...base.source.owner, planId } } },
    location: { kind: 'local' }, systemLabel: planId === 'sample-plan' ? 'Articles' : 'Veille', runName: `Run ${id}`,
    status: 'active', facts: facts(), threads: [], unlinkedRequests: [], stale: false, ...over,
  };
}
const question = humanFixture030({ content: { kind: 'question', question: 'Which tone?', expectedResponse: '',
  answerContract: { kind: 'unavailable', gap: 'question-validator' } } });
const approval = (timeoutMs = 30 * MINUTE) => humanFixture030({ content: { kind: 'actionApproval', title: 'Apply?', actionJson: '{}' },
  clock: { kind: 'available', value: { openedAtMs: String(now), observedAtMs: String(now), timeoutMs: String(timeoutMs), works: [] } } });
const thread = (instanceId: string, agentLabel: string, over: Partial<OperateRunInput['threads'][number]> = {}) =>
  ({ instanceId, agentId: agentLabel.toLowerCase(), agentLabel, requests: [], ...over });

function Harness({ runs, initial = {}, ...rest }: { runs: readonly OperateRunInput[]; initial?: OperateInboxFilter;
  loading?: boolean; readFailed?: boolean; hidden?: string[] }) {
  const [filter, setFilter] = useState<OperateInboxFilter>(initial);
  const hidden = rest.hidden;
  return <OperateColumn runs={runs} filter={filter} nowMs={now} loading={rest.loading ?? false} readFailed={rest.readFailed ?? false}
    setFilter={setFilter} hiddenAgents={hidden ? () => new Set(hidden) : undefined} />;
}
async function mount(props: Parameters<typeof Harness>[0]) {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<Harness {...props} />));
}
const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());
const press = (element: Element, key: string) => act(async () => { element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const toggleFilters = () => click(host.querySelector('[data-tour-id="implement-task-filters"]'));
const choose = async (label: string, match: string) => {
  const selector = host.querySelector<HTMLSelectElement>(`select[aria-label="${text(label)}"]`)!;
  await act(async () => {
    selector.value = [...selector.options].find(option => option.textContent?.includes(match))!.value;
    selector.dispatchEvent(new Event('change', { bubbles: true }));
  });
};
const showSnoozed = async () => {
  await toggleFilters();
  await click(host.querySelector(`button[title="${text('snoozedTasks')}"]`));
};
const rowTitles = (within: ParentNode) => [...within.querySelectorAll('[data-operate-row]')]
  .map(row => row.querySelector('[data-operate-title]')?.textContent);
/** "System · run": the run's own line carries its name, the tooltip adds the system. */
const runTitles = () => [...host.querySelectorAll('[data-operate-run]')]
  .map(row => row.querySelector('[data-operate-title]')?.getAttribute('title'));
const buttonByText = (within: ParentNode, label: string) => [...within.querySelectorAll<HTMLElement>('button, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')]
  .find(item => item.textContent?.trim() === label)!;
const menuItem = (label: string) => buttonByText(document.querySelector('[role="menu"]')!, label);
const rightClick = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });

const fleet = () => [
  run('run-a', { threads: [thread('writer-1', 'Writer', { requests: [question] }), thread('rev-1', 'Reviewer')],
    facts: facts({ startedAtMs: now - 30 * MINUTE }) }),
  run('run-b', { facts: facts({ startedAtMs: now - 5 * MINUTE, threads: [{ instanceId: 'scribe-1', activity: 1, activityAtMs: now - 2 * MINUTE,
    snoozedAtActivity: 1, snoozeUntilMs: now + 3 * HOUR, snoozedForRequest: false }] }),
  threads: [thread('scribe-1', 'Scribe')] }, 'watch'),
  run('run-c', { status: 'succeeded', facts: facts({ startedAtMs: now - 2 * HOUR, finishedAtMs: now - 10 * MINUTE }) }),
];

it('retains measured task positions across the 60-row keyboard navigation threshold', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() { return this.hasAttribute('data-index') ? 66 : 600; },
  });
  try {
    const runs = Array.from({ length: 61 }, (_, i) => run('task-' + i, { facts: facts({ startedAtMs: now - i * MINUTE }) }));
    await mount({ runs: runs.slice(0, 60) });
    const list = host.querySelector<HTMLElement>('.operate-scroll')!;
    expect(rowTitles(host)).toHaveLength(60);
    await act(async () => {
      list.scrollTop = 42 * 74 + 10;
      list.dispatchEvent(new Event('scroll'));
    });
    const position = () => list.querySelector<HTMLElement>('[data-index="42"]')?.style.transform;
    expect(position()).toBe('translateY(3108px)');
    for (const count of [61, 60]) {
      await act(async () => root!.render(<Harness runs={runs.slice(0, count)} />));
      expect(position()).toBe('translateY(3108px)');
      expect(list.scrollTop).toBe(3118);
    }
  } finally {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
  }
});

it('keeps a hidden error in the completed filter when only the agent matches the search', async () => {
  const failed = run('failed', { status: 'failed', facts: facts({ finishedAtMs: now - MINUTE }),
    threads: [thread('writer-1', 'Writer', { reason: 'error' })] });
  await mount({ runs: [failed], hidden: ['writer'], initial: { query: 'Writer' } });

  await act(async () => { useViewFilterStore.getState().setImplementStatusFilter('completed'); });
  expect(rowTitles(host)).toEqual(['Writer']);
  await act(async () => { useViewFilterStore.getState().setImplementStatusFilter('in_progress'); });
  expect(rowTitles(host)).toEqual([]);
});

it('lists each conversation once without nesting or truncating requests', async () => {
  await mount({ runs: fleet() });
  expect(rowTitles(host)).toEqual(['Writer', 'Run run-c', 'Reviewer']);
  expect(host.querySelector('[data-operate-section]')).toBeNull();
  expect(host.querySelector('[data-operate-run]')).toBeNull();
  await showSnoozed();
  expect(rowTitles(host)).toEqual(['Scribe']);
  expect(host.textContent).toContain(text('returns', { time: 'XYZ' }).replace('XYZ', '').trim());
});

it('filters runs by their destination project and falls back to the scope owner', async () => {
  const fallback = run('fallback', { threads: [thread('a', 'Owner project')] });
  const destination = run('destination', { projectId: 'studio', threads: [thread('b', 'Destination project')] });
  await mount({ runs: [fallback, destination] });
  const selectProject = (projectId: string) => act(async () => {
    useViewFilterStore.setState(state => ({ implement: { ...state.implement, projectId } }));
  });
  await selectProject(fallback.scope.source.owner.projectId);
  expect(rowTitles(host)).toEqual(['Owner project']);
  await selectProject('studio');
  expect(rowTitles(host)).toEqual(['Destination project']);
  await selectProject(ALL_PROJECTS_FILTER);
  expect(rowTitles(host).sort()).toEqual(['Destination project', 'Owner project']);
});

it('keeps both runs visible on selection and scopes only when asked, even for identical labels', async () => {
  const local = run('a', { runName: 'Review', threads: [thread('writer-1', 'Local')] });
  const remote = { ...local, location: { kind: 'remote' as const, machineId: 'm1', label: 'Workshop' },
    threads: [thread('writer-1', 'Remote')] };
  await mount({ runs: [local, remote] });
  const cards = () => [...host.querySelectorAll<HTMLButtonElement>('[data-operate-open-thread]')];
  expect(rowTitles(host)).toEqual(['Local', 'Remote']);
  await click(cards()[1]);
  const selected = workflowRunTargetSnapshot030();
  expect(selected).toMatchObject({ instanceId: 'writer-1', machineId: 'm1' });
  expect(rowTitles(host)).toEqual(['Local', 'Remote']);
  await toggleFilters();
  await choose('filterRun', 'Workshop');
  expect(rowTitles(host)).toEqual(['Review', 'Remote']);
  await toggleFilters();
  await click(host.querySelector(`button[title="${text('removeFilter', { filter: 'Review' })}"]`));
  expect(rowTitles(host)).toEqual(['Local', 'Remote']);
  expect(workflowRunTargetSnapshot030()).toBe(selected);
  expect(cards()[1].getAttribute('aria-current')).toBe('page');
});

it('surfaces the live step while following a run, keeping other work visible and deadlines first', async () => {
  const started = run('new', { facts: facts({ startedAtMs: now }), threads: [thread('scope', 'Scope')] });
  const other = run('other', { threads: [thread('ask', 'Question', { requests: [question] }),
    thread('soon', 'Urgent', { requests: [approval()] }), thread('work', 'Writing')] });
  openWorkflowRun030({ scope: started.scope });
  await mount({ runs: [started, other] });
  expect(rowTitles(host)).toEqual(['Urgent', 'Scope', 'Question', 'Writing']);
  expect(host.querySelector('[data-operate-run]')).toBeNull();
  await click(host.querySelectorAll('[data-operate-open-thread]')[1]);
  expect(workflowRunTargetSnapshot030()?.instanceId).toBe('scope');
  expect(rowTitles(host)).toEqual(['Urgent', 'Scope', 'Question', 'Writing']);
  await act(async () => openWorkflowRun030(null));
  expect(rowTitles(host)).toEqual(['Urgent', 'Question', 'Scope', 'Writing']);
});

it('highlights a single decision already shown in the overview and keeps its run name visible', async () => {
  const ask = humanFixture030();
  const active = run('new', { runName: 'Portal 3.1', unlinkedRequests: [ask], requestTaskLabels: new Map([[ask.id, 'Review']]) });
  openWorkflowRun030({ scope: active.scope });
  await mount({ runs: [active, run('other', { runName: 'Portal 2.4', threads: [thread('work', 'Writing')] })] });
  const current = () => host.querySelectorAll<HTMLButtonElement>('[data-operate-open-thread][aria-current=page]');
  expect(current()).toHaveLength(1);
  expect(current()[0].textContent).toContain('Portal 3.1');
  expect(current()[0].textContent).toContain('Review');
  await toggleFilters();
  await choose('filterRun', 'Portal 3.1');
  expect(current()).toHaveLength(1);
  expect(current()[0].textContent).toContain('Review');
});

it('puts the run names alongside homonymous steps, including decisions without a thread', async () => {
  const request = humanFixture030();
  const recent = run('new', { systemLabel: 'Portal 3.1', runName: 'Portal 3.1 · 12 Dec, 10:30',
    unlinkedRequests: [request], requestTaskLabels: new Map([[request.id, 'Review']]) });
  const other = run('other', { runName: 'Portal 2.4', threads: [thread('work', 'Writing', { taskLabel: 'Review' })] });
  await mount({ runs: [recent, other] });
  const names = () => [...host.querySelectorAll('[data-operate-run-name]')].map(element => element.firstChild?.textContent);
  expect(names().sort()).toEqual(['Portal 2.4', 'Portal 3.1']);
  expect(rowTitles(host)).toEqual(['Review', 'Review']);
  await toggleFilters();
  await choose('filterRun', recent.runName!);
  expect(names()).toHaveLength(0);
  await toggleFilters();
  const chip = host.querySelector<HTMLButtonElement>(`button[title="${text('removeFilter', { filter: recent.runName })}"]`)!;
  expect(chip.textContent).toBe(text('filterRun'));
  expect(host.textContent).not.toContain(text('allRuns'));
  await click(chip);
  expect(names()).toHaveLength(2);
});

it('keeps the name and suffix of a suggested run visible without repeating the system', async () => {
  const name = 'Portal 3.1 · 12 Dec, 10:30';
  const active = run('new', { systemLabel: 'Portal 3.1', runName: name, threads: [thread('work', 'Writing')] });
  await mount({ runs: [active] });
  const row = host.querySelector<HTMLButtonElement>('[data-operate-open-thread]')!;
  expect(row.textContent).toContain(name);
  expect(row.title.match(/Portal 3.1/g)).toHaveLength(1);
  await toggleFilters();
  await choose('filterRun', name);
  const header = host.querySelector('[data-operate-run]')!;
  expect(header.querySelector('[data-operate-title]')?.textContent).toBe('Portal 3.1');
  expect(header.textContent).toContain('12 Dec, 10:30');
  await toggleFilters();
  await click(host.querySelector<HTMLButtonElement>(`[title="${text('removeFilter', { filter: name })}"]`)!);
  expect(host.querySelector('[data-operate-run]')).toBeNull();
});

it('opens the chat from the whole row and keeps the graph in its actions', async () => {
  const runs = [run('run-a', {
    projectLabel: 'Magazine', location: { kind: 'remote', machineId: 'm1', label: 'Workshop' },
    threads: [thread('writer-1', 'Writer', { taskLabel: 'Draft the article', requests: [question] })],
    facts: facts({ startedAtMs: now - 30 * MINUTE }),
  })];
  await mount({ runs, hidden: ['writer'], initial: { showHidden: true } });
  const row = host.querySelector<HTMLElement>('[data-operate-row]')!;
  expect(row.textContent).not.toContain('Which tone?');
  // The full execution name takes priority. The action and tooltip identify the request.
  const badge = row.querySelector('[data-operate-status]')!;
  const context = badge.nextElementSibling!;
  const title = row.querySelector('[data-operate-title]')!;
  expect(badge.querySelector('svg')).not.toBeNull();
  expect(row.querySelector('[data-operate-open-thread]')?.getAttribute('title')).toContain('Magazine');
  expect(context.textContent).toContain('Run run-a');
  expect(context.textContent).toContain('Workshop');
  expect(context.querySelector('time')?.textContent).toContain('30');
  expect(title.textContent).toBe('Draft the article');
  expect(row.textContent).toContain('Draft the article');
  expect(row.querySelector('[data-operate-open-thread]')?.getAttribute('title')).toContain(text('reason.question'));
  expect(row.textContent).not.toContain(text('action.answer'));
  expect(context.querySelector('button')).toBeNull();
  expect(row.textContent).toContain(text('hidden'));
  const main = row.querySelector<HTMLButtonElement>('[data-operate-open-thread]')!;
  expect(main.getAttribute('aria-label')).toBe(`${text('action.answer')} · Run run-a · Draft the article · Writer`);
  expect(main.title).toContain('Run run-a');
  expect(main.title).toContain('Writer');
  await rightClick(row);
  await click(menuItem(i18n.t('agsdl.graph', { ns: 'agsdl' })));
  expect(workflowRunTargetSnapshot030()).toMatchObject({ scope: { systemStartId: 'run-a' } });
  expect(workflowRunTargetSnapshot030()?.instanceId).toBeUndefined();
  expect(operateSelectionSnapshot().graphOpen).toBe(true);
  await act(async () => openWorkflowRun030(null));
  expect(operateSelectionSnapshot().graphOpen).toBe(false);

  await click(main);
  expect(operateSelectionSnapshot().graphOpen).toBe(false);
  expect(workflowRunTargetSnapshot030()).toMatchObject({ scope: { systemStartId: 'run-a' }, instanceId: 'writer-1', requestId: question.id });
  await act(async () => openWorkflowRun030(null));
  await rightClick(row);
  await click(menuItem(text('menu.openRun')));
  expect(workflowRunTargetSnapshot030()).toMatchObject({ scope: { systemStartId: 'run-a' } });
  expect(workflowRunTargetSnapshot030()).not.toHaveProperty('instanceId');
  expect(workflowRunTargetSnapshot030()).not.toHaveProperty('requestId');
});

it('uses one card per request with the task title or agent name', async () => {
  const plan = humanFixture030({ id: 'plan-request', content: { kind: 'plan', plan: '# Steps' } });
  const other = humanFixture030({ id: 'other-question', content: { kind: 'question', question: '  Which\n  audience?  ', expectedResponse: '',
    answerContract: { kind: 'unavailable', gap: 'question-validator' } } });
  await mount({ runs: [
    run('run-a', { threads: [
      thread('writer-1', 'writer', { taskLabel: 'Draft the article', requests: [question] }),
      thread('editor-1', 'Editor', { requests: [plan] }),
    ] }),
    run('run-b', { threads: [thread('writer-2', 'writer · Brief', { requests: [other] })] }, 'watch'),
    run('run-c', { threads: [thread('writer-3', 'writer', { requests: [plan] })] }),
  ] });
  const titles = rowTitles(host);
  expect(titles.sort()).toEqual(['Draft the article', 'Editor', 'writer', 'writer · Brief']);
  expect(host.textContent).toContain('Draft the article');
  expect(host.textContent).toContain('Editor');
  const contexts = [...host.querySelectorAll<HTMLButtonElement>('[data-operate-open-thread]')].map(button => button.title);
  expect(contexts.some(content => content.includes('Draft the article'))).toBe(true);
  expect(contexts.some(content => content.includes('Editor'))).toBe(true);
  expect(contexts.some(content => content.includes('Run run-a'))).toBe(true);
  expect(contexts.some(content => content.includes('Veille'))).toBe(true);
});

it('puts questions, approvals and failures before results and reminders, soonest deadline first', async () => {
  const urgent = humanFixture030({ id: 'urgent', content: { kind: 'actionApproval', title: 'Ship it?', actionJson: '{}' },
    clock: { kind: 'available', value: { openedAtMs: String(now), observedAtMs: String(now), timeoutMs: String(5 * MINUTE), works: [] } } });
  await mount({ runs: [
    run('done', { status: 'succeeded', facts: facts({ finishedAtMs: now - MINUTE }) }),
    run('failed', { status: 'failed', facts: facts({ finishedAtMs: now - 2 * MINUTE }) }),
    run('ask', { facts: facts({ startedAtMs: now - 3 * HOUR }), threads: [thread('writer-1', 'Writer', { requests: [question] })] }),
    run('broken', { facts: facts({ startedAtMs: now - 2 * HOUR }), threads: [thread('rev-1', 'Reviewer', { reason: 'error' })] }),
    run('approve', { facts: facts({ startedAtMs: now - 4 * HOUR }), threads: [thread('ap-1', 'Approver', { requests: [approval(), urgent] })] }),
  ] });
  const rows = [...host.querySelectorAll<HTMLElement>('[data-operate-row]')];
  const labels = rows.map(row => row.querySelector('[data-operate-open-thread]')?.getAttribute('aria-label'));
  expect(labels).toEqual([
    `${text('action.review')} · Run approve · Approver`,
    `${text('action.answer')} · Run ask · Writer`,
    `${text('action.viewError')} · Run failed`,
    `${text('action.viewError')} · Run broken · Reviewer`,
    `${text('action.viewResult')} · Run done`,
  ]);
  expect(rows[0].textContent).toContain(text('deadline', { time: 'XYZ' }).split('XYZ')[0].trim());
  expect(rows[2].querySelector<HTMLButtonElement>('[data-operate-open-thread]')?.title).toContain(text('status.failed'));
  expect(rows[4].querySelector<HTMLButtonElement>('[data-operate-open-thread]')?.title).toContain(text('status.succeeded'));
  expect(rows[4].textContent).not.toContain(text('status.succeeded'));
});

it('keeps decisions with deadlines visible beyond the first three requests', async () => {
  await mount({ runs: [run('approvals', {
    threads: Array.from({ length: 4 }, (_, n) => thread('review-' + n, 'Reviewer ' + n, { requests: [approval()] })),
  })] });
  expect(rowTitles(host)).toHaveLength(4);
});

it('says which runs wait for a person without calling them paused, and keeps their activity', async () => {
  await mount({ runs: [
    run('working', { threads: [thread('writer-1', 'Writer', { requests: [question] }), thread('rev-1', 'Reviewer')] }),
    run('paused', { status: 'paused', threads: [thread('ap-1', 'Approver', { requests: [approval()] })] }, 'watch'),
    run('stopped', { status: 'paused' }, 'watch'),
  ] });
  await toggleFilters();
  const rows = new Map<string, HTMLElement>();
  for (const name of ['Run working', 'Run paused', 'Run stopped']) {
    await choose('filterRun', name);
    rows.set(name, host.querySelector<HTMLElement>('[data-operate-run]')!);
  }
  const waiting = text('waiting', { count: 1 });
  expect(rows.get('Run working')!.textContent).toContain(waiting);
  expect(rows.get('Run working')!.textContent).not.toContain(text('status.paused'));
  const activeBadge = rows.get('Run working')!.querySelector('[data-operate-status]')!;
  expect(rows.get('Run working')!.querySelector('button:not([aria-expanded])')?.getAttribute('aria-label')).toContain(text('status.active'));
  expect(activeBadge.querySelector('[class~="motion-safe:animate-spin"]')).not.toBeNull();
  expect(rows.get('Run paused')!.textContent).toContain(text('status.paused'));
  expect(rows.get('Run paused')!.textContent).toContain(waiting);
  expect(rows.get('Run paused')!.querySelector('[data-operate-status] [class~="motion-safe:animate-spin"]')).toBeNull();
  expect(rows.get('Run stopped')!.textContent).toContain(text('status.paused'));
  expect(rows.get('Run stopped')!.textContent).not.toContain(waiting);
  expect(rows.get('Run working')!.querySelector('button:not([aria-expanded])')!.getAttribute('aria-label')).toContain(waiting);
});

it('shows a snoozed request with its return time and warns when its deadline comes first', async () => {
  const soon = humanFixture030({ id: 'soon', content: { kind: 'actionApproval', title: 'Ship it?', actionJson: '{}' },
    clock: { kind: 'available', value: { openedAtMs: String(now), observedAtMs: String(now), timeoutMs: String(30 * MINUTE), works: [] } } });
  await mount({ runs: [run('run-b', { facts: facts({ threads: [{ instanceId: 'ap-1', activity: 1, activityAtMs: now - MINUTE,
    snoozedAtActivity: 1, snoozeUntilMs: now + 2 * HOUR, snoozedForRequest: true }] }), threads: [thread('ap-1', 'Approver', { requests: [soon] })] })] });
  expect(rowTitles(host)).toEqual([]);
  await showSnoozed();
  const row = host.querySelector<HTMLElement>('[data-operate-row]')!;
  expect(row.querySelector('[data-operate-title]')!.textContent).toBe('Approver');
  expect(row.textContent).toContain(text('reason.snoozed'));
  expect(row.textContent).toContain(text('returns', { time: 'XYZ' }).split('XYZ')[0].trim());
  expect(row.textContent).toContain(text('deadlineBeforeReturn'));
  expect(row.textContent).toContain('Approver');
  await click(row.querySelector('[data-operate-open-thread]'));
  expect(workflowRunTargetSnapshot030()).toMatchObject({ instanceId: 'ap-1', requestId: soon.id });
});

it('marks a finished run as read from its single result card', async () => {
  const calls: unknown[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_update_operate_inbox') throw new Error(`Unexpected command ${command}`);
    calls.push(input);
  });
  const finished = run('run-c', { status: 'succeeded', facts: facts({ finishedAtMs: now - 10 * MINUTE }) });
  await mount({ runs: [finished] });
  const row = host.querySelector<HTMLElement>('[data-operate-row]')!;
  expect(row.querySelector(`[aria-label="${text('unread')}"]`)).not.toBeNull();
  expect(row.querySelector('.font-semibold')).not.toBeNull();
  expect(rowTitles(host)).toEqual(['Run run-c']);

  await rightClick(row);
  expect(menuItem(text('action.viewResult'))).toBeDefined();
  expect(document.querySelector('[role="menu"]')!.textContent).not.toContain(text('menu.snooze'));
  await click(menuItem(text('menu.markRead')));
  expect(calls).toEqual([{ systemStartId: finished.scope.systemStartId, snapshotId: finished.scope.snapshotId, action: { kind: 'markOpened' } }]);
});

it('searches across runs and combines system and visibility filters', async () => {
  const runs = [...fleet().slice(0, 2), run('run-e', { threads: [thread('x-1', 'Archivist')] }, 'watch')];
  await mount({ runs, hidden: ['reviewer'] });
  await click(host.querySelector('[data-tour-id="implement-search-toggle"]'));
  const input = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  await typeInto(input, 'ARCHIVIST');
  expect(rowTitles(host)).toEqual(['Archivist']);
  await typeInto(input, 'zzz');
  expect(host.textContent).toContain(text('noResultsQuery', { query: 'zzz' }));
  await press(input, 'Escape');
  expect(host.querySelector('input[type="text"]')).toBeNull();
  expect(rowTitles(host)).toEqual(['Writer', 'Archivist']);
  await toggleFilters();
  await choose('filterSystem', 'Veille');
  expect(rowTitles(host)).toEqual(['Archivist']);
  await toggleFilters();
  await click(host.querySelector('[data-tour-id="implement-search-toggle"]'));
  const scopedSearch = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  await typeInto(scopedSearch, 'zzz');
  await click(buttonByText(host, i18n.t('common.clearSearch')));
  expect(scopedSearch.value).toBe('');
  expect(rowTitles(host)).toEqual(['Archivist']);
  await press(scopedSearch, 'Escape');
  await click(buttonByText(host, text('chipSystem', { name: 'Veille' })));
  expect(rowTitles(host)).toEqual(['Writer', 'Archivist']);
  await toggleFilters();
  await click(buttonByText(host, text('showHidden')));
  await toggleFilters();
  expect(host.textContent).toContain(text('chipHidden'));
  expect(rowTitles(host)).toContain('Reviewer');
  expect(host.textContent).toContain(text('hidden'));
});

it('offers quick snooze choices, flags the ones past an approval deadline and keeps them selectable', async () => {
  const calls: { action: { kind: string; instanceId: string; untilMs: number; forRequest: boolean } }[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_update_operate_inbox') throw new Error(`Unexpected command ${command}`);
    calls.push(input as never);
  });
  const toast = spyOn(notify, 'error');
  await mount({ runs: [run('run-d', { threads: [thread('ap-1', 'Approver', { requests: [approval()] })] })] });
  expect(host.querySelector<HTMLButtonElement>('[data-operate-open-thread]')?.title).toContain(text('reason.approval'));
  await click(host.querySelector(`button[aria-label="${text('snooze')}"]`));
  const menu = document.querySelector('[role="menu"]')!;
  const hour = buttonByText(menu, text('snoozeMenu.hour'));
  expect(hour.getAttribute('title')).toContain(':');
  expect(hour.querySelectorAll('svg')).toHaveLength(2); // clock + warning
  expect(buttonByText(menu, text('snoozeMenu.custom')).querySelectorAll('svg')).toHaveLength(1);
  expect(menu.textContent).toContain(text('snoozeMenu.custom'));
  expect(menu.textContent).toContain(text('snoozeMenu.deadlineNote', { time: 'XYZ' }).split('XYZ')[0].trim());
  await click(hour);
  expect(calls).toHaveLength(1);
  expect(calls[0].action).toMatchObject({ kind: 'snooze', instanceId: 'ap-1', forRequest: true });
  expect(Math.abs(calls[0].action.untilMs - (Date.now() + HOUR))).toBeLessThan(5_000);
  expect(toast).not.toHaveBeenCalled();
  toast.mockRestore();
});

it.each(['on time', 'delayed'])('warns without blocking an hour snooze when the timer is %s', async timing => {
  jest.useFakeTimers();
  // Keep the user's clock independent of when Bun dispatches the timer callback.
  let wallTime = now;
  const clock = spyOn(Date, 'now').mockImplementation(() => wallTime);
  const warning = spyOn(notify, 'warning').mockReturnValue('warning');
  try {
    const returns: number[] = [];
    installTauriRuntimeMock(async (command, input) => {
      if (command !== 'execution_update_operate_inbox') throw new Error(`Unexpected command ${command}`);
      returns.push((input as { action: { untilMs: number } }).action.untilMs);
    });
    await mount({ runs: [run('run-d', { threads: [thread('ap-1', 'Approver', { requests: [approval(61 * MINUTE)] })] })] });
    await click(host.querySelector(`button[aria-label="${text('snooze')}"]`));
    const hour = menuItem(text('snoozeMenu.hour'));
    wallTime = now + MINUTE - 1;
    await act(async () => { jest.advanceTimersByTime(MINUTE - 1); });
    expect(hour.querySelectorAll('svg')).toHaveLength(1);
    if (timing === 'on time') {
      wallTime = now + MINUTE;
      await act(async () => { jest.advanceTimersByTime(1); });
      expect(hour.querySelectorAll('svg')).toHaveLength(2);
      expect(hour.getAttribute('title')).toContain(':');
    }
    wallTime = now + 2 * MINUTE;
    await click(hour);
    expect(returns).toEqual([now + 62 * MINUTE]);
    expect(warning).toHaveBeenCalledTimes(timing === 'delayed' ? 1 : 0);
  } finally {
    warning.mockRestore();
    clock.mockRestore();
    jest.useRealTimers();
  }
});

it('removes an expired quick choice without sending it when a suspended menu resumes', async () => {
  const calls: unknown[] = [];
  installTauriRuntimeMock(async (_command, input) => { calls.push(input); });
  const clock = spyOn(Date, 'now').mockReturnValue(now);
  const warning = spyOn(notify, 'warning').mockReturnValue('warning');
  try {
    await mount({ runs: [run('run-d', { threads: [thread('ap-1', 'Approver', { requests: [approval(36 * MINUTE)] })] })] });
    await click(host.querySelector(`button[aria-label="${text('snooze')}"]`));
    const choice = document.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]')!;
    expect(choice.textContent).toContain(text('snoozeMenu.beforeDeadline', { time: 'XYZ' }).split('XYZ')[1].trim());
    clock.mockReturnValue(now + 7 * MINUTE);
    await click(choice);
    expect(calls).toEqual([]);
    expect(warning).toHaveBeenCalledWith(text('snoozeDialog.past'));
    expect(choice.isConnected).toBe(false);
    expect(menuItem(text('snoozeMenu.hour'))).toBeDefined();
  } finally {
    warning.mockRestore();
    clock.mockRestore();
  }
});

it('prefills the local fields and saves the exact original instant when a reminder is unchanged', async () => {
  const calls: { action: { untilMs: number } }[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_update_operate_inbox') throw new Error(`Unexpected command ${command}`);
    calls.push(input as never);
  });
  const until = new Date(now + 2 * HOUR);
  until.setUTCSeconds(42, 123);
  await mount({ runs: [run('run-b', { facts: facts({ threads: [{ instanceId: 'ap-1', activity: 1, activityAtMs: now - MINUTE,
    snoozedAtActivity: 1, snoozeUntilMs: until.getTime(), snoozedForRequest: true }] }),
    threads: [thread('ap-1', 'Approver', { requests: [approval()] })] })] });
  await showSnoozed();
  await rightClick(host.querySelector<HTMLElement>('[data-operate-row]')!);
  await click(menuItem(text('menu.editSnooze')));
  await click(menuItem(text('snoozeMenu.custom')));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const pad = (value: number) => String(value).padStart(2, '0');
  expect(dialog.querySelector<HTMLInputElement>('input[type="date"]')!.value)
    .toBe(`${until.getFullYear()}-${pad(until.getMonth() + 1)}-${pad(until.getDate())}`);
  expect(dialog.querySelector<HTMLInputElement>('input[type="time"]')!.value)
    .toBe(`${pad(until.getHours())}:${pad(until.getMinutes())}`);
  await click(buttonByText(dialog, text('snooze')));
  expect(calls.map(call => call.action.untilMs)).toEqual([until.getTime()]);
});

it.each([false, true])('defaults to tomorrow and validates a new reminder (previous reminder elapsed: %s)', async (elapsed) => {
  const calls: { action: { untilMs: number } }[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_update_operate_inbox') throw new Error(`Unexpected command ${command}`);
    calls.push(input as never);
  });
  const previous = elapsed ? [{ instanceId: 'ap-1', activity: 1, activityAtMs: now - HOUR,
    snoozedAtActivity: 1, snoozeUntilMs: now - MINUTE, snoozedForRequest: true }] : [];
  await mount({ runs: [run('run-d', { facts: facts({ threads: previous }),
    threads: [thread('ap-1', 'Approver', { requests: [approval()] })] })] });
  await click(host.querySelector(`button[aria-label="${text('snooze')}"]`));
  await click(menuItem(text('snoozeMenu.custom')));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const date = dialog.querySelector<HTMLInputElement>('input[type="date"]')!;
  const time = dialog.querySelector<HTMLInputElement>('input[type="time"]')!;
  const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(9, 0, 0, 0);
  const iso = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  expect(date.value).toBe(iso(tomorrow));
  expect(time.value).toBe('09:00');
  expect(dialog.querySelector('[role="status"]')?.textContent).toContain(text('snoozeDialog.deadlineWarning', { time: 'XYZ' }).split('XYZ')[0].trim());

  const past = new Date(now - 2 * 24 * HOUR);
  await typeInto(date, iso(past));
  await click(buttonByText(dialog, text('snooze')));
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(text('snoozeDialog.past'));
  expect(dialog.querySelector('[role="status"]')).toBeNull();
  expect(calls).toEqual([]);

  await typeInto(date, iso(tomorrow));
  await click(buttonByText(dialog, text('snooze')));
  expect(calls).toHaveLength(1);
  expect(calls[0].action.untilMs).toBe(tomorrow.getTime());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('terminates only after a confirmation that names the run, and keeps the dialog open on failure', async () => {
  let receipt: unknown = { kind: 'none', requestId: 'stop' };
  const stops: unknown[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_stop') throw new Error(`Unexpected command ${command}`);
    stops.push(input);
    return receipt;
  });
  const active = run('run-a', { threads: [thread('writer-1', 'Writer', { requests: [question] })] });
  await mount({ runs: [active, run('run-c', { status: 'succeeded', facts: facts({ finishedAtMs: now - MINUTE, opened: true }) })] });
  await click(host.querySelector('[data-operate-run] button[aria-haspopup="menu"]'));
  expect(document.querySelector('[role="menu"]')!.textContent).not.toContain(text('menu.terminate'));
  await toggleFilters();
  await choose('filterRun', 'Run run-a');
  await click(host.querySelector('[data-operate-run] button[aria-haspopup="menu"]'));
  await click(menuItem(text('menu.terminate')));
  expect(stops).toEqual([]);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Articles · Run run-a');
  expect(dialog.textContent).toContain(text('terminateDialog.waiting'));
  await click(buttonByText(dialog, text('terminateDialog.confirm')));
  expect(stops).toHaveLength(1);
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(text('terminateDialog.failed'));

  receipt = { kind: 'confirmed', requestId: 'stop' };
  await click(buttonByText(document.querySelector('[role="dialog"]')!, text('terminateDialog.confirm')));
  expect(stops).toHaveLength(2);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('keeps all finished runs available in reverse chronological order', async () => {
  const finished = Array.from({ length: 7 }, (_, index) => run(`done-${index}`, { status: 'succeeded',
    facts: facts({ opened: true, finishedAtMs: now - (index + 1) * HOUR }) }));
  await mount({ runs: finished });
  expect(runTitles()).toEqual(finished.map(item => `Articles · ${item.runName}`));
});

it('says what is happening when there is nothing to list', async () => {
  await mount({ runs: [], loading: true });
  expect(host.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe(i18n.t('agsdl.run030.loading', { ns: 'agsdl' }));
  await act(async () => root!.render(<Harness runs={[]} readFailed />));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(i18n.t('agsdl.run030.readFailed', { ns: 'agsdl' }));
  expect(host.textContent).toContain(i18n.t('implement.noTasks'));
});

it('explains an empty filtered view and clears the filters from there', async () => {
  await mount({ runs: [run('run-a')], initial: { systemId: 'another-plan', showHidden: true } });
  expect(host.textContent).toContain(text('noResultsFilters'));
  expect(host.textContent).toContain(text('chipSystem', { name: 'another-plan' }));
  await click(buttonByText(host, text('clearFilters')));
  expect(host.textContent).not.toContain(text('noResultsFilters'));
  expect(runTitles()).toEqual(['Articles · Run run-a']);
});

it('removes only the chosen filter and resets combined filters from the panel', async () => {
  await mount({ runs: fleet() });
  await toggleFilters();
  await choose('filterSystem', 'Articles');
  await choose('filterRun', 'Run run-a');
  await toggleFilters();
  await click(buttonByText(host, text('filterRun')));
  expect(buttonByText(host, text('chipSystem', { name: 'Articles' }))).toBeDefined();
  expect(host.querySelector('[data-operate-run-filter]')).toBeNull();
  await toggleFilters();
  await click(host.querySelector(`button[title="${text('snoozedTasks')}"]`));
  expect(useViewFilterStore.getState().implement.status).toBe('snoozed');
  await click(buttonByText(host, text('clearFilters')));
  expect(useViewFilterStore.getState().implement.status).toBe('all');
  expect(host.querySelector<HTMLSelectElement>('select[data-operate-run-filter]')?.value).toBe('');
  await toggleFilters();
  expect(rowTitles(host)).toEqual(['Writer', 'Run run-c', 'Reviewer']);
});

it('can isolate a run from a card menu and remove the filter without opening a thread', async () => {
  await mount({ runs: fleet() });
  await rightClick(host.querySelector('[data-operate-row]')!);
  await click(menuItem(text('filterRun')));
  expect(rowTitles(host)).toEqual(['Run run-a', 'Writer', 'Reviewer']);
  expect(workflowRunTargetSnapshot030()).toBeNull();
  await click(host.querySelector(`button[title="${text('removeFilter', { filter: 'Run run-a' })}"]`));
  expect(host.querySelector('[data-operate-run]')).toBeNull();
  expect(rowTitles(host)).toEqual(['Writer', 'Run run-c', 'Reviewer']);
});

it('retries an unacknowledged resume with the same request id and keeps Stop available in pause', async () => {
  const calls: { request: { requestId: string; action: unknown } }[] = [];
  installTauriRuntimeMock(async (command, input) => {
    expect(command).toBe('execution_control030');
    calls.push(input as typeof calls[number]);
    if (calls.length === 1) throw { code: 'UNCERTAIN' };
    return { eventId: 'resume', revision: '4', effectIds: [] };
  });
  const operator = (key: string) => i18n.t(`agsdl.operator.${key}`, { ns: 'agsdl' }) as string;
  await mount({ runs: [run('paused', { status: 'paused', operatorAction: { kind: 'resumeRun', revision: '3' } })] });
  const row = host.querySelector('[data-operate-run]')!;
  expect(row.textContent).toContain(text('status.paused'));
  const openMenu = () => click(row.querySelector('button[aria-haspopup="menu"]'));
  await openMenu();
  expect(menuItem(text('menu.terminate'))).toBeDefined();
  await click(menuItem(operator('resumeRun')));
  await openMenu();
  await click(menuItem(operator('resumeRun')));
  expect(calls).toHaveLength(2);
  expect(calls[0].request.requestId).toBe(calls[1].request.requestId);
  expect(calls[0].request.action).toEqual({ kind: 'resumeRun' });
});

it('requires confirmation before deleting a finished run', async () => {
  const deletes: unknown[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command === 'architect_launch_run_systems') return [];
    expect(command).toBe('execution_delete030');
    deletes.push(input);
  });
  const finished = run('delete-me', { status: 'terminated', physicalPending: '0',
    facts: facts({ finishedAtMs: now, opened: true }) });
  await mount({ runs: [finished] });
  await click(host.querySelector('[data-operate-run] button[aria-haspopup="menu"]'));
  await click(menuItem(text('menu.deleteRun')));
  expect(deletes).toHaveLength(0);
  await click(buttonByText(document.querySelector('[role="dialog"]')!, text('deleteDialog.confirm')));
  expect(deletes).toEqual([{ scope: finished.scope }]);
});

for (const action of [{ kind: 'pauseRun' }, { kind: 'interruptWork', activationId: 'work' }] as const) {
  it(`replaces an unacknowledged ${action.kind} request after the run advances`, async () => {
    const ids: string[] = [];
    installTauriRuntimeMock(async (command, input) => {
      expect(command).toBe('execution_control030');
      const { request } = input as { request: { requestId: string; action: unknown } };
      ids.push(request.requestId);
      expect(request.action).toEqual(action);
      if (ids.length === 1) throw { code: 'UNCERTAIN' };
      return { eventId: 'operator:new', revision: '12', effectIds: [] };
    });
    const target = run(action.kind);
    await expect(controlOperateRun(target, { ...action, revision: '8' })).rejects.toEqual({ code: 'UNCERTAIN' });
    // A different client or an incoming message resumed the run/work.
    await controlOperateRun(target, { ...action, revision: '11' });
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });
}

it('keeps two runs of the same system distinct, and long names whole in their tooltip while the line truncates', async () => {
  const long = 'A very long run name that cannot fit in a narrow column and keeps going ' + 'on '.repeat(20);
  await mount({ runs: [
    run('run-a', { runName: long, threads: [thread('writer-1', 'Writer')] }),
    run('run-b', { runName: 'Short', threads: [thread('writer-2', 'Writer')] }),
  ] });
  const titles = [...host.querySelectorAll<HTMLElement>('[data-operate-title]')];
  expect(titles).toHaveLength(2);
  expect(titles[0].className).toContain('truncate');
  expect(titles[0].title).toContain(`Articles · ${long.trim()}`);
  expect(titles[1].title).toContain('Articles · Short');
});

it('renders dated server summaries and clears them when the account changes', async () => {
  const inbox = serverExample();
  inbox.reads[0].online = false;
  inbox.reads[0].snapshot.deployments[0].schedule = { nextAtMs: observed + HOUR, timeZone: 'Europe/Paris' };
  const render = (serverInbox: typeof inbox) => <OperateColumn runs={[]} filter={{}} nowMs={observed}
    loading={false} readFailed={false} setFilter={() => {}} serverInbox={serverInbox} />;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(render(inbox)));
  const deployment = host.querySelector('[data-operate-server="deployment"]');
  expect(deployment?.textContent).toContain('daily-summary · v3');
  expect(deployment?.textContent).toContain('Europe/Paris');
  expect(deployment?.textContent).toContain(text('server.offline'));
  expect(deployment?.textContent).toContain('2026');
  expect(host.textContent).toContain('Orders today: 3.');
  expect(host.textContent).toContain('Which day?');
  expect(host.querySelector('[data-operate-server] button')).toBeNull();
  inbox.reads[0].snapshot.deployments[0].schedule = { nextAtMs: observed + HOUR, timeZone: 'Unknown/Zone' };
  await act(async () => root!.render(render(inbox)));
  expect(host.textContent).toContain('UTC (Unknown/Zone)');
  expect(host.textContent).toContain('Orders today: 3.');
  await act(async () => root!.render(render({ ...inbox, current: [{ ...inbox.current[0], account_id: 'other' }] })));
  expect(host.querySelector('[data-operate-server]')).toBeNull();
  expect(host.textContent).not.toContain('Server A');
});

it('shows 08:00 Paris across both clock changes with a pending revocation and last confirmed result', async () => {
  const inbox = serverExample();
  const item = inbox.reads[0].snapshot.deployments[0];
  item.revocation = 'pending';
  inbox.reads[0].online = false;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  for (const utc of ['2026-03-28T07:00:00Z', '2026-03-29T06:00:00Z', '2026-10-24T06:00:00Z', '2026-10-25T07:00:00Z']) {
    item.schedule = { nextAtMs: Date.parse(utc), timeZone: 'Europe/Paris' };
    await act(async () => root!.render(<OperateColumn runs={[]} filter={{}} nowMs={observed}
      loading={false} readFailed={false} setFilter={() => {}} serverInbox={inbox} />));
    const detail = host.querySelector('[data-operate-server="deployment"]')?.textContent;
    const parisMorning = new Date(utc.slice(0, 10) + 'T08:00:00Z').toLocaleString(i18n.resolvedLanguage, { timeZone: 'UTC' });
    expect(detail).toContain(`${text('server.panel.lastSchedule')} ${parisMorning} (Europe/Paris)`);
    expect(detail).not.toContain(text('server.next'));
    expect(detail).toContain(text('server.pending'));
    expect(detail).toContain(text('status.succeeded'));
    expect(detail).toContain(new Date(observed).toLocaleString(i18n.resolvedLanguage));
  }
});

async function mountDeparture() {
  const inbox = serverExample();
  const read = inbox.reads[0];
  const item = read.snapshot.deployments[0];
  const calls: unknown[] = [];
  const actions: ServerActions = {
    launch: async () => { calls.push('launch'); return true; },
    launchReceipt: async () => { calls.push('launchReceipt'); return true; },
    createDaily: async (_, timing) => { calls.push(timing); return undefined; },
    scheduleReceipt: async () => { calls.push('scheduleReceipt'); return undefined; },
    resendSchedule: async row => { calls.push(row.scheduleRecovery?.requestId); return undefined; },
    revoke: async () => false, receipt: async () => false,
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = (capabilities?: string[]) => act(async () => {
    const row = selectOperateServerRows(inbox, {}, observed).find(r => r.kind === 'deployment');
    if (row && capabilities) row.launchContext = { models: ['Provider / Model'], capabilities };
    root!.render(row && <OperateServerRowView row={row} actions={actions} />);
  });
  await render();
  const button = (key: string) => buttonByText(host, text('server.' + key));
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  return { inbox, read, item, render, button, dialog, calls };
}

it('asks for one real launch, invalidates a changed plan and reads an uncertain receipt directly', async () => {
  const { render, button, dialog, calls, item } = await mountDeparture();
  await click(button('launchNow'));
  expect(dialog().textContent).toContain(text('server.consent.once'));
  expect(dialog().textContent).toContain(text('server.consent.warning'));
  expect(dialog().textContent).toContain('daily-summary · v3 · Server A');
  expect(dialog().textContent).toContain(text('server.consent.unavailable'));
  expect(dialog().textContent).not.toContain(text('server.consent.permissions'));
  await click(buttonByText(dialog(), i18n.t('agsdl.cancel', { ns: 'agsdl' })));
  expect(dialog()).toBeNull();
  await render(['models']);
  await click(button('launchNow'));
  await render(['models', 'remote_mcp']);
  expect(dialog()).toBeNull();
  await click(button('launchNow'));
  expect(dialog().textContent).toContain('Provider / Model');
  expect(dialog().textContent).not.toContain(text('server.consent.unavailable'));
  expect(dialog().textContent).toContain(text('server.consent.remote_mcp'));
  expect(calls).toEqual([]);
  const confirm = buttonByText(dialog(), text('server.launchNow'));
  await act(async () => { confirm.click(); confirm.click(); });
  expect(dialog()).toBeNull();
  expect(calls).toEqual(['launch']);
  item.launch = { operationId: 'launch-1', state: 'uncertain', unresolved: true };
  await render();
  expect(button('launchNow')).toBeUndefined();
  await click(button('launchReceipt'));
  expect(dialog()).toBeNull();
  expect(calls).toEqual(['launch', 'launchReceipt']);
});

it('confirms the selected daily time and zone, and never repeats a pending schedule', async () => {
  const { render, button, dialog, calls, item } = await mountDeparture();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  await typeInto(host.querySelector('input[type="time"]')!, '16:35');
  await click(button('daily'));
  expect(dialog().textContent).toContain(text('server.consent.daily', { time: '16:35', timeZone }));
  expect(dialog().textContent).toContain(text('server.consent.warning'));
  await click(buttonByText(dialog(), i18n.t('agsdl.cancel', { ns: 'agsdl' })));
  await click(button('daily'));
  expect(calls).toEqual([]);
  const confirm = buttonByText(dialog(), text('server.daily'));
  await act(async () => { confirm.click(); confirm.click(); });
  expect(calls).toEqual([{ timeZone, firstAtMs: expect.any(Number) }]);
  const first = new Date((calls[0] as { firstAtMs: number }).firstAtMs);
  expect([first.getHours(), first.getMinutes()]).toEqual([16, 35]);
  item.schedulePending = true;
  await render();
  expect(button('daily')).toBeUndefined();
  await click(button('checkReceipt'));
  expect(dialog()).toBeNull();
  expect(calls[1]).toBe('scheduleReceipt');
});

it('confirms the original daily time and zone before retrying and requests new consent after expiry', async () => {
  const { render, button, dialog, calls, item } = await mountDeparture();
  item.schedulePending = true;
  const original = { requestId: 'schedule-request', timeZone: 'Asia/Tokyo', firstAtMs: observed + 500, sameGrantAndRevision: true };
  item.missingSchedule = original;
  await render();
  expect(host.querySelector('input[type="time"]')).toBeNull();
  await click(button('checkReceipt'));
  await click(button('resendSchedule'));
  const start = new Date(original.firstAtMs).toLocaleString(i18n.resolvedLanguage, { timeZone: original.timeZone }) + ' (Asia/Tokyo)';
  expect(dialog().textContent).toContain(text('server.consent.resendSchedule', { start }));
  expect(dialog().textContent).toContain(text('server.consent.warning'));
  await click(buttonByText(dialog(), i18n.t('agsdl.cancel', { ns: 'agsdl' })));
  expect(calls).toEqual(['scheduleReceipt']);
  await click(button('resendSchedule'));
  const confirm = buttonByText(dialog(), text('server.resendSchedule'));
  await act(async () => { confirm.click(); confirm.click(); });
  expect(calls).toEqual(['scheduleReceipt', original.requestId]);
  await click(button('resendSchedule'));
  item.missingSchedule = { ...original, requestId: 'new-request', firstAtMs: observed };
  await render();
  expect(dialog()).toBeNull();
  expect(button('resendSchedule')).toBeUndefined();
  expect(host.textContent).toContain(text('server.replaceSchedule'));
  await typeInto(host.querySelector('input[type="time"]')!, '12:34');
  await click(button('daily'));
  expect(dialog().textContent).toContain('12:34');
  expect(dialog().textContent).toContain(text('server.replaceSchedule'));
  expect(calls).toHaveLength(2);
  item.missingSchedule.requestId = 'another-request';
  await render();
  expect(dialog()).toBeNull();
  await click(button('daily'));
  await click(buttonByText(dialog(), text('server.daily')));
  expect(calls[2]).toEqual({ firstAtMs: expect.any(Number), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
});

it('preserves the daily time during a routine refresh while blocking confirmation until the new read', async () => {
  const { render, read, button, dialog, calls } = await mountDeparture();
  await typeInto(host.querySelector('input[type="time"]')!, '09:42');
  await click(button('daily'));
  read.online = false;
  read.refreshing = true;
  await render();
  const confirm = buttonByText(dialog(), text('server.daily'));
  expect(confirm.hasAttribute('disabled')).toBe(true);
  expect(dialog().textContent).toContain('09:42');
  await act(async () => { confirm.click(); });
  expect(calls).toEqual([]);
  read.online = true;
  read.refreshing = false;
  await render();
  expect(buttonByText(dialog(), text('server.daily'))).toBe(confirm);
  expect(confirm.hasAttribute('disabled')).toBe(false);
  await click(confirm);
  expect(calls).toHaveLength(1);
  const first = new Date((calls[0] as { firstAtMs: number }).firstAtMs);
  expect([first.getHours(), first.getMinutes()]).toEqual([9, 42]);
});

it('dismisses pending consent when the mandate, grant, connectivity or account changes', async () => {
  const { render, button, dialog, calls, item, inbox, read } = await mountDeparture();
  await click(button('daily'));
  item.mandateRead.mandate.revision++;
  await render();
  expect(dialog()).toBeNull();
  await click(button('launchNow'));
  inbox.current[0].generation++;
  read.snapshot.rights.generation++;
  await render();
  expect(dialog()).toBeNull();
  await click(button('launchNow'));
  read.online = false;
  await render();
  expect(dialog()).toBeNull();
  expect(button('launchNow')).toBeUndefined();
  read.online = true;
  await render();
  await click(button('daily'));
  item.localRevocation = 'pending';
  await render();
  expect(dialog()).toBeNull();
  expect(button('daily')).toBeUndefined();
  item.localRevocation = undefined;
  await render();
  await click(button('daily'));
  inbox.current = [];
  await render();
  expect(dialog()).toBeNull();
  expect(calls).toEqual([]);
});

it('confirms relay revocation offline and only checks the receipt after a lost response', async () => {
  const inbox = serverExample();
  const read = inbox.reads[0];
  const item = read.snapshot.deployments[0];
  read.relayCanRevoke = read.relayCanReadRevocation = true;
  const calls: string[] = [];
  const actions = {
    launch: async () => false, launchReceipt: async () => false,
    createDaily: async () => undefined, scheduleReceipt: async () => undefined,
    revoke: async () => {
      calls.push('revoke');
      item.localRevocation = 'pending';
      render();
      return false;
    },
    receipt: async () => {
      calls.push('receipt');
      if (calls.length === 2) return false;
      item.localRevocation = 'applied';
      render();
      return true;
    },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  function render() {
    root!.render(<OperateColumn runs={[]} filter={{}} nowMs={observed} loading={false}
      readFailed={false} setFilter={() => {}} serverInbox={inbox} serverActions={actions} />);
  }
  const button = (label: string) => [...host.querySelectorAll('[data-operate-server="deployment"] button')]
    .find(element => element.textContent === label);
  const revoke = text('server.revoke');
  const confirm = text('server.confirmRevoke');
  const receipt = text('server.revocationReceipt');
  await act(async () => render());
  expect(host.querySelector('input[type="time"]')?.parentElement?.textContent)
    .toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
  read.online = false;
  await act(async () => render());
  expect(host.querySelector('input[type="time"]')).toBeNull();
  await click(button(revoke));
  expect(host.textContent).toContain(text('server.revokeEffect'));
  item.activeRunId = 'two';
  await act(async () => render());
  expect(button(confirm)).toBeUndefined();
  await click(button(revoke));
  expect(host.querySelector('[data-operate-server="deployment"]')?.textContent).toContain('Review');
  await click(button(i18n.t('agsdl.cancel', { ns: 'agsdl' })));
  await click(button(revoke));
  item.mandateRead.mandate.revision++;
  await act(async () => render());
  expect(button(confirm)).toBeUndefined();
  await click(button(revoke));
  expect(calls).toEqual([]);
  await click(button(confirm));
  expect(host.textContent).toContain(text('server.pending'));
  expect(host.textContent).not.toContain(text('server.revokeFailed'));
  expect(button(revoke)).toBeUndefined();
  await click(button(receipt));
  expect(host.textContent).toContain(text('server.receiptUnavailable'));
  await click(button(receipt));
  expect(calls).toEqual(['revoke', 'receipt', 'receipt']);
  expect(host.textContent).toContain(text('server.revoked'));
  expect(button(receipt)).toBeUndefined();
  expect(button(revoke)).toBeUndefined();
});

it('requires explicit server actions and withholds positive answers for incomplete prompts', async () => {
  const inbox = serverExample();
  const read = inbox.reads[0];
  const calls: unknown[] = [];
  const actions = {
    launch: async () => false, launchReceipt: async () => false,
    createDaily: async () => undefined, scheduleReceipt: async () => undefined,
    revoke: async () => false, receipt: async () => false,
    stop: async () => { calls.push('stop'); return false; },
    answer: async (_row: unknown, answer: unknown) => { calls.push(answer); return true; },
    controlReceipt: async () => { calls.push('receipt'); return true; },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = () => act(async () => root!.render(<OperateColumn runs={[]} filter={{}} nowMs={observed}
    loading={false} readFailed={false} setFilter={() => {}} serverInbox={inbox} serverActions={actions} />));
  const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-operate-server] button')]
    .find(element => element.textContent === text('server.' + key));
  await render();
  expect(button('control.send')?.disabled).toBe(true);
  await click(button('control.stop'));
  expect(calls).toEqual([]);
  await click(button('control.confirmStop'));
  await click(button('control.accept'));
  const [q, a] = read.snapshot.runs[1].requests;
  q.title = 'x'.repeat(200);
  a.title = null;
  await render();
  expect(button('control.accept')).toBeUndefined();
  expect(button('control.send')).toBeUndefined();
  await click(button('control.decline'));
  await click(button('control.refuse'));
  read.controls!.statuses.push({ operation: 'run.stop', operation_id: 'stop-0001', run_id: 'two', state: 'pending' });
  await render();
  expect(host.textContent).not.toContain(text('server.control.stopped'));
  await click(button('checkReceipt'));
  expect(calls).toEqual(['stop', { kind: 'accept' }, { kind: 'decline' }, { kind: 'refuse' }, 'receipt']);
});

it('keeps the answer being typed while the inventory is read again, without letting it leave', async () => {
  const inbox = serverExample();
  const calls: unknown[] = [];
  const actions = {
    launch: async () => false, launchReceipt: async () => false,
    createDaily: async () => undefined, scheduleReceipt: async () => undefined,
    revoke: async () => false, receipt: async () => false,
    answer: async (_row: unknown, answer: unknown) => { calls.push(answer); return true; },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = () => act(async () => root!.render(<OperateColumn runs={[]} filter={{}} nowMs={observed}
    loading={false} readFailed={false} setFilter={() => {}} serverInbox={inbox} serverActions={actions} />));
  const field = () => host.querySelector<HTMLInputElement>(`input[aria-label="${text('server.control.reply')}"]`);
  const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-operate-server] button')]
    .find(element => element.textContent === text('server.' + key));
  await render();
  const typed = field()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(typed, 'Lundi');
    typed.dispatchEvent(new Event('input', { bubbles: true }));
  });
  inbox.reads[0].online = false;
  await render();
  expect(field()).toBe(typed);
  expect(typed.value).toBe('Lundi');
  expect(button('control.send')?.disabled).toBe(true);
  expect(button('control.decline')?.disabled).toBe(true);
  inbox.reads[0].online = true;
  await render();
  await click(button('control.send'));
  expect(calls).toEqual([{ kind: 'text', text: 'Lundi' }]);
  // Another question never inherits the draft.
  inbox.reads[0].snapshot.runs[1].requests[0].title = 'Which month?';
  await render();
  expect(field()?.value).toBe('');
});

it('suspends, resumes and clears a server schedule, and only checks an unconfirmed command', async () => {
  const inbox = serverExample();
  const read = inbox.reads[0];
  read.lifecycleAvailable = ['deployment.suspend', 'deployment.resume', 'schedule.clear'];
  const item = read.snapshot.deployments[0];
  item.schedule = { nextAtMs: observed + 3600000, timeZone: 'Europe/Paris' };
  const calls: string[] = [];
  const actions = {
    launch: async () => false, launchReceipt: async () => false,
    createDaily: async () => undefined, scheduleReceipt: async () => undefined,
    revoke: async () => false, receipt: async () => false,
    changeDeployment: async (_row: unknown, action: string) => { calls.push(action); return false; },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = () => act(async () => root!.render(<OperateColumn runs={[]} filter={{}} nowMs={observed}
    loading={false} readFailed={false} setFilter={() => {}} serverInbox={inbox} serverActions={actions} />));
  const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-operate-server="deployment"] button')]
    .find(element => element.textContent === text('server.' + key));
  await render();
  expect(button('lifecycle.resume')).toBeUndefined();
  expect(button('lifecycle.suspend')?.title).toBe(text('server.lifecycle.suspendEffect'));
  await click(button('lifecycle.suspend'));
  await click(button('lifecycle.clear'));
  item.lifecycle = { operation: 'deployment.suspend', state: 'uncertain' };
  await render();
  expect(host.textContent).toContain(text('server.lifecycle.uncertain'));
  expect(host.textContent).not.toContain(text('server.suspended') + ' ·');
  expect(button('lifecycle.suspend')).toBeUndefined();
  await click(button('checkReceipt'));
  item.lifecycle = { operation: 'deployment.suspend', state: 'missing' };
  await render();
  await click(button('lifecycle.resend'));
  item.lifecycle = undefined;
  item.state = 'suspended';
  await render();
  expect(host.textContent).toContain(text('server.suspended'));
  expect(button('launchNow')).toBeUndefined();
  await click(button('lifecycle.resume'));
  expect(calls).toEqual(['deployment.suspend', 'schedule.clear', 'receipt', 'resend', 'deployment.resume']);
  read.online = false;
  await render();
  expect(button('lifecycle.resume')).toBeUndefined();
});
