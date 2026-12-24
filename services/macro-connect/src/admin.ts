// Local decisions of the operator, on the database file. No route does this.
// A running service reads them at its next check.
import { databasePath } from './config';
import { isId, iso } from './protocol';
import { Store } from './store';

const USAGE = 'Usage: admin.ts instances | revoke-instance <instance_id> | withdraw-account <account_id>';

const [command, id, ...rest] = process.argv.slice(2);
try {
  if (rest.length || (command === 'instances' ? id !== undefined : !['revoke-instance', 'withdraw-account'].includes(command) || !isId(id))) throw new Error(USAGE);
  const store = new Store(databasePath(process.env));
  try {
    if (command === 'instances') {
      for (const { binding, associatedAt, revokedAt } of store.instances()) {
        console.log(JSON.stringify({ instance_id: binding.instance_id, account_id: binding.account_id, machine_id: binding.machine_id,
          space_id: binding.space_id, associated_at: iso(associatedAt), revoked_at: revokedAt === null ? null : iso(revokedAt) }));
      }
    } else if (command === 'revoke-instance') {
      const revokedAt = store.revokeInstance(id, Date.now());
      if (revokedAt === null) throw new Error('Unknown instance');
      console.log(`${id} revoked at ${iso(revokedAt)}`);
    } else {
      store.withdrawAccount(id, Date.now());
      console.log(`${id} withdrawn`);
    }
  } finally { store.close(); }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Failed');
  process.exit(1);
}
