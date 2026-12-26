import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Messages030 } from './Messages030';
import { inspectionFixture030, ready } from '../../services/agsdl/runInspection030.testSupport';
import { createMessageComposerState030 } from '../../services/agsdl/messages030';

it('preserves a newer draft when an earlier delivery resolves and reuses failed delivery IDs only for the same message', () => {
  const composer = createMessageComposerState030();
  composer.setDraft('First');
  const first = composer.begin('first');
  expect(composer.begin('first')).toBeUndefined();
  composer.setDraft('Newer');
  composer.resolve('First');
  expect(composer.state.getState()).toMatchObject({ draft: 'Newer', busy: false, error: false });
  composer.setMode('queue');
  const failed = composer.begin('newer');
  expect(failed).not.toBe(first);
  composer.reject();
  expect(composer.state.getState()).toMatchObject({ draft: 'Newer', mode: 'queue', busy: false, error: true });
  expect(composer.begin('newer')).toBe(failed);
  composer.reject();
  expect(composer.begin('changed')).not.toBe(failed);
});
it('renders consumption, queue fallback and the agent response without inventing another work', () => {
  const run = inspectionFixture030();
  const row = run.state.occurrences.kind === 'ready' ? run.state.occurrences.value[0] : undefined;
  if (!row) throw new Error('missing fixture');
  const html = renderToStaticMarkup(<Messages030 run={{ ...run, state: { ...run.state, occurrences: ready([{ ...row, activation: { ...row.activation, agent: 'worker', message: { sequence: '1', delivery: 'steer', sender: 'host', messageJson: '{"prompt":"Change the summary"}', statuses: ['sent', 'fallback', 'delivered', 'consumed'], targetActivationId: 'first' }, workText: 'Updated summary' } }]) } }} stale={false} refresh={() => {}} />);
  for (const text of ['Sent', 'Moved to queue', 'Delivered', 'Consumed', 'Change the summary', 'Updated summary']) expect(html).toContain(text);
  expect(html).not.toContain('steerPending');
});

it('states when a flow instance has no exposed messages or final text', () => {
  const run = inspectionFixture030();
  const html = renderToStaticMarkup(<Messages030 run={run} instanceId={run.state.instances[0].id} stale={false} refresh={() => {}} />);
  expect(html).toContain('No exchanges are available from the runtime for this instance.');
  expect(html).not.toContain('<textarea');
  expect(html).not.toContain('Inspect the synthetic sample');
});

it('renders available messages without a history warning or disclosure', () => {
  const run = inspectionFixture030();
  const row = run.state.occurrences.kind === 'ready' ? run.state.occurrences.value[0] : undefined;
  if (!row) throw new Error('missing fixture');
  const instanceId = run.state.instances[0].id;
  const html = renderToStaticMarkup(<Messages030 run={{ ...run, state: { ...run.state,
    occurrences: ready([{ ...row, activation: { ...row.activation, instanceId, workText: 'Updated summary' } }]),
  } }} instanceId={instanceId} conversation stale={false} refresh={() => {}} />);
  expect(html).not.toContain('Some messages may be unavailable.');
  expect(html).toContain('Updated summary');
  expect(html).not.toContain('<details');
  expect(html).not.toContain('Partial history');
});
