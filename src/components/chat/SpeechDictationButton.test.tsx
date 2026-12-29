import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpeechDictationButton } from './SpeechDictationButton';

it('names each busy dictation phase in the accessible label and tooltip', () => {
  const container = document.createElement('div');
  for (const [phase, expected] of [
    ['requesting-permission', 'Requesting microphone access'],
    ['transcribing', 'Audio sent · Transcribing'],
    ['enhancing', 'Transcript received · Smart cleanup'],
  ] as const) {
    container.innerHTML = renderToStaticMarkup(
      <SpeechDictationButton
        phase={phase}
        elapsedSeconds={0}
        disabled={false}
        label="Start"
        recordingLabel="Stop"
        requestingPermissionLabel="Requesting microphone access"
        transcribingLabel="Audio sent · Transcribing"
        enhancingLabel="Transcript received · Smart cleanup"
        onToggle={() => undefined}
      />,
    );
    const button = container.querySelector('button');
    expect(button?.getAttribute('aria-label')).toBe(expected);
    expect(button?.title).toBe(expected);
    expect(button?.disabled).toBe(true);
  }
});
