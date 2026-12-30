import type { Binding } from './operateServerInbox';
import type { MandatePort } from './operateMandates';
import { type LaunchJournal, validLaunchAnswer } from './operateLaunches';
import { identifier, persistOperateJournal, type RevocationStorage } from './operateRevocationJournal';
import { scheduleKey } from './operateSchedules';
import { launchReservations } from './launchJournalReservations';

export function persistentLaunches(storage: RevocationStorage, binding: Binding, port: MandatePort) {
  const journal: LaunchJournal = new Map();
  const persistence = persistOperateJournal(storage, binding, 'launches', scope => {
    const entries = Array.from(journal.values(), ({ actor, attempts }) => ({
      session_id: actor.session_id, device_id: actor.device_id, attempts,
    }));
    return JSON.stringify({ scope, entries });
  }, entries => {
    for (const { session_id, device_id, attempts } of entries) {
      if (!identifier(session_id) || !identifier(device_id) || !Array.isArray(attempts) || !attempts.length) {
        throw new Error('invalid_launch_entry');
      }
      const original = attempts[0].request;
      const actor = { ...binding, session_id, device_id, generation: original.rights_generation };
      const entry = { actor, attempts };
      const key = scheduleKey(binding, original.body.deployment_id);
      if (journal.has(key) || attempts.some(({ request, response }, index) => !port.contract.validateMessage(request).valid
          || request.account_id !== binding.account_id || request.instance_id !== binding.instance_id
          || request.body.operation_id !== original.body.operation_id
          || (index === 0 ? request.operation !== 'run.launch'
            : request.operation !== 'operation.read' || request.body.operation !== 'run.launch')
          || (response !== null && !validLaunchAnswer(port, entry, { request, response })))) {
        throw new Error('invalid_launch_entry');
      }
      journal.set(key, entry);
    }
  });
  return {
    journal,
    save: persistence.save,
    async restore() {
      await launchReservations.wait(binding);
      await persistence.restore();
    },
  };
}
