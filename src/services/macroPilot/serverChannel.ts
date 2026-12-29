import { CONTRACT, DEVICE_RIGHTS_EXTENSION, validateDeviceRights, canonicalJson, operationPolicy, sealedAssociatedData, type MacroServerContract, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { parseStoredJsonStrict } from '../../../contracts/macro-pilot/v2/strict-json.mjs';
import { PilotClientError } from './clientError';
import type { ServerDispatch, ServerIdentity, ServerTransport } from './serverTransport';

const SUITE = 'hpke-auth-x25519-hkdf-sha256-chacha20poly1305';
const REQUEST_MS = 60_000;

const record = (value: unknown): Wire | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Wire : null;

/** Authenticated exchanges of one device session. An answer from the instance
 * is only returned after HPKE authenticated its confirmed key. */
export function createServerChannel(transport: Pick<ServerTransport, 'negotiate' | 'send' | 'deviceKey' | 'seal' | 'open'>,
  context: ServerIdentity,
  contract: MacroServerContract, now: () => number) {
  let negotiated: Promise<boolean> | undefined;

  // No proof, key or message leaves before the relay announces the contract.
  function negotiate() {
    negotiated ??= transport.negotiate(context).then(data => {
      const { contracts, extensions } = record(data) ?? {};
      if (!Array.isArray(contracts)) throw new PilotClientError('invalid_response');
      if (!contracts.includes(CONTRACT)) throw new PilotClientError('extension_unavailable');
      return Array.isArray(extensions) && extensions.includes(DEVICE_RIGHTS_EXTENSION);
    }).catch(error => {
      negotiated = undefined;
      throw error;
    });
    return negotiated;
  }

  /** Clear message of the Connect plane. The caller validates the exchange. */
  async function relay(request: Wire): Promise<Wire> {
    if (operationPolicy(request)?.plane !== 'connect' || !contract.validateMessage(request).valid) throw new PilotClientError('invalid_configuration');
    await negotiate();
    const answer = record(await transport.send(context, 'messages', request));
    if (!answer) throw new PilotClientError('invalid_response');
    return answer;
  }

  async function sealed(request: Wire, binding: Wire, dispatch?: ServerDispatch): Promise<Wire> {
    dispatch?.preparing();
    if (operationPolicy(request)?.plane !== 'instance' || !contract.validateMessage(request).valid
      || request.instance_id !== binding.instance_id) throw new PilotClientError('invalid_configuration');
    const deviceKey = await transport.deviceKey(context, false);
    if (!deviceKey) throw new PilotClientError('unauthorized');
    await negotiate();
    const actor = { kind: 'session' as const, active: true, account_id: context.accountId, session_id: context.sessionId, device_id: context.deviceId };
    const instanceKey: string = binding.instance_encryption_public_key;
    const header: Wire = {
      contract: CONTRACT, type: 'sealed', direction: 'request', request_id: request.request_id,
      account_id: actor.account_id, session_id: actor.session_id, device_id: actor.device_id,
      instance_id: binding.instance_id, operation: request.operation,
      expires_at: new Date(now() + REQUEST_MS).toISOString(), suite: SUITE,
      sender_public_key: deviceKey, recipient_public_key: instanceKey,
    };
    const associatedData = (envelope: Wire) => new TextDecoder().decode(sealedAssociatedData(envelope));
    const { encapsulatedKey, ciphertext } = await transport.seal(context, {
      recipientPublicKey: instanceKey, associatedData: associatedData(header), message: canonicalJson(request),
    });
    const envelope = { ...header, encapsulated_key: encapsulatedKey, ciphertext };
    const check = (candidate: Wire, message: Wire) => contract.validateOpened(candidate, message,
      { actor, binding, deviceEncryptionPublicKey: deviceKey, now: now() }).valid;
    if (!check(envelope, request)) throw new PilotClientError('invalid_configuration');

    if (dispatch && !dispatch.eligible()) throw new PilotClientError('context_changed');
    const send = () => transport.send(context, 'deliveries', envelope, dispatch);
    const reply = record(await (dispatch ? dispatch.delegate(send) : send()));
    if (reply?.contract !== CONTRACT) throw new PilotClientError('invalid_response');
    // Nothing authenticates a refusal: never read it as an answer.
    if (reply.outcome !== 'answered') throw new PilotClientError(reply.outcome === 'refused' ? 'unavailable' : 'invalid_response');
    const answer = record(reply.message);
    if (!answer || !contract.validateMessage(answer).valid || answer.type !== 'sealed' || answer.direction !== 'response'
      || answer.request_id !== request.request_id || answer.operation !== request.operation) throw new PilotClientError('invalid_response');
    const opened = await transport.open(context, {
      senderPublicKey: instanceKey, encapsulatedKey: answer.encapsulated_key,
      associatedData: associatedData(answer), ciphertext: answer.ciphertext,
    });
    let message: Wire | null;
    try { message = record(parseStoredJsonStrict(opened)); }
    catch { throw new PilotClientError('invalid_response'); }
    if (!message || !check(answer, message)) throw new PilotClientError('invalid_response');
    return message;
  }

  // Never synthesize a sealed answer or a receipt from this observation.
  async function publishedRights(instance_id: string): Promise<Wire | null> {
    if (!negotiated || !await negotiated) return null;
    const request = { contract: CONTRACT, extension: DEVICE_RIGHTS_EXTENSION, request_id: crypto.randomUUID(), instance_id };
    const reply = await transport.send(context, 'rights', request);
    const result = validateDeviceRights(contract, request, reply, {
      account_id: context.accountId, session_id: context.sessionId, device_id: context.deviceId,
    });
    return result.valid ? result.rights : null;
  }

  return { relay, sealed, publishedRights };
}

export type ServerChannel = ReturnType<typeof createServerChannel>;
