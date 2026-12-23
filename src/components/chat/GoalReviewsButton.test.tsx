import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as goalIpc from '../../services/ipc/conversationGoals';
import { useConversationGoalStore } from '../../stores/useConversationGoalStore';
import type { ConversationGoalAudit } from '../../types/generated/ipc';

const review = (conversationId: string, overrides: Partial<ConversationGoalAudit> = {}): ConversationGoalAudit => ({
  auditId: 'audit-1', conversationId, goalId: 'goal-1', goalRevision: 2, executorTurnId: 'turn-1', currentRunId: 'run-1',
  status: 'applied', verdict: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...overrides,
});
let list: (conversationId: string) => Promise<ConversationGoalAudit[]> = async () => [];
mock.module('../../services/ipc/conversationGoals', () => ({
  ...goalIpc, listConversationGoalAudits: (conversationId: string) => list(conversationId),
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }) }));
mock.module('../ui/DiffMergeView', () => ({ DiffMergeView: ({ modified }: { modified: string }) => <pre>{modified}</pre> }));

const { GoalReviewsButton } = await import('./GoalReviewsButton');
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('Goal reviews', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  afterEach(async () => {
    await act(async () => { root?.unmount(); await flush(); });
    container?.remove();
    root = null; container = null;
    document.body.innerHTML = '';
    list = async () => [];
    useConversationGoalStore.setState({ reviewRevisionByConversationId: {} });
  });

  const mount = async (conversationId: string, refreshKey = 1) => {
    if (!root) { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); }
    await act(async () => { root!.render(<GoalReviewsButton conversationId={conversationId} refreshKey={refreshKey} />); await flush(); });
  };
  const open = async () => { await act(async () => { container!.querySelector('button')!.click(); await flush(); }); };

  it('closes the previous conversation before showing another one', async () => {
    list = async (id) => [review(id, { goalId: `goal of ${id}` })];
    await mount('conversation-1');
    await open();
    expect(document.body.textContent).toContain('goal of conversation-1');
    await mount('conversation-2');
    expect(document.body.textContent).not.toContain('goal of conversation-1');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('opens the latest settled review and leaves the ones still running out', async () => {
    list = async (id) => [
      review(id, { auditId: 'late', createdAt: '2026-01-03T00:00:00Z', executorTurnId: 'late turn' }),
      review(id, { auditId: 'running', status: 'running', createdAt: '2026-01-04T00:00:00Z' }),
      review(id, { auditId: 'early', status: 'interrupted', executorTurnId: 'early turn' }),
    ];
    await mount('conversation-1');
    expect(container!.textContent).toContain('Goal reviews 2');
    await open();
    expect(document.body.textContent).toContain('late turn');
    const [early] = document.querySelectorAll<HTMLButtonElement>('[role="dialog"] nav button');
    expect(early?.textContent).toBe('Goal review · interrupted');
    await act(async () => { early!.click(); await flush(); });
    expect(document.body.textContent).toContain('early turn');
  });

  it('shows a review recorded after Stop without requiring a goal or reload', async () => {
    await mount('conversation-1');
    expect(container!.querySelector('button')).toBeNull();
    list = async (id) => [review(id, { status: 'failed' })];
    await act(async () => { useConversationGoalStore.getState().markReviewRecorded('conversation-1'); await flush(); });
    expect(container!.textContent).toContain('Goal reviews 1');
  });

  it('shows a read failure and recovers on retry', async () => {
    list = async () => { throw new Error('Reviews unavailable'); };
    await mount('conversation-1');
    await open();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Reviews unavailable');
    list = async (id) => [review(id, { executorTurnId: 'recovered turn' })];
    const retry = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((candidate) => candidate.textContent === 'Retry');
    await act(async () => { retry!.click(); await flush(); });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain('recovered turn');
  });
});
