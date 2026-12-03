// Install the synthetic transport before any application store is imported.
if (import.meta.env.DEV && ['1', 'architect'].includes(import.meta.env.VITE_MACRO_DEMO ?? '')) {
  const { installDemoRuntime } = await import('./demo/install');
  await installDemoRuntime(import.meta.env.VITE_MACRO_DEMO === 'architect');
}
await import('./main');
export {};
