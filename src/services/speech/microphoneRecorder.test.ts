import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { MicrophoneRecorder } from './microphoneRecorder';

class FakeMediaRecorder extends EventTarget {
  static isTypeSupported = mock((mimeType: string) => mimeType.startsWith('audio/webm'));
  state: RecordingState = 'inactive';
  mimeType: string;

  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    super();
    this.mimeType = options?.mimeType ?? 'audio/webm';
  }

  start(): void {
    this.state = 'recording';
  }

  stop(): void {
    this.endRecording();
  }

  endRecording(): void {
    this.state = 'inactive';
    const dataEvent = new Event('dataavailable') as BlobEvent;
    Object.defineProperty(dataEvent, 'data', {
      value: new Blob(['recording'], { type: this.mimeType }),
    });
    this.dispatchEvent(dataEvent);
    this.dispatchEvent(new Event('stop'));
  }
}

class DelayedStopMediaRecorder extends FakeMediaRecorder {
  override stop(): void {
    this.state = 'inactive';
  }
}

describe('MicrophoneRecorder', () => {
  const stopTrack = mock(() => undefined);
  const getUserMedia = mock(async () => ({
    getTracks: () => [{ stop: stopTrack }],
  }) as unknown as MediaStream);
  const originalMediaRecorder = globalThis.MediaRecorder;
  const originalAudioContext = globalThis.AudioContext;
  const originalMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    stopTrack.mockClear();
    getUserMedia.mockClear();
    FakeMediaRecorder.isTypeSupported.mockClear();
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      value: FakeMediaRecorder,
    });
    Object.defineProperty(globalThis, 'AudioContext', {
      configurable: true,
      value: class FakeAudioContext {
        async decodeAudioData(): Promise<AudioBuffer> {
          return {
            numberOfChannels: 1,
            sampleRate: 48_000,
            getChannelData: () => new Float32Array([0, 0.5, -0.5, 0]),
          } as unknown as AudioBuffer;
        }

        async close(): Promise<void> {}
      },
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      value: originalMediaRecorder,
    });
    Object.defineProperty(globalThis, 'AudioContext', {
      configurable: true,
      value: originalAudioContext,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    });
  });

  it('records supported audio and releases the microphone track after stop', async () => {
    const recorder = new MicrophoneRecorder();
    const onAutoStop = mock(() => {});
    await recorder.start(30, onAutoStop);

    const audio = await recorder.stop();

    expect(onAutoStop).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(audio.mimeType).toBe('audio/wav');
    expect(audio.pcm16MonoSampleRate).toBe(16_000);
    expect(audio.fileName).toEndWith('.wav');
    expect(audio.blob.size).toBeGreaterThan(0);
    const bytes = new Uint8Array(await audio.blob.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe('WAVE');
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('delivers one WAV on spontaneous stop without stopping the recorder again', async () => {
    const started = Promise.withResolvers<FakeMediaRecorder>();
    const nativeStop = mock(() => {});
    class ObservedRecorder extends FakeMediaRecorder {
      override start() { super.start(); started.resolve(this); }
      override stop = nativeStop;
    }
    Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: ObservedRecorder });
    const decode = spyOn(AudioContext.prototype, 'decodeAudioData');
    const recorder = new MicrophoneRecorder();
    const results: ReturnType<MicrophoneRecorder['stop']>[] = [];
    const onAutoStop = () => { results.push(recorder.stop()); };
    await recorder.start(30, onAutoStop);

    const active = await started.promise;
    active.endRecording();
    active.dispatchEvent(new Event('stop'));

    expect(results).toHaveLength(1);
    const audio = await results[0]!;
    expect(audio.mimeType).toBe('audio/wav');
    expect(decode).toHaveBeenCalledTimes(1);
    expect(nativeStop).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalledTimes(1);
    await expect(recorder.stop()).rejects.toThrow('No microphone recording is active');
  });

  it('releases the microphone before decoding and only once if decoding fails', async () => {
    const started = Promise.withResolvers<void>();
    const decoding = Promise.withResolvers<AudioBuffer>();
    Object.defineProperty(globalThis, 'AudioContext', {
      configurable: true,
      value: class {
        decodeAudioData() {
          started.resolve();
          return decoding.promise;
        }

        async close(): Promise<void> {}
      },
    });
    const recorder = new MicrophoneRecorder();
    await recorder.start(30);

    const stopping = recorder.stop();
    await started.promise;
    expect(stopTrack).toHaveBeenCalledTimes(1);

    decoding.reject(new Error('Decoding failed'));
    await expect(stopping).rejects.toThrow('Decoding failed');
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('reports unsupported environments before requesting permission', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });
    const recorder = new MicrophoneRecorder();

    await expect(recorder.start(30)).rejects.toThrow('not supported');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('reports a recorder failure before stop and releases the active microphone', async () => {
    const recorders: FakeMediaRecorder[] = [];
    class ObservedRecorder extends FakeMediaRecorder {
      override start() { super.start(); recorders.push(this); }
    }
    Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: ObservedRecorder });
    const error = mock((_error: Error) => {});
    const recorder = new MicrophoneRecorder();
    await recorder.start(30, undefined, error);
    const active = recorders[0]!;
    active.dispatchEvent(new Event('error'));
    active.dispatchEvent(new Event('stop'));
    expect(error).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    await expect(recorder.stop()).rejects.toThrow('No microphone recording is active');
  });

  it('releases a microphone permission result that arrives after cancellation', async () => {
    let resolvePermission: ((stream: MediaStream) => void) | undefined;
    const delayedGetUserMedia = mock(() => new Promise<MediaStream>((resolve) => {
      resolvePermission = resolve;
    }));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: delayedGetUserMedia },
    });
    const recorder = new MicrophoneRecorder();
    const startPromise = recorder.start(30);

    recorder.cancel();
    resolvePermission?.({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);

    await expect(startPromise).rejects.toThrow('cancelled');
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('settles stop when cancellation happens before MediaRecorder emits its stop event', async () => {
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      value: DelayedStopMediaRecorder,
    });
    const recorder = new MicrophoneRecorder();
    await recorder.start(30);

    const stopping = recorder.stop();
    recorder.cancel();
    const outcome = await Promise.race([
      stopping.then(
        () => 'resolved',
        (error: unknown) => error instanceof Error ? error.message : String(error),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);

    expect(outcome).toBe('Microphone recording cancelled.');
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });
});
