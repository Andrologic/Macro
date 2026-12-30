import type { Binding } from './operateServerInbox';

// A reconnect can start restoring after the first write, while the old session
// is still deciding whether to dispatch or withdraw its reservation. Wait for
// that decision and any withdrawal, never for a response from the server.
function reservations<T>(scopeOf: (target: T) => string) {
  const pending = new Map<object, { scope: string; done: Promise<void> }>();
  return {
    begin(target: T, entry: object) {
      const { promise, resolve } = Promise.withResolvers<void>();
      pending.set(entry, { scope: scopeOf(target), done: promise });
      return () => {
        pending.delete(entry);
        resolve();
      };
    },
    has(entry: object) {
      return pending.has(entry);
    },
    wait(target: T) {
      const scope = scopeOf(target);
      return Promise.all([...pending.values()].filter(write => write.scope === scope).map(write => write.done));
    },
  };
}

const bindingScope = (binding: Binding) =>
  JSON.stringify([binding.origin, binding.account_id, binding.instance_id, binding.space_id]);
export const launchReservations = reservations(bindingScope);
export const lifecycleReservations = reservations(bindingScope);
export const publicationReservations = reservations((scope: string) => scope);
