import { CONTRACT, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { identifier, persistOperateJournal, type RevocationStorage } from './operateRevocationJournal';
import { scheduleKey, validScheduleReceipt, type ScheduleAttempt, type ScheduleJournal, type SchedulePort } from './operateSchedules';
import type { Binding } from './operateServerInbox';

export function persistentSchedules(storage: RevocationStorage, binding: Binding, port: SchedulePort) {
  const journal: ScheduleJournal = new Map();
  const { account_id, instance_id, origin, space_id } = binding;
  const encode = ({ actor, request }: ScheduleAttempt) => ({
    session_id: actor.session_id, device_id: actor.device_id, generation: actor.generation,
    request_id: request.request_id, body: request.body,
  });
  function decode({ session_id, device_id, generation, request_id, body }: Wire): ScheduleAttempt {
    const actor = { account_id, instance_id, origin, space_id, session_id, device_id, generation };
    const request = { contract: CONTRACT, type: 'request', operation: 'schedule.create',
      account_id, instance_id, rights_generation: generation, request_id, body };
    if (!identifier(session_id) || !identifier(device_id) || !port.contract.validateMessage(request).valid
      || !('expected_schedule_id' in body ? ['once', 'daily', 'weekly'] : ['daily']).includes(body.timing.repeat.kind)) throw new Error('invalid_schedule_entry');
    return { actor, request };
  }
  const persistence = persistOperateJournal(storage, binding, 'schedules', scope => {
    const entries = Array.from(journal.values(), entry => ({
      ...encode(entry), receipt: entry.receipt, previous: entry.previous?.map(encode),
    }));
    return JSON.stringify({ scope, entries });
  }, entries => {
    for (const row of entries) {
      const { body, receipt } = row;
      const attempt = decode(row);
      const previous: ScheduleAttempt[] | undefined = row.previous?.map(decode);
      const id = scheduleKey(binding, body.deployment_id);
      // A missing receipt never authorizes a resend on a new connection.
      const entry = { ...attempt, previous, receipt, state: receipt?.state ?? 'unverified' };
      if (journal.has(id) || previous?.some(({ request }) => request.body.deployment_id !== body.deployment_id
        || request.body.operation_id !== body.operation_id)
        || (receipt !== undefined && (!validScheduleReceipt(port, entry, receipt)
          || !['pending', 'unknown', 'applied'].includes(receipt.state)))) throw new Error('invalid_schedule_entry');
      journal.set(id, entry);
    }
  });
  return { journal, ...persistence };
}
