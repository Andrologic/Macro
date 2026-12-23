import { CONTRACT } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { identifier, persistOperateJournal, type RevocationStorage } from './operateRevocationJournal';
import { scheduleKey, validScheduleReceipt, type ScheduleJournal, type SchedulePort } from './operateSchedules';
import type { Binding } from './operateServerInbox';

export function persistentSchedules(storage: RevocationStorage, binding: Binding, port: SchedulePort) {
  const journal: ScheduleJournal = new Map();
  const { account_id, instance_id, origin, space_id } = binding;
  const persistence = persistOperateJournal(storage, binding, 'schedules', scope => {
    const entries = Array.from(journal.values(), ({ actor, request, receipt }) => ({
      session_id: actor.session_id, device_id: actor.device_id, generation: actor.generation,
      request_id: request.request_id, body: request.body, receipt,
    }));
    return JSON.stringify({ scope, entries });
  }, entries => {
    for (const { session_id, device_id, generation, request_id, body, receipt } of entries) {
      const actor = { account_id, instance_id, origin, space_id, session_id, device_id, generation };
      const request = { contract: CONTRACT, type: 'request', operation: 'schedule.create',
        account_id, instance_id, rights_generation: generation, request_id, body };
      const id = scheduleKey(binding, body.deployment_id);
      // A missing receipt never authorizes a resend on a new connection.
      const entry = { actor, request, receipt, state: receipt?.state ?? 'unverified' };
      if (!identifier(session_id) || !identifier(device_id) || journal.has(id)
        || !port.contract.validateMessage(request).valid || body.timing.repeat.kind !== 'daily'
        || (receipt !== undefined && (!validScheduleReceipt(port, entry, receipt)
          || !['pending', 'applied'].includes(receipt.state)))) throw new Error('invalid_schedule_entry');
      journal.set(id, entry);
    }
  });
  return { journal, ...persistence };
}
