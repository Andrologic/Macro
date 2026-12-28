import { expect, mock, test } from 'bun:test';
import { createApplicationStartup, type ApplicationStartupDependencies } from './applicationStartup';
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const dependencies = () => ({
  install: mock(() => () => undefined), checkProfile: mock(async () => undefined),
  initializeConfiguration: mock(async () => undefined), initializeLanguage: mock(async () => undefined),
  installEffects: mock(() => () => undefined),
  render: mock(() => undefined), renderRecovery: mock(() => undefined), report: mock(() => undefined),
} satisfies ApplicationStartupDependencies);
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

for (const stage of ['checkProfile', 'initializeConfiguration', 'initializeLanguage'] as const) {
  test(`stopping while ${stage} is pending prevents subsequent startup and rendering`, async () => {
    const deps = dependencies();
    const pending = deferred<undefined>();
    deps[stage] = mock(() => pending.promise);
    const app = createApplicationStartup(deps);
    const startup = app.start();
    await flush();
    const stop = app.stop();
    pending.resolve(undefined);
    await Promise.all([startup, stop]);
    expect(deps.installEffects).not.toHaveBeenCalled();
    expect(deps.render).not.toHaveBeenCalled();
    expect(deps.renderRecovery).not.toHaveBeenCalled();
    if (stage === 'checkProfile') expect(deps.initializeConfiguration).not.toHaveBeenCalled();
    if (stage === 'initializeConfiguration') expect(deps.initializeLanguage).not.toHaveBeenCalled();
  });
}
test('replacement waits for admitted work and ports survive until drainage', async () => {
  const pending = deferred<void>();
  const deps = dependencies();
  const dispose = mock(() => undefined);
  deps.install = mock(() => dispose);
  const old = createApplicationStartup(deps);
  await old.start();
  old.owner.track(pending.promise);
  const retirement = old.stop();
  expect(old.stop()).toBe(retirement);
  const nextDeps = dependencies();
  const next = createApplicationStartup(nextDeps);
  const startup = next.start(retirement);
  await flush();
  expect(dispose).not.toHaveBeenCalled();
  expect(nextDeps.install).not.toHaveBeenCalled();
  pending.resolve();
  await startup;
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(nextDeps.render).toHaveBeenCalledTimes(1);
  expect(next.start()).toBe(startup);
  await next.stop();
});

test('shows the startup error after initializing translations when profile opening fails', async () => {
  const deps = dependencies();
  const error = new Error('Synthetic profile failure');
  deps.checkProfile = mock(async () => { throw error; });
  const app = createApplicationStartup(deps);
  await app.start();
  expect(deps.initializeLanguage).toHaveBeenCalledTimes(1);
  expect(deps.renderRecovery).toHaveBeenCalledWith(error);
  expect(deps.initializeConfiguration).not.toHaveBeenCalled();
  expect(deps.render).not.toHaveBeenCalled();
  await app.stop();
});
