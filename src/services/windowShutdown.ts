import { devLogger } from '../utils/devLogger';
import { isPageShuttingDown, markPageShuttingDown } from '../utils/pageLifecycle';
import { flushDebouncedPreferenceSaves } from './preferences';

export interface ShutdownPilotRuntime {
  isStarted(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
}

let windowStateFlushHandler: (() => Promise<void>) | null = null;

export const registerWindowStateFlushHandler = (
  handler: () => Promise<void>,
): (() => void) => {
  windowStateFlushHandler = handler;
  return () => {
    if (windowStateFlushHandler === handler) {
      windowStateFlushHandler = null;
    }
  };
};

export const flushWindowStateBeforeShutdown = async (
  timeoutMs = 5_000,
): Promise<void> => {
  const handler = windowStateFlushHandler;
  await withShutdownTimeout(
    Promise.all([flushDebouncedPreferenceSaves(), handler?.()]),
    timeoutMs,
    'window state',
  );
};

const withShutdownTimeout = async <T>(
  operation: Promise<T>,
  timeoutMs: number,
  operationName: string,
): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`Timed out while saving ${operationName}.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};

export const prepareForPotentialShutdown = async (
  macroPilotRuntime: ShutdownPilotRuntime,
  timeoutMs = 5_000,
): Promise<void> => {
  await Promise.all([
    macroPilotRuntime.stop(),
    flushWindowStateBeforeShutdown(timeoutMs),
  ]);
};

let shutdownAttemptActive = false;

/** Unknown transport outcomes cannot promise that native retirement did not start. */
export const shutdownStartedAfterFailure = (error: unknown): boolean =>
  !(typeof error === 'object' && error !== null
    && 'shutdownStarted' in error && error.shutdownStarted === false);

/** Preserve the producer stop once native retirement has begun, including retries. */
export const runWithPotentialShutdown = async (
  operation: () => Promise<boolean | void>,
  releaseShutdownGate: () => void,
  macroPilotRuntime: ShutdownPilotRuntime,
  retirementStarted: () => boolean = () => false,
): Promise<boolean> => {
  if (shutdownAttemptActive) {
    releaseShutdownGate();
    throw new Error('A shutdown is already in progress.');
  }
  shutdownAttemptActive = true;
  let succeeded = false;
  let resume: (() => Promise<void>) | undefined;
  try {
    if (macroPilotRuntime.isStarted()) resume = () => macroPilotRuntime.start();
    await prepareForPotentialShutdown(macroPilotRuntime);
    succeeded = (await operation()) !== false;
    return succeeded;
  } finally {
    if (!succeeded && !retirementStarted()) {
      // start() waits for stop(), including when a flush rejects before it settles.
      releaseShutdownGate();
      try { await resume?.(); }
      finally { shutdownAttemptActive = false; }
    } else {
      shutdownAttemptActive = false;
    }
  }
};

export const markWindowCloseShutdown = (reason = 'window-close-requested'): void =>
  commitWindowShutdown(reason);

export const prepareWindowShutdown = async (
  reason: string,
  macroPilotRuntime: ShutdownPilotRuntime,
): Promise<void> => {
  await prepareForPotentialShutdown(macroPilotRuntime);
  commitWindowShutdown(reason);
};

export const commitWindowShutdown = (reason: string): void => {
  if (isPageShuttingDown()) return;
  devLogger.log(`Window shutdown requested: ${reason}`);
  markPageShuttingDown(reason);
};
