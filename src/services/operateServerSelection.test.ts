import { expect, it } from 'bun:test';
import { observed, serverExample } from './operateServerInbox.testSupport';
import { selectOperateServerRows } from './operateServerInbox';
import { selectedServerRow, serverTarget } from './operateServerSelection';

it('selects by authenticated deployment and confirmed revision, even for identical names in a long list', () => {
  const inbox = serverExample();
  const snapshot = inbox.reads[0].snapshot;
  const item = snapshot.deployments[0];
  const rest = Array.from({ length: 40 }, (_, i) => ({ ...item, deployment_id: 'similar-' + i }));
  snapshot.deployments = [...rest, item];
  const title = () => 'Contrôle du catalogue';
  const rows = selectOperateServerRows(inbox, {}, observed, title);
  const target = serverTarget(rows[40]);
  expect(target.kind).toBe('deployment');
  if (target.kind !== 'deployment') return;
  expect(target).toEqual({ binding: inbox.current[0], kind: 'deployment',
    deploymentId: item.deployment_id, minimumRevision: item.revision });
  expect(selectedServerRow(rows, target)).toBe(rows[40]);
  expect(selectedServerRow(rows, { ...target, minimumRevision: item.revision + 1 })).toBeUndefined();
  expect(selectedServerRow(rows.slice(0, 40), target)).toBeUndefined();
  for (const field of Object.keys(target.binding)) {
    const changed = { ...target.binding, [field]: 'other' };
    expect(selectedServerRow(rows, { ...target, binding: changed })).toBeUndefined();
  }
  expect(selectOperateServerRows(inbox, { query: 'Contrôle du catalogue' }, observed, title)).toHaveLength(41);
  expect(selectOperateServerRows(inbox, { query: item.label }, observed, title)[0].label).toBe(title());
});

it('follows a resolved question to the same readable run and clears content on access loss', () => {
  const inbox = serverExample();
  const snapshot = inbox.reads[0].snapshot;
  const run = snapshot.runs[1];
  Object.assign(run, { version: 1, startedAtMs: observed - 2_000, deploymentId: snapshot.deployments[0].deployment_id });
  const rows = () => selectOperateServerRows(inbox, {}, observed, () => 'From this library');
  const question = rows().find(row => row.kind === 'request' && row.reason === 'question')!;
  const target = serverTarget(question);
  expect(question).toMatchObject({ version: 1, label: 'From this library', startedAtMs: observed - 2_000 });
  expect(selectedServerRow(rows(), target)).toEqual(question);
  run.requests = run.requests.slice(1);
  expect(selectedServerRow(rows(), target)).toMatchObject({ kind: 'run', runId: run.id });
  snapshot.rights.permissions = ['runs.read'];
  expect(selectedServerRow(rows(), target)).toMatchObject({ label: run.label });
  expect(selectedServerRow(rows(), target)).not.toHaveProperty('deploymentId');
  snapshot.rights.permissions = [];
  expect(selectedServerRow(rows(), target)).toBeUndefined();
});
