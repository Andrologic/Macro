import { isDemoBuild } from './demoMode';

// Install the synthetic transport before any application store is imported.
if (isDemoBuild) {
  const { installDemoRuntime } = await import('./demo/install');
  await installDemoRuntime();
}
await import('./main');
export {};
