import { expect, it } from 'bun:test';
import type { WorkflowRunTarget030 } from './operateWorkspace';
import type { WorkflowRunRegistration030 } from './workflowAgentTasks';
import { resolveRunTerminalTarget } from './runTerminal';

const target = (machineId?: string) => ({ machineId, scope: { systemStartId: 'run-1' } }) as WorkflowRunTarget030;
const registration = (runName: string | null, location?: unknown) => ({
  location, systemLabel: 'Desk', archiveRuns: new Map([['run-1', { runName, systemLabel: 'Desk' }]]),
}) as unknown as WorkflowRunRegistration030;

it('offers a terminal only for a retained run of this machine', () => {
  expect(resolveRunTerminalTarget(target(), [registration('Morning')])).toEqual({ systemStartId: 'run-1', label: 'Morning' });
  expect(resolveRunTerminalTarget(target(), [registration(null)])?.label).toBe('Desk');
  expect(resolveRunTerminalTarget(target(), [])).toBeNull();
  expect(resolveRunTerminalTarget(target('remote'), [registration('Morning')])).toBeNull();
  expect(resolveRunTerminalTarget(target(), [registration('Morning', { kind: 'remote', machineId: 'remote', label: 'Remote' })])).toBeNull();
});
