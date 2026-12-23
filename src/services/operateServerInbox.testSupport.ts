import rightsRead from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-rights-read.json';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import confirm from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-confirm.json';
import scenario from '../../src-tauri/tests/fixtures/macro-server/scenario.json';
import project from '../../src-tauri/tests/fixtures/macro-server/project/agsdl.json';
import type { OperateServerRead } from './operateServerInbox';

export const observed = Date.parse(active.result.observed_at);
export function serverExample(permissions = rightsRead.result.permissions) {
  const { deployment, mandate, plan_sha256 } = confirm.result.receipt.result;
  const origin = 'https://relay.example';
  const space_id = mandate.space_id;
  const { state, permissions: granted, ...identity } = rightsRead.result;
  if (state !== 'granted' || !permissions.every(permission => granted.includes(permission))) {
    throw new Error('Expected granted F3 permissions');
  }
  const rights = { ...identity, state: 'granted' as const, permissions };
  const binding = { ...identity, origin, space_id };
  const read: OperateServerRead = {
    controls: { available: ['run.stop', 'question.answer', 'approval.resolve'], statuses: [] },
    online: true, instanceCanLaunch: true, canReadLaunchReceipt: true, instanceCanSchedule: true,
    snapshot: {
      origin, space_id, rights, observedAtMs: observed, serverLabel: 'Server A',
      deployments: [{ ...deployment, state: 'active', schedule: undefined, label: project.id,
        plan_sha256, mandate_id: mandate.mandate_id, lastResult: 'succeeded',
        mandateRead: { ...active.result, departures: 'allowed', mandate: { ...mandate, state: 'active' } } }],
      runs: [
        { id: 'one', label: project.id, status: 'succeeded', reportSummary: scenario.expected.report, requests: [] },
        { id: 'two', label: 'Review', status: 'active', requests: [
          { id: 'q', threadId: 'analyst', kind: 'question', title: 'Which day?' },
          { id: 'a', threadId: 'analyst', kind: 'approval', title: 'Send report?' },
        ] },
      ],
    },
  };
  return { current: [binding], reads: [read] };
}

export function database() {
  const values = new Map<string, string>();
  return {
    values,
    async dbGetAppSetting(key: string) {
      const value_json = values.get(key);
      return value_json === undefined ? null : { key, value_json, updated_at: '' };
    },
    async dbCompareAndSwapAppSetting({ key, expectedValueJson, valueJson }: {
      key: string; expectedValueJson: string | null; valueJson: string;
    }) {
      const applied = (values.get(key) ?? null) === expectedValueJson;
      if (applied) values.set(key, valueJson);
      return { applied };
    },
  };
}
