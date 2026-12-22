import { terminalRenderingLifecycle } from '../services/terminalRenderingLifecycle';
import { useTerminalStore } from '../stores/useTerminalStore';

/** Releases frontend resources while leaving native sessions running. */
export function createTerminalComposition() {
  const renderer = terminalRenderingLifecycle.install();
  useTerminalStore.getState().setLifecyclePort(renderer);
  return {
    stop: () => {
      renderer.stop();
      return useTerminalStore.getState().stopRuntime();
    },
  };
}
