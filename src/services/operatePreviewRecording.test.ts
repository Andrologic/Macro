import { afterEach, expect, it, mock } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { OperateBrowserSession } from './operateBrowserSession';
import { startPreviewRecording, type RecordingState } from './operatePreviewRecording';

const url = 'http://localhost:3000/page';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
afterEach(() => clearMocks());

it('serializes Stop with an in-flight frame and keeps the review when its dialog masks the tab', async () => {
  const calls: string[] = [];
  const first = Promise.withResolvers<void>();
  const frame = Promise.withResolvers<{ elapsedMs: number; done: boolean }>();
  mockIPC((command, value) => {
    if (command === 'operate_browser_record') {
      const action = (value as { action: string }).action;
      calls.push(action);
      if (action === 'start') {
        first.resolve();
        return frame.promise;
      }
    }
    if (command === 'operate_browser_finish_recording') {
      calls.push('finish');
      return new Uint8Array([137, 80, 78, 71]).buffer;
    }
  });
  const session = new OperateBrowserSession(undefined, true);
  const end = mock(() => undefined);
  const states: RecordingState[] = [];
  const take = startPreviewRecording(session, url, state => states.push(state), end);
  try {
    await first.promise;
    take.finish();
    take.finish();
    expect(calls).toEqual(['start']);
    frame.resolve({ elapsedMs: 200, done: false });
    await tick();
    const review = states.at(-1);
    expect(states.map(state => state.phase)).toEqual(['encoding', 'review']);
    if (review?.phase !== 'review') throw new Error('Review missing');
    expect(review.src.startsWith('blob:')).toBe(true);
    session.present(null);
    expect(calls).toEqual(['start', 'finish']);
    expect(end).not.toHaveBeenCalled();
    take.dispose();
    expect(calls).toEqual(['start', 'finish', 'discard']);
  } finally { take.dispose(); session.close(); }
});

it('cancels the encoder on navigation and never publishes a late recording', async () => {
  const encoding = Promise.withResolvers<void>();
  const result = Promise.withResolvers<ArrayBuffer>();
  const calls: string[] = [];
  mockIPC((command, value) => {
    if (command === 'operate_browser_record') {
      calls.push((value as { action: string }).action);
      return { elapsedMs: 30000, done: true };
    }
    if (command === 'operate_browser_finish_recording') {
      encoding.resolve();
      return result.promise;
    }
  });
  const session = new OperateBrowserSession(undefined, true);
  const end = mock(() => undefined);
  const update = mock((_state: RecordingState) => undefined);
  const take = startPreviewRecording(session, url, update, end);
  try {
    await encoding.promise;
    session.suspend();
    result.resolve(new ArrayBuffer(16));
    await tick();
    expect(calls).toContain('discard');
    expect(end).toHaveBeenCalledWith(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ phase: 'encoding' });
  } finally { take.dispose(); session.close(); }
});
