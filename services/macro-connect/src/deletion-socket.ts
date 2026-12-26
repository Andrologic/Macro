// A separate Linux socket, never mounted on the public listener. Its group is
// the deletion authority. Only the relay may replace the socket in this directory.
import { chmodSync, chownSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { isId } from './protocol';
import type { Store } from './store';
import { receipt } from './withdrawal';

async function removeStaleSocket(path: string) {
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (!prior) return;
  if (!prior.isSocket() || prior.uid !== process.getuid!()) throw new Error('Unexpected socket owner or type');
  // A crash leaves a socket on disk. Never replace another running listener.
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    probe.once('connect', () => { probe.destroy(); reject(new Error('Socket in use')); });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      // Bun 1.3 reports ENOENT for a stale socket even when its inode remains.
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve();
      else reject(error);
    });
  });
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current) return;
  if (current.ino !== prior.ino || current.dev !== prior.dev) throw new Error('Socket changed');
  unlinkSync(path);
}

export async function serveDeletions(path: string, store: Store) {
  const directory = lstatSync(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid!() || (directory.mode & 0o027)) {
    throw new Error('Unsafe deletion socket directory');
  }
  await removeStaleSocket(path);
  const listener = Bun.serve({
    unix: path, development: false, maxRequestBodySize: 128,
    async fetch(request) {
      if (request.method !== 'POST' || request.url !== 'http://localhost/confirm-account-deletion') {
        return new Response(null, { status: 404 });
      }
      try {
        const id = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await request.arrayBuffer());
        if (!isId(id)) return new Response(null, { status: 400 });
        const result = store.withdrawAccount(id, Date.now(), 'confirmed-deletion');
        return Response.json(receipt(id, result), { headers: { 'cache-control': 'no-store' } });
      } catch {
        return new Response(null, { status: 503 });
      }
    },
  });
  try {
    chownSync(path, directory.uid, directory.gid);
    chmodSync(path, 0o660);
    return listener;
  } catch (error) {
    await listener.stop(true);
    throw error;
  }
}
