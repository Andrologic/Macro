// Child of the Rust interoperability test. Only synthetic device messages
// travel over the two local pipes. No administrative HTTP endpoint.
import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { ServerAssociation } from '../../../src/services/macroPilot/serverAssociation';
import { TestRelay } from './relay';

const lines = createInterface({ input: process.stdin });
const input = lines[Symbol.asyncIterator]();
async function receive(): Promise<string> {
  const { done, value } = await input.next();
  if (done) throw new Error('test channel closed');
  return value;
}

const relay = new TestRelay();
try {
  console.log(JSON.stringify([relay.origin, relay.certificate]));
  const fragment = new URLSearchParams(await receive());
  const link = { association_id: fragment.get('association_id')!, offer_sha256: fragment.get('offer_sha256')! };
  const deviceKey = await receive();
  const device = relay.openDevice('account-local');
  const desktop = new ServerAssociation({
    link, scope: { relayOrigin: relay.origin, ...device }, contract: macroServerContract,
    async prepareConfirmation() {
      const request: Wire = {
        contract: 'macro-server-1', type: 'request', operation: 'association.confirm',
        request_id: crypto.randomUUID(), account_id: device.account_id,
        body: { ...link, operation_id: crypto.randomUUID(), device_encryption_public_key: deviceKey },
      };
      request.body.confirmation_hmac = createHmac('sha256', fragment.get('secret')!).update(associationTranscript(request)).digest('hex');
      return request;
    },
    async exchange(request) {
      if (request.operation === 'association.read') return relay.request(device.session_id, request);
      if (request.operation !== 'association.confirm') {
        // The device half of the Rust harness handles HPKE on behalf of Desktop.
        console.log(JSON.stringify(request));
        const envelope = JSON.parse(await receive());
        const answer = await relay.submit(device.session_id, envelope);
        if (answer.outcome !== 'answered') throw new Error('delivery refused');
        console.log(JSON.stringify(answer.message));
        return JSON.parse(await receive());
      }
      const response = await relay.confirm(device.session_id, request, async proof => {
        console.log(JSON.stringify(proof));
        return await receive() === 'accepted';
      });
      console.log(JSON.stringify(response));
      return response;
    },
  });
  await desktop.open();
  if (desktop.snapshot().phase !== 'review') throw new Error('offer rejected');
  await desktop.confirm();
  const state = desktop.snapshot();
  if (state.phase !== 'online') throw new Error('unexpected association state');
  console.log(state.instance);
  await receive();
} finally {
  lines.close();
  await relay.stop();
}
