import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import i18n from '../../i18n';
import type { DetailResult } from '../../services/operateRunDetail';
import { selectOperateServerRows } from '../../services/operateServerInbox';
import { observed, serverExample } from '../../services/operateServerInbox.testSupport';
import { serverTarget, type ServerTarget } from '../../services/operateServerSelection';
import { closeServerItem, operateSelectionSnapshot } from '../../services/operateWorkspace';
import { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { useAppStore } from '../../stores/useAppStore';
import { useMacroServerStore, type OperateServerConnection } from '../../stores/useMacroServerStore';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { OperateServerCard } from './OperateServerCard';
import OperateServerPanel from './OperateServerPanel';

const message = (key: string) => i18n.t('agsdl.inbox.server.' + key, { ns: 'agsdl' });
const before = useOperateInboxStore.getState();
let host: HTMLElement;
let root: Root;
let restoreTime: () => void;

beforeEach(() => {
  const clock = spyOn(Date, 'now').mockReturnValue(observed);
  restoreTime = () => clock.mockRestore();
  useOperateInboxStore.setState({ nowMs: observed, filter: { query: 'unrelated' } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  closeServerItem();
  useMacroServerStore.setState({ operate: null });
  useOperateInboxStore.setState(before);
  restoreTime();
});

function fixture() {
  const example = serverExample();
  const read = example.reads[0];
  const { snapshot } = read;
  const [deployment] = snapshot.deployments;
  const [completed, active] = snapshot.runs;
  const [binding] = example.current;
  read.canReadDetail = true;
  read.lifecycleAvailable = ['deployment.suspend', 'deployment.resume', 'schedule.clear'];
  Object.assign(completed, { deploymentId: deployment.deployment_id, version: 1, startedAtMs: observed - 90_000 });
  const { inbox, connect } = createOperateServerInboxStore(() => observed, null);
  const stream = connect({ binding, async syncRevocations() {}, read: async () => snapshot });
  const connection: OperateServerConnection = { inbox, stream, watch: () => () => {} };
  useMacroServerStore.setState({ operate: connection });
  inbox.setState(example);
  const update = () => act(async () => inbox.setState({ reads: [{ ...read }] }));
  const target = (kind: ServerTarget['kind']) =>
    serverTarget(selectOperateServerRows(inbox.getState(), {}, observed).find(row => row.kind === kind)!);
  const render = (address: ServerTarget) => act(async () => root.render(<OperateServerPanel target={address} />));
  const click = (label: string) => act(async () => [...host.querySelectorAll('button')]
    .find(button => button.textContent?.includes(label))!.click());
  return { snapshot, read, deployment, active, completed, stream, target, render, click, update };
}

it('opens only the linked run despite a local filter and removes its report when it disappears', async () => {
  const { snapshot, completed, stream, render, click, target, update } = fixture();
  const seen: string[] = [];
  stream.readDetail = async row => {
    seen.push(row.runId);
    return { state: 'ready', page: { observedAtMs: observed, next: null, parts: [
      { index: 0, request: null, section: 'report', text: 'Complete server report', redacted: false },
    ] } };
  };
  await render(target('deployment'));
  expect(host.querySelector('h2')?.textContent).toContain('v3');
  expect(host.textContent).not.toContain('Review');
  expect(seen).toEqual([]);
  await click('v1');
  const selection = operateSelectionSnapshot();
  if (selection.kind !== 'server') throw new Error('Missing selected server run');
  expect(selection.server).toMatchObject({ kind: 'run', runId: completed.id });
  await render(selection.server);
  expect(host.querySelector('h2')?.textContent).toContain('v1');
  expect(host.textContent).toContain(message('panel.noUsage'));
  expect(host.textContent).toContain('Complete server report');
  const stamp = (ms: number) => new Date(ms).toLocaleString(i18n.resolvedLanguage, { timeZoneName: 'short' });
  expect(host.querySelector('header')?.textContent).toContain(stamp(observed - 90_000));
  expect(host.querySelector('footer')?.textContent).toContain(stamp(observed));
  expect(seen).toEqual([completed.id]);
  snapshot.runs = snapshot.runs.slice(1);
  await update();
  expect(host.textContent).toContain(message('panel.missing'));
  expect(host.textContent).not.toContain('Complete server report');
  await click(message('panel.back'));
  expect(operateSelectionSnapshot().kind).not.toBe('server');
  expect(useOperateInboxStore.getState().filter.query).toBe('unrelated');
});

it('retains the authorized report summary on older servers without inventing timestamps or requesting details', async () => {
  const { read, completed, render, target, stream } = fixture();
  read.canReadDetail = false;
  delete completed.version;
  delete completed.startedAtMs;
  delete completed.deploymentId;
  const reader = spyOn(stream, 'readDetail');
  await render(target('run'));
  expect(host.textContent).toContain(message('reader.summary'));
  expect(host.textContent).toContain(completed.reportSummary!);
  expect(host.textContent).toContain(message('panel.noContext'));
  expect(host.textContent).not.toContain(message('panel.deployment'));
  expect(reader).not.toHaveBeenCalled();
});

it('keeps one copy of the active question above the answer, then hides it on loss of rights', async () => {
  const { snapshot, active, stream, render, target, update } = fixture();
  const [question] = active.requests;
  const pending = Promise.withResolvers<DetailResult>();
  stream.readDetail = () => pending.promise;
  await render(target('request'));
  expect(host.textContent).toContain(question.title!);
  await act(async () => pending.resolve({ state: 'ready', page: { observedAtMs: observed, next: null, parts: [
    { index: 0, section: 'prompt', text: question.title!, redacted: false, request: {
      id: question.id, kind: 'question', state: 'open', openedAtMs: observed, closedAtMs: null,
      outcome: null, threadIds: [question.threadId], withheld: false,
    } },
  ] } }));
  expect(host.textContent!.split(question.title!)).toHaveLength(2);
  expect(host.textContent!.indexOf(question.title!)).toBeLessThan(host.textContent!.indexOf(message('control.send')));
  expect(host.querySelector('input')).not.toBeNull();
  snapshot.rights.permissions = ['server.read', 'deployments.read'];
  await update();
  expect(host.querySelector('input')).toBeNull();
  expect(host.textContent).not.toContain(question.title!);
  expect(host.textContent).toContain(message('panel.missing'));
});

it('asks again before retrying a missing withdrawal offline and drops obsolete consent', async () => {
  const { deployment, render, target, read, stream, click, update } = fixture();
  read.online = false;
  read.relayCanReadRevocation = read.relayCanRevoke = true;
  deployment.localRevocation = 'pending';
  deployment.revocationRetryId = 'initial-request';
  deployment.activeRunId = 'two';
  const calls: string[] = [];
  stream.receipt = async () => { calls.push('read'); return false; };
  stream.resend = async row => { calls.push(row.revocationRetryId!); return true; };
  await render(target('deployment'));
  expect(host.textContent).toContain(message('missingRevocation'));
  await click(message('revocationReceipt'));
  await click(message('resendRevocation'));
  expect(host.textContent).toContain(message('revokeEffect'));
  expect(host.textContent).toContain('Review');
  await click(i18n.t('agsdl.cancel', { ns: 'agsdl' }));
  await click(message('resendRevocation'));
  deployment.revocationRetryId = 'next-request';
  await update();
  expect(host.textContent).not.toContain(message('confirmRevoke'));
  expect(calls).toEqual(['read']);
  await click(message('resendRevocation'));
  const confirm = [...host.querySelectorAll('button')].find(button => button.textContent === message('confirmRevoke'))!;
  await act(async () => { confirm.click(); confirm.click(); });
  expect(calls).toEqual(['read', 'next-request']);
  deployment.revocationRetryId = undefined;
  await update();
  expect(host.textContent).not.toContain(message('resendRevocation'));
  expect(host.textContent).toContain(message('revocationReceipt'));
});

it('announces the last result and only an active next departure on the selected card', async () => {
  const example = serverExample();
  const [deployment] = example.reads[0].snapshot.deployments;
  deployment.schedule = { timeZone: 'Europe/Paris', nextAtMs: observed + 600_000 };
  const opened: ServerTarget[] = [];
  const render = async () => {
    const row = selectOperateServerRows(example, {}, observed).find(item => item.kind === 'deployment')!;
    await act(async () => root.render(<OperateServerCard row={row} selected open={target => opened.push(target)} />));
    return host.querySelector<HTMLButtonElement>('button[aria-current="page"]')!;
  };
  const button = await render();
  expect(button.getAttribute('aria-label')).toContain(message('panel.lastResult'));
  expect(button.getAttribute('aria-label')).toContain(message('next'));
  expect(button.getAttribute('aria-label')).toBe(button.title);
  button.click();
  expect(opened).toMatchObject([{ kind: 'deployment', deploymentId: deployment.deployment_id }]);
  deployment.state = 'suspended';
  const paused = await render();
  expect(paused.getAttribute('aria-label')).toContain(message('suspended'));
  expect(paused.getAttribute('aria-label')).not.toContain(message('next'));
});

it('distinguishes a retained schedule from the next departure and opens settings without resuming', async () => {
  const { deployment, render, target, click, stream } = fixture();
  deployment.state = 'suspended';
  deployment.schedule = { timeZone: 'Europe/Paris', nextAtMs: observed + 600_000 };
  deployment.departureHistory = [{ firstDueAtMs: observed - 60_000, dueAtMs: observed - 60_000, reason: 'connection_reauth' }];
  const change = spyOn(stream, 'changeDeployment');
  const settings = spyOn(useAppStore.getState(), 'openSettings').mockImplementation(() => {});
  try {
    await render(target('deployment'));
    expect(host.textContent).toContain(message('panel.retained'));
    expect(host.textContent).not.toContain(message('next'));
    expect(host.textContent).toContain(message('panel.lastResult'));
    expect(host.textContent).toContain(message('panel.missed'));
    expect(host.textContent).not.toContain(message('launchNow'));
    for (const action of ['resume', 'clear']) {
      const button = [...host.querySelectorAll('button')].find(item => item.textContent === message('lifecycle.' + action));
      expect(button?.nextElementSibling?.textContent).toBe(message('lifecycle.' + action + 'Effect'));
    }
    await click(i18n.t('settings.pilot.openSettings'));
    expect(settings).toHaveBeenCalledWith('pilot');
    expect(change).not.toHaveBeenCalled();
  } finally {
    settings.mockRestore();
    change.mockRestore();
  }
});
