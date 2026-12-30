import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RestartSafetySnapshot } from '../../services/restartSafety';

type Capture = { authoredSource: string };
const readCapture = mock(async (_id: string): Promise<Capture> => { throw Error('Missing run'); });
mock.module('../../services/tauriIpc', () => ({ readExecutionSnapshot030: readCapture }));
mock.module('../../services/workflowRunAccess', () => ({
  workflowRunAccessSnapshot030: () => [{
    archiveRuns: new Map([['cached', { runName: 'Release' }]]),
  }],
}));
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

const { UpdateImpactList } = await import('./UpdateImpactList');
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  readCapture.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

async function renderRuns(ids: string[]) {
  const snapshot: RestartSafetySnapshot = {
    activeAgents: [],
    activeExecutions: ids.map(id => ({ id, kind: 'execution', phase: 'running', title: null })),
    activeAgentCount: 0,
    activeWorkCount: ids.length,
    hasActiveWork: true,
  };
  await act(async () => root.render(<UpdateImpactList snapshot={snapshot} />));
}

it('shows later captures and cached titles while the first capture is pending', async () => {
  let finish!: (capture: Capture) => void;
  readCapture.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ authoredSource: '{"title":"Release"}' })
    .mockRejectedValueOnce(Error('Missing run'))
    .mockResolvedValueOnce({ authoredSource: '{"title":"Build"}' });
  await renderRuns(['slow', 'second', 'missing', 'later', 'cached']);
  const rows = Array.from(container.querySelectorAll('li'));
  expect(rows.map(row => row.querySelector<HTMLSpanElement>('span[title]')?.title)).toEqual([
    undefined, 'Release', undefined, 'Build', 'Release',
  ]);
  expect(rows.map(row => row.querySelector('code')?.title)).toEqual(['slow', 'second', 'missing', undefined, 'cached']);
  expect(readCapture.mock.calls).toEqual([['slow'], ['second'], ['missing'], ['later']]);
  await act(async () => finish({ authoredSource: '{"title":"Plan"}' }));
  expect(rows[0].textContent).toContain('Plan');
  expect(rows[0].querySelector('code')).toBeNull();
});

it('bypasses saturated IPC for cached titles and stops queued reads on unmount', async () => {
  let finish!: (capture: Capture) => void;
  const pending = new Promise<Capture>(resolve => { finish = resolve; });
  readCapture.mockReturnValueOnce(pending).mockReturnValueOnce(pending).mockReturnValueOnce(pending);
  await renderRuns(['a', 'b', 'c', 'queued', 'cached']);
  expect(container.lastElementChild?.lastElementChild?.textContent).toContain('Release');
  expect(readCapture).toHaveBeenCalledTimes(3);
  await act(async () => root.render(null));
  await act(async () => finish({ authoredSource: '{"title":"Late"}' }));
  expect(readCapture).toHaveBeenCalledTimes(3);
});
