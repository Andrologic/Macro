import { iso } from './protocol';
import type { Instance, Withdrawal } from './store';

const date = (time: number | null) => time === null ? null : iso(time);
/** `acknowledged_at` is the signed confirmation of the server, never assumed. */
export const dates = ({ binding, revokedAt, acknowledgedAt }: Instance) =>
  ({ instance_id: binding.instance_id, revoked_at: date(revokedAt), acknowledged_at: date(acknowledgedAt) });

export function receipt(account_id: string, { withdrawnAt, instances }: Withdrawal) {
  return { account_id, withdrawn_at: iso(withdrawnAt), instances: instances.map(dates) };
}
