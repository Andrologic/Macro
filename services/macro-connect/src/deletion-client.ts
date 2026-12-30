// Runs as the accounts service. The receipt is for its transmitter, never a log.
import { isAbsolute } from 'node:path';
import { isId } from './protocol';

const [unix, command, id, ...extra] = process.argv.slice(2);
try {
  if (!unix || !isAbsolute(unix) || command !== 'confirm-account-deletion' || !isId(id) || extra.length) {
    throw new Error('Invalid arguments');
  }
  const reply = await fetch('http://localhost/confirm-account-deletion', {
    unix, method: 'POST', body: id, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (reply.status !== 200) throw new Error('Deletion refused');
  const result = await reply.json() as { account_id: string; withdrawn_at: string; instances: unknown[] };
  if (result.account_id !== id || !Number.isFinite(Date.parse(result.withdrawn_at)) || !Array.isArray(result.instances)) {
    throw new Error('Invalid receipt');
  }
  console.log(JSON.stringify(result));
} catch {
  console.error('Account deletion not confirmed');
  process.exitCode = 1;
}
