import { expect, test } from 'bun:test';
import { describeVersion, type PublicationPreview } from './architectPublicationTargets';

const permissions = (review: string | null) => ({
  agents: { analyst: { permissions: { rules: [{ action: 'shell', match: 'true', effect: 'allow' }, { action: 'mcp', match: 'counter/count', effect: 'allow' }] } } },
  mcpServers: {
    counter: { usage: 'unknown', transport: { type: 'local', command: ['sh', 'serve.sh'] }, packagedFiles: ['serve.sh'], requiredSecrets: [], review },
    orders: { usage: 'unknown', transport: { type: 'remote', url: 'https://orders.example.test' }, packagedFiles: [], requiredSecrets: [], review: null },
  },
}) as unknown as NonNullable<PublicationPreview['permissions']>;

test('a completion check is reviewed apart from the script of its agent', () => {
  const checked = permissions(null);
  checked.agents.analyst.completionCheck = 'true';
  expect(describeVersion({ startMessageRequired: false, permissions: checked }).scripts).toEqual([
    { component: 'agents/analyst', command: 'true' },
    { component: 'agents/analyst/completionCheck', command: 'true' },
  ]);
});

test('a local service is reviewed whole, like the scripts of an agent', () => {
  const describe = (review: string | null) => describeVersion({ startMessageRequired: false, permissions: permissions(review) }).scripts;
  const script = { component: 'agents/analyst', command: 'true' };
  const text = '["sh","serve.sh"]\n\n--- serve.sh (5 bytes)\ntrue\n';
  expect(describe(text)).toEqual([script, { component: 'mcpServers/counter', command: text }]);
  // Without its text, the plan names a digest that nothing explains, so it is refused.
  expect(describe(null)).toEqual([script]);
});

test('command review uses the assembled step and preserves every space', () => {
  const checked = permissions(null);
  const component = 'compositions/report/steps/check';
  const location = { file: 'report.json', pointer: '/steps/check' };
  const command = 'printf  "a b" ';
  const target = { type: 'shell' as const, command };
  checked.directCalls = [
    { component, location, usage: 'reachable', target },
    { component: 'compositions/unused/steps/check', location, usage: 'declaredOnly', target },
  ];
  expect(describeVersion({ startMessageRequired: false, permissions: checked }).scripts).toEqual([
    { component: 'agents/analyst', command: 'true' },
    { component, command },
  ]);
});
