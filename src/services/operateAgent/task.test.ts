import { expect, it } from 'bun:test';
import { inspectionFixture030, monitorFixture030, ready } from '../agsdl/runInspection030.testSupport';
import { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { database, observed, serverExample } from '../operateServerInbox.testSupport';
import { selectOperateServerRows } from '../operateServerInbox';
import { serverTarget } from '../operateServerSelection';
import { taskHistory } from './history';
import { localTask } from './local';
import { serverTask } from './server';
import { invalidTool, readTools, taskMcp } from './task';
import { runTaskTurn } from './turn';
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

it('exposes stop only for the active run, keeps human decisions private and never advertises schedule changes', async () => {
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

it('offers local controls only for live captures, and a new launch form only for an archived version', () => {
  const fixture = inspectionFixture030();
  const run = { ...fixture, state: { ...fixture.state, stopping: false },
    capture: { ...fixture.capture, versions: { ...fixture.capture.versions, contract: 'agsdl-0.5.0' as const } } };
  const context = { label: 'Sample', version: { blueprintId: 'id', number: 2 } };
  const kinds = () => localTask(monitorFixture030(run), run.state.scope, context)?.commands?.map(c => c.kind);
  expect(kinds()).toEqual(['stop', 'pauseRun']);
  run.state.paused = true;
  expect(kinds()).toEqual(['stop', 'resumeRun']);
  run.state.verdict = 'succeeded';
  expect(kinds()).toEqual(['prepare']);
  expect(localTask(monitorFixture030(run), run.state.scope, { label: 'Sample' })?.commands).toEqual([]);
});
