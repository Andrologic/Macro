import { expect, it, mock } from 'bun:test';
import { inspectionFixture030, monitorFixture030, ready } from '../agsdl/runInspection030.testSupport';
import { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { database, observed, serverExample } from '../operateServerInbox.testSupport';
import { selectOperateServerRows } from '../operateServerInbox';
import { serverTarget } from '../operateServerSelection';
import { taskHistory } from './history';
import { localTask } from './local';
import { serverTask } from './server';
import { invalidTool, readTools, taskMcp } from './task';
import { runTaskTurn, UnverifiedReportsError } from './turn';
import { actionTools, decision } from './actions';

function deployment() {
  const example = serverExample();
  const read = example.reads[0];
  const { snapshot } = read;
  const [item] = snapshot.deployments;
  const [first, other] = snapshot.runs;
  Object.assign(first, { deploymentId: item.deployment_id, startedAtMs: observed - 1000, version: 1 });
  Object.assign(other, { label: first.label, deploymentId: 'other' });
  read.canReadDetail = true;
  const { inbox, connect } = createOperateServerInboxStore(() => observed, null);
  const stream = connect({ binding: example.current[0], async syncRevocations() {}, read: async () => snapshot });
  const connection = { inbox, stream, watch: () => () => {} };
  inbox.setState(example);
  const rows = selectOperateServerRows(example, {}, observed);
  const address = serverTarget(rows.find(row => row.kind === 'deployment')!);
  const run = serverTarget(rows.find(row => row.kind === 'run' && row.runId === first.id)!);
  return { connection, read: () => serverTask(connection, address, observed), run, example, first, item };
}

it('reads a finished command without any remaining agent, and keeps independent launches apart', async () => {
  const run = inspectionFixture030();
  if (run.state.occurrences.kind !== 'ready') throw new Error();
  const [occurrence] = run.state.occurrences.value;
  const outputJson = JSON.stringify({ outcome: 'passed', data: { exitCode: 0, output: '50 orders' } });
  const state = { ...run.state, instances: [], physicalPending: '0', stopping: false, verdict: 'succeeded' as const,
    occurrences: ready([{ ...occurrence, activation: { ...occurrence.activation,
      callResultJson: JSON.stringify({ kind: 'completed', outputJson }) } }]) };
  const other = inspectionFixture030('second');
  const access = monitorFixture030({ ...run, state }, other);
  const task = localTask(access, state.scope)!;
  expect(task.state).toBe('succeeded');
  expect(await task.report(state.scope.systemStartId)).toEqual({ text: '50 orders', partial: false });
  expect(task.scope).not.toEqual(localTask(access, other.state.scope)?.scope);
  expect(localTask(access, { ...state.scope, snapshotId: 'other' })).toBeUndefined();
  const failed = { ...occurrence, activation: { ...occurrence.activation,
    callResultJson: JSON.stringify({ kind: 'failed', error: { code: 'CALL_FAILED', message: 'private details' } }) } };
  const failure = monitorFixture030({ ...run, state: { ...state, verdict: 'failed',
    occurrences: ready([state.occurrences.kind === 'ready' ? state.occurrences.value[0] : occurrence, failed]) } });
  expect(await localTask(failure, state.scope)?.report(state.scope.systemStartId)).toEqual({ text: 'CALL_FAILED', partial: true });
});

it('shares a deployment conversation across versions and linked runs only', async () => {
  const { connection, run, read, item, first, example } = deployment();
  const task = read()!;
  expect(task.scope).toBe(serverTask(connection, run, observed)!.scope);
  item.version++;
  expect(read()?.scope).toEqual(task.scope);
  expect(task.runs.map(r => r.id)).toEqual([first.id]);
  expect(await task.report('two')).toBeUndefined();
  const permissions = example.reads[0].snapshot.rights.permissions;
  example.reads[0].snapshot.rights.permissions = permissions.filter(p => p !== 'runs.read');
  expect(read()?.scope).not.toEqual(task.scope);
  expect(read()?.runs).toEqual([]);
});

it('paginates the report without revealing an answer and discards a late page on revocation', async () => {
  const { connection, read, first } = deployment();
  const next = { content_sha256: 'x', part: 0, offset: 2 };
  const part = { index: 0, request: null, section: 'report' as const, text: '50', redacted: false };
  connection.stream.readDetail = async (_, cursor) => ({ state: 'ready', page: {
    observedAtMs: observed, next: cursor ? null : next, parts: cursor
      ? [{ ...part, text: ' orders' }, { ...part, index: 1, section: 'answer', text: 'private' }] : [part],
  } });
  expect(await read()!.report(first.id)).toEqual({ text: '50 orders', partial: false });
  const pending = read()!.report(first.id);
  connection.inbox.setState({ current: [] });
  expect(await pending).toBeUndefined();
});

it('binds only the task MCP tools to a turn and refuses foreign ids or extra arguments', async () => {
  const { read, first } = deployment();
  const scope = read()!.scope;
  const signal = new AbortController().signal;
  const mcp = taskMcp(readTools(), read, scope, signal);
  expect(await mcp.onToolCall('terminal_run', {})).toEqual(invalidTool);
  expect(await mcp.onToolCall('mcp__macro_operate__read_report', { run_id: 'two' })).toEqual(invalidTool);
  expect(await mcp.onToolCall('mcp__macro_operate__list_runs', { space_id: 'other' })).toEqual(invalidTool);
  const turn = await runTaskTurn({ read, scope, signal, question: 'Latest run?', turns: [], token() {} },
    async () => ({ providerId: 'test', providerType: 'test', modelId: 'test', baseUrl: '' }),
    async options => {
      expect(options.allowedToolIds).toEqual(mcp.allowedToolIds);
      const result = await options.onToolCall!('mcp__macro_operate__list_runs', {});
      expect(result).toMatchObject({ kind: 'result' });
      if (!result || typeof result === 'string') throw new Error();
      expect(JSON.parse(result.result).runs.map((r: { id: string }) => r.id)).toEqual([first.id]);
      options.onComplete({ visibleContent: 'One run.', toolTraces: [] });
    });
  expect(turn.answer).toBe('One run.');
});

it('provides the same local date and offset for each run in the inventory and the report', async () => {
  const task = deployment().read()!;
  const [run] = task.runs;
  task.report = async () => ({ text: 'sample', partial: false });
  const mcp = taskMcp(readTools(), () => task, task.scope, new AbortController().signal);
  for (const month of [0, 6]) {
    run.startedAtMs = new Date(2026, month, 5, 0, 3, 10, 123).getTime();
    const list = await mcp.onToolCall('mcp__macro_operate__list_runs', {});
    const detail = await mcp.onToolCall('mcp__macro_operate__read_report', { run_id: run.id });
    if (list.kind !== 'result' || detail.kind !== 'result') throw new Error();
    const { startedAtLocal, startedAtMs } = JSON.parse(detail.result);
    expect(startedAtLocal).toStartWith(`2026-0${month + 1}-05T00:03:10.123`);
    expect(Date.parse(startedAtLocal)).toBe(run.startedAtMs);
    expect(JSON.parse(list.result).runs[0]).toMatchObject({ startedAtLocal, startedAtMs });
  }
});

it('requires successful reads of both latest reports in this turn before showing a comparison', async () => {
  const task = deployment().read()!;
  task.runs = ['latest', 'prior', 'older'].map(id => ({ ...task.runs[0], id }));
  task.report = async id => ({ text: id, partial: false });
  const question = 'Après reconnexion, appelle maintenant list_runs puis read_report pour chacun des deux derniers passages.';
  const input = {
    question, read: () => task, scope: task.scope, signal: new AbortController().signal,
    turns: [{ question, answer: 'A prior comparison.' }], token() { throw new Error('premature output'); },
  };
  const model = async () => ({ providerId: 'test', providerType: 'test', modelId: 'test', baseUrl: '' });
  const compare = (ids: string[], prompt = question) => runTaskTurn({ ...input, question: prompt }, model, async options => {
    expect(options.guidedToolRetry?.requiredToolNames).toEqual(['mcp__macro_operate__list_runs']);
    expect(options.messages.map(message => message.role)).toEqual(['system', 'user']);
    options.onToken('Unverified answer');
    for (const id of ids) {
      if (id === 'list') await options.onToolCall!('mcp__macro_operate__list_runs', {});
      else await options.onToolCall!('mcp__macro_operate__read_report', { run_id: id });
    }
    options.onComplete({ visibleContent: 'Comparison', toolTraces: [] });
  });
  expect((await compare(['list', 'prior', 'latest'], 'Compare the two latest reports.')).answer).toBe('Comparison');
  for (const calls of [[], ['list'], ['list', 'latest', 'latest'], ['list', 'prior', 'older'], ['prior', 'latest']]) {
    await expect(compare(calls)).rejects.toThrow(UnverifiedReportsError);
  }
  task.report = async () => undefined;
  await expect(compare(['list', 'latest', 'prior'], 'Compare les deux derniers rapports.')).rejects.toThrow(UnverifiedReportsError);
  task.runs = task.runs.slice(0, 1);
  await expect(runTaskTurn(input, async () => { throw new Error('unnecessary inference'); })).rejects.toThrow(UnverifiedReportsError);
  await runTaskTurn({ ...input, question: 'How do I compare the last two reports?' }, model, async options => {
    expect(options.guidedToolRetry).toBeUndefined();
    expect(options.messages[2].content).toBe(input.turns[0].answer);
    options.onComplete({ visibleContent: 'Instructions', toolTraces: [] });
  });
});

it('keeps drafts and visible turns after reopening, rejects conflicting writers', async () => {
  const db = database();
  const a = taskHistory(db, 'a'), b = taskHistory(db, 'a');
  const data = { turns: [{ question: 'Count?', answer: '50' }], draft: 'Compare' };
  await a.read();
  await a.save({ turns: [], draft: '' });
  expect(db.values.size).toBe(0);
  await b.read();
  await a.save(data);
  await expect(b.save({ turns: [], draft: 'other' })).rejects.toThrow('conflict');
  expect(await taskHistory(db, 'a').read()).toEqual(data);
  expect(await taskHistory(db, 'b').read()).toEqual({ turns: [], draft: '' });
});

it('restricts proposals to the current plan and invalidates a decision on a version, grant, capability or session change', async () => {
  for (const change of ['decline', 'version', 'mandate', 'context', 'session', 'offline', 'target']) {
    const { read, example, item, connection } = deployment();
    let sent = 0;
    connection.stream.launch = async () => { sent++; return true; };
    const task = read()!;
    const launch = task.commands!.find(c => c.kind === 'launch')!;
    const decide = decision(() => change === 'target' ? undefined : read(), task.scope, launch);
    if (change === 'version') item.version++;
    if (change === 'mandate') item.mandateRead.mandate.revision++;
    if (change === 'context') item.launchContext = { models: ['other'], capabilities: ['private_files'] };
    if (change === 'session') example.current[0].generation++;
    if (change === 'offline') example.reads[0].online = false;
    expect(await decide(change !== 'decline')).toBe(change === 'decline' ? 'declined' : 'changed');
    expect(await decide(true)).toBe('changed');
    expect(sent).toBe(0);
  }
});

it('scopes stop to the active run, protects human decisions and keeps legacy schedules read-only', async () => {
  const { read, example, item, connection } = deployment();
  const source = example.reads[0];
  const active = source.snapshot.runs[1];
  Object.assign(active, { deploymentId: item.deployment_id });
  item.activeRunId = active.id;
  item.schedule = { nextAtMs: observed + 60000, timeZone: 'UTC' };
  source.lifecycleAvailable = ['deployment.suspend', 'deployment.resume', 'schedule.clear'];
  const task = read()!;
  const tools = actionTools(task, () => { throw new Error('unexpected approval'); });
  expect(tools.map(t => t.definition.name).sort()).toEqual(['propose_revoke', 'propose_stop', 'propose_suspend']);
  const mcp = taskMcp(tools, read, task.scope, new AbortController().signal);
  expect(await mcp.onToolCall('mcp__macro_operate__answer', { request_id: 'a', accept: true })).toEqual(invalidTool);
  const stop = task.commands!.find(c => c.kind === 'stop')!;
  let stopped: string | undefined;
  connection.stream.stop = async row => { stopped = row.runId; return true; };
  expect(await decision(read, task.scope, stop)(true)).toBe('confirmed');
  expect(stopped).toBe(active.id);
  item.state = 'suspended';
  expect(read()?.commands?.map(c => c.kind)).toContain('resume');
  item.activeRunId = undefined;
  expect(await decision(read, task.scope, stop)(true)).toBe('changed');
});

it('does not equate an accepted but pending mandate withdrawal with its application', async () => {
  const { read, item, connection } = deployment();
  connection.stream.revoke = async () => { item.localRevocation = 'pending'; return true; };
  const task = read()!;
  const revoke = task.commands!.find(c => c.kind === 'revoke')!;
  expect(await decision(read, task.scope, revoke)(true)).toBe('unconfirmed');
  expect(read()?.commands?.some(c => c.kind === 'launch')).toBe(false);
});

it('dispatches only confirmed controls for the observed local capture and prepares only an archived version', async () => {
  const fixture = inspectionFixture030();
  const run = { ...fixture, state: { ...fixture.state, stopping: false },
    capture: { ...fixture.capture, versions: { ...fixture.capture.versions, contract: 'agsdl-0.5.0' as const } } };
  const controls = { stop: mock(async () => {}), control: mock(async () => {}), prepare: mock(() => 'prepared' as const) };
  const context = { label: 'Sample', version: { blueprintId: 'id', number: 2 }, conversationId: 'chat', controls };
  const read = () => localTask(monitorFixture030(run), run.state.scope, context)!;
  const kinds = () => read().commands?.map(c => c.kind);
  expect(kinds()).toEqual(['stop', 'pauseRun']);
  const { scope, commands } = read();
  const target = { scope: run.state.scope, conversationId: 'chat' };
  const pause = commands!.find(c => c.kind === 'pauseRun')!;
  expect(controls.control).not.toHaveBeenCalled();
  expect(await decision(read, scope, pause)(true)).toBe('confirmed');
  expect(controls.control).toHaveBeenCalledWith(target, { kind: 'pauseRun', revision: run.state.revision });
  run.state.paused = true;
  expect(kinds()).toEqual(['stop', 'resumeRun']);
  expect(await decision(read, scope, pause)(true)).toBe('changed');
  expect(controls.control).toHaveBeenCalledTimes(1);
  expect(await decision(read, scope, read().commands!.find(c => c.kind === 'stop')!)(true)).toBe('confirmed');
  expect(controls.stop).toHaveBeenCalledWith(target);
  run.state.verdict = 'succeeded';
  expect(kinds()).toEqual(['prepare']);
  expect(await decision(read, scope, read().commands![0])(true)).toBe('prepared');
  expect(controls.prepare).toHaveBeenCalledWith(context.version);
  expect(localTask(monitorFixture030(run), run.state.scope, { label: 'Sample', controls })?.commands).toEqual([]);
});

it('previews a weekly replacement in the task chat, rechecks its target and consumes human consent once', async () => {
  const { read, example, item, connection } = deployment();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  item.scheduleGuarded = true;
  item.schedule = { scheduleId: 'schedule-original', nextAtMs: observed + 60000, timeZone: zone, repeat: { kind: 'daily' } };
  example.reads[0].lifecycleAvailable = ['schedule.clear'];
  const initial = read()!;
  const args = { time_zone: zone, time: '09:00', repeat: 'weekly', weekdays: [0, 1, 2, 3, 4, 5] };
  let sent = 0;
  connection.stream.setSchedule = async (target, timing) => {
    sent++;
    expect(target.schedule?.scheduleId).toBe('schedule-original');
    expect(timing.repeat).toEqual({ kind: 'weekly', weekdays: args.weekdays });
    return { scheduleId: 'schedule-new', nextAtMs: timing.firstAtMs, timeZone: zone };
  };
  const propose = () => runTaskTurn({ read, scope: initial.scope, question: 'Décale à 9 h sauf le dimanche',
    turns: [], signal: new AbortController().signal, token() {}, allowProposals: true },
  async () => ({ providerId: 'test', providerType: 'test', modelId: 'test', baseUrl: '' }),
  async options => {
    const call = (name: string, input = {}) => options.onToolCall!('mcp__macro_operate__' + name, input);
    const status = await call('task_status');
    if (!status || typeof status === 'string') throw new Error();
    expect(JSON.parse(status.result).schedule).toMatchObject({ time_zone: zone, departure: 'next', repeat: { kind: 'daily' } });
    expect(status.result).not.toContain('schedule-original');
    expect(await call('propose_schedule', args)).toEqual(invalidTool);
    expect(await call('propose_reschedule', { ...args, accept: true })).toEqual(invalidTool);
    expect(await call('propose_reschedule', args)).toMatchObject({ kind: 'interrupt' });
    expect(await call('propose_clear_schedule')).toEqual(invalidTool);
    options.onComplete({ visibleContent: 'ignored', toolTraces: [] });
  });
  const first = (await propose()).proposal!;
  expect(first.kind).toBe('reschedule');
  expect(first.previous?.repeat?.kind).toBe('daily');
  expect(new Date(first.timing!.firstAtMs).getHours()).toBe(9);
  expect(await decision(read, initial.scope, first)(false)).toBe('declined');
  const stale = decision(read, initial.scope, (await propose()).proposal!);
  item.schedule.scheduleId = 'other-schedule';
  expect(await stale(true)).toBe('changed');
  item.schedule.scheduleId = 'schedule-original';
  const confirm = decision(read, initial.scope, (await propose()).proposal!);
  expect(sent).toBe(0);
  expect(await confirm(true)).toBe('confirmed');
  expect(await confirm(true)).toBe('changed');
  expect(sent).toBe(1);
});

it('offers only guarded creation and keeps a one-shot distinct from recurrence', async () => {
  const { read, item } = deployment();
  expect(read()?.commands?.some(c => c.kind === 'schedule')).toBe(false);
  item.scheduleGuarded = true;
  const task = read()!;
  const tools = actionTools(task, () => {});
  const mcp = taskMcp(tools, read, task.scope, new AbortController().signal);
  const local = { time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, time: '08:00' };
  const schedule = (args: object) => mcp.onToolCall('mcp__macro_operate__propose_schedule', { ...local, ...args });
  for (const bad of [{}, { repeat: 'weekly' }, { repeat: 'once' }, { repeat: 'once', date: '2040-02-31' },
    { repeat: 'daily', date: '2040-01-02' }, { repeat: 'weekly', weekdays: [1, 1] }, { repeat: 'monthly' },
    { repeat: 'once', date: '2040-01-02', time_zone: '+09:00' }]) expect(await schedule(bad)).toEqual(invalidTool);
  expect(await schedule({ repeat: 'once', date: '2040-01-02' })).toMatchObject({ kind: 'interrupt' });
});
