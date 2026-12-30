// Local decisions of the operator, on the database file. The accounts socket only confirms deletions.
// A running service reads them at its next check.
import { databasePath } from './config';
import { isId, iso } from './protocol';
import { Store } from './store';
import { dates, receipt } from './withdrawal';

const USAGE = 'Usage: admin.ts instances | revoke-instance <instance_id> | withdraw-account <account_id> | confirm-account-deletion <account_id>';

const [command, id, ...rest] = process.argv.slice(2);
try {
  if (rest.length || (command === 'instances' ? id !== undefined : !['revoke-instance', 'withdraw-account', 'confirm-account-deletion'].includes(command) || !isId(id))) throw new Error(USAGE);
  const store = new Store(databasePath(process.env));
  try {
    if (command === 'instances') {
      for (const item of store.instances()) {
        const { account_id, machine_id, space_id } = item.binding;
        console.log(JSON.stringify({ account_id, machine_id, space_id, associated_at: iso(item.associatedAt), ...dates(item) }));
      }
    } else if (command === 'revoke-instance') {
      const revokedAt = store.revokeInstance(id, Date.now());
      if (revokedAt === null) throw new Error('Unknown instance');
      console.log(`${id} revoked at ${iso(revokedAt)}`);
    } else {
      const result = store.withdrawAccount(id, Date.now(),
        command === 'confirm-account-deletion' ? 'confirmed-deletion' : 'withdrawal');
      console.log(JSON.stringify(receipt(id, result)));
    }
  } finally { store.close(); }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Failed');
  process.exit(1);
}
