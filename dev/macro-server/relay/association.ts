// Child of the Rust interoperability test. Only synthetic device messages
// travel over the two local pipes. No administrative HTTP endpoint.
import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { ServerAssociation } from '../../../src/services/macroPilot/serverAssociation';
import { ArchitectPublication } from '../../../src/services/architectPublication';
import { withPublicationTransfer } from '../../../src/services/architectPublicationTransfer';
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
  let capabilities: Wire | undefined;
  let rights: Wire | undefined;
  async function sealed(request: Wire): Promise<Wire> {
    console.log(JSON.stringify(request));
    const envelope = JSON.parse(await receive());
    const answer = await relay.submit(device.session_id, envelope);
    if (answer.outcome !== 'answered') throw new Error('delivery refused');
    console.log(JSON.stringify(answer.message));
    return JSON.parse(await receive());
  }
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
        const reply = await sealed(request);
        if (request.operation === 'capabilities.read') capabilities = reply;
        if (request.operation === 'rights.read') rights = reply.result;
        return reply;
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
  if (!capabilities || !rights) throw new Error('missing rights');
  const archive = new Uint8Array(Buffer.from(await receive(), 'base64'));
  const settings = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, hiddenAgentIds: [], workingFolderMode: 'perExecution' }));
  const port = withPublicationTransfer({
    contract: macroServerContract, capabilities, ...device, instance_id: state.instance,
    library_id: 'library-test', space_id: state.offer.space.space_id, server: 'Test', relayOrigin: relay.origin,
    permissions: rights.permissions, rights_generation: rights.generation,
    now: Date.now, id: () => crypto.randomUUID(),
    describe: () => ({ configuration: { inputs: [{ key: 'orders', type: 'number', value: '3' }], connections: [], start_message: null },
      missing: [], requiresMessage: false, target: null }),
    async exchange(request: Wire) {
      const reply = await sealed(request);
      if (request.operation === 'publication.confirm') throw new Error('simulated lost reply');
      return reply;
    },
  }, async () => ({ archive, settings }));
  const journal = new Map();
  const publication = new ArchitectPublication(port, journal);
  const version = { blueprintId: 'daily-summary', number: 1 };
  const prepared = await publication.prepare(version, new Map());
  if (prepared.kind !== 'ready') throw new Error('plan unavailable: ' + prepared.kind);
  const approvals = prepared.review.plan.permissions.flatMap(item => item.approval_id ?? []);
  const uncertain = await publication.confirm(version, prepared.review, approvals);
  if (uncertain.kind !== 'unknown') throw new Error('lost confirmation was treated as certain');
  const activated = await new ArchitectPublication(port, journal).receipt(version);
  if (activated.kind !== 'applied') throw new Error('activation failed: ' + (activated.kind === 'rejected' ? activated.code : activated.kind));
  const request = {
    contract: 'macro-server-1', type: 'request', operation: 'mandate.read', request_id: crypto.randomUUID(),
    account_id: device.account_id, instance_id: state.instance, rights_generation: rights.generation,
    body: { deployment_id: prepared.review.plan.deployment.deployment_id },
  };
  const mandate = await sealed(request);
  if (!macroServerContract.validateExchange(request, mandate).valid || mandate.result?.departures !== 'allowed'
    || mandate.result.mandate.plan_sha256 !== prepared.review.plan_sha256
    || mandate.result.mandate.space_id !== state.offer.space.space_id) throw new Error('mandate mismatch');
  const { mandate_id, revision, deployment_id } = mandate.result.mandate;
  const operation_id = crypto.randomUUID();
  const revoke = { ...request, operation: 'mandate.revoke', request_id: crypto.randomUUID(),
    body: { operation_id, mandate_id, mandate_revision: revision, deployment_id } };
  const pending = relay.request(device.session_id, revoke);
  if (pending.result.receipt.state !== 'pending') throw new Error('premature revocation');
  console.log(state.instance);
  const receipt = () => relay.request(device.session_id, { ...request, operation: 'operation.read',
    request_id: crypto.randomUUID(), body: { operation_id, operation: 'mandate.revoke' } }).result.receipt;
  await receive();
  if (receipt().state !== 'pending') throw new Error('reading a page is not an acknowledgement');
  console.log('pending');
  await receive();
  const confirmed = receipt();
  if (confirmed.state !== 'applied' || confirmed.result.mandate_id !== mandate_id) throw new Error('unconfirmed revocation');
} finally {
  lines.close();
  await relay.stop();
}
