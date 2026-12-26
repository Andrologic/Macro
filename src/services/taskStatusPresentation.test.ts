import { describe, expect, it } from 'bun:test';
import { resolveRunningConversationIds } from './taskStatusPresentation';

describe('running conversations', () => {
  it('treats transient compaction phases as active conversations', () => {
    const running = resolveRunningConversationIds({}, {
      'conversation-1': { phase: 'compacting' },
      'conversation-2': { phase: 'safety_compacting' },
      'conversation-3': { phase: 'model_switch_compacting' },
      'conversation-4': { phase: 'recovering_overflow' },
      'conversation-5': { phase: 'compacted' },
      'conversation-6': { phase: 'degraded' },
      'conversation-7': { phase: 'too_large' },
    });

    expect(Array.from(running).sort()).toEqual([
      'conversation-1', 'conversation-2', 'conversation-3', 'conversation-4',
    ]);
  });

  it('keeps preparing and streaming conversations active when compaction statuses are provided', () => {
    const runningConversationIds = resolveRunningConversationIds(
      {
        'conversation-1': {
          phase: 'streaming',
          sessionId: 'session-1',
        },
        'conversation-2': {
          phase: 'preparing',
          sessionId: 'session-2',
        },
      },
      {
        'conversation-3': { phase: 'compacting' },
        'conversation-4': { phase: 'compacted' },
      }
    );

    expect(Array.from(runningConversationIds).sort()).toEqual([
      'conversation-1',
      'conversation-2',
      'conversation-3',
    ]);
  });
});
