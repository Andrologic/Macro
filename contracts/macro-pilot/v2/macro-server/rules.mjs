/** Règles portables de macro-server-1. Aucun accès réseau, fichier ou API Node.
 * Les contextes viennent d'un état vérifié par l'appelant, jamais du message. */
export const CONTRACT = 'macro-server-1';
export const LIMITS = Object.freeze({
  messageBytes: 184320, sealedBytes: 262144, chunkBytes: 98304,
  offerMs: 15 * 60_000, capabilitiesMs: 5 * 60_000, mandateMs: 24 * 60 * 60_000,
  scheduleEndMs: Date.UTC(262_142, 11, 31, 23, 59, 59, 999),
});

const policy = (plane, permission, capability, principal = 'session') => Object.freeze({ plane, permission, capability, principal });
const PUBLICATION = 'macro-server-publication-1';
const MANDATES = 'macro-server-mandates-1';
const SCHEDULES = 'macro-server-schedules-1';
const LIFECYCLE = 'macro-server-lifecycle-1';
const LAUNCH = 'macro-server-launch-1';
const CONNECTIONS = 'macro-server-connections-1';
const INVENTORY = 'macro-server-inventory-1';
const DETAILS = 'macro-server-details-1';
const STOP = 'macro-server-stop-1';
const DECISIONS = 'macro-server-decisions-1';
const PROVIDERS = 'macro-server-providers-1';
/** HTTP n'est admis que vers la machine du serveur, par une adresse IP littérale canonique. */
const clearLoopback = destination => {
  const port = /^http:\/\/(?:127(?:\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])){3}|\[::1\])(?::([1-9]\d{0,4}))?(?:\/|$)/.exec(destination);
  return port !== null && Number(port[1] ?? 80) <= 65_535;
};
/** Capacités réservées à un espace personnel. */
const PERSONAL = [SCHEDULES, LIFECYCLE, LAUNCH, INVENTORY, DETAILS, STOP, DECISIONS, PROVIDERS, CONNECTIONS];
/** connect : lisible par le relais. instance : contenu scellé de bout en bout. */
export const OPERATIONS = Object.freeze({
  'association.read': policy('connect', null, null),
  'association.confirm': policy('connect', null, null),
  'capabilities.read': policy('instance', 'server.read', null),
  'rights.read': policy('instance', null, 'macro-server-rights-1'),
  'rights.set': policy('instance', 'devices.manage', 'macro-server-rights-1'),
  'rights.publish': policy('connect', null, 'macro-server-rights-1', 'instance'),
  'publication.begin': policy('instance', 'deployments.publish', PUBLICATION),
  'publication.chunk': policy('instance', 'deployments.publish', PUBLICATION),
  'publication.status': policy('instance', 'deployments.publish', PUBLICATION),
  'publication.prepare': policy('instance', 'deployments.publish', PUBLICATION),
  'publication.confirm': policy('instance', 'deployments.activate', PUBLICATION),
  'publication.abort': policy('instance', 'deployments.publish', PUBLICATION),
  'mandate.read': policy('instance', 'deployments.read', MANDATES),
  'mandate.revoke': policy('connect', 'mandates.revoke', MANDATES),
  'mandate.sync': policy('connect', null, MANDATES, 'instance'),
  'mandate.validate': policy('connect', null, MANDATES, 'instance'),
  'connections.read': policy('instance', 'connections.manage', CONNECTIONS),
  'connections.add': policy('instance', 'connections.manage', CONNECTIONS),
  'connections.authorize': policy('instance', 'connections.manage', CONNECTIONS),
  'connections.renew': policy('instance', 'connections.manage', CONNECTIONS),
  'connections.revoke': policy('instance', 'connections.manage', CONNECTIONS),
  'schedule.create': policy('instance', 'schedules.manage', SCHEDULES),
  'deployment.suspend': policy('instance', 'deployments.activate', LIFECYCLE),
  'deployment.resume': policy('instance', 'deployments.activate', LIFECYCLE),
  'schedule.clear': policy('instance', 'schedules.manage', LIFECYCLE),
  'run.launch': policy('instance', 'runs.launch', LAUNCH),
  'run.stop': policy('instance', 'runs.stop', STOP),
  'question.answer': policy('instance', 'decisions.respond', DECISIONS),
  'approval.resolve': policy('instance', 'tools.approve', DECISIONS),
  'inventory.read': policy('instance', 'server.read', INVENTORY),
  'run.read': policy('instance', 'runs.read', DETAILS),
  'providers.read': policy('instance', 'providers.manage', PROVIDERS),
  'providers.configure': policy('instance', 'providers.manage', PROVIDERS),
  'providers.renew': policy('instance', 'providers.manage', PROVIDERS),
  'providers.revoke': policy('instance', 'providers.manage', PROVIDERS),
  'operation.read': policy('instance', null, 'macro-server-receipts-1'),
});

/** Annoncée par le relais à la négociation, jamais par `capabilities.read`. Absente par défaut. */
export const SPACE_RIGHTS_EXTENSION = 'macro-server-space-rights-1';
/** Lecture du dernier état publié pour le poste, même si les livraisons sont refusées. */
export const DEVICE_RIGHTS_EXTENSION = 'macro-server-device-rights-1';

const LIFECYCLE_OPERATIONS = Object.keys(OPERATIONS).filter(name => OPERATIONS[name].capability === LIFECYCLE);

/** La lecture d'un reçu suit le plan et le droit de l'opération d'origine. */
export function operationPolicy(request) {
  const own = OPERATIONS[request.operation];
  if (request.operation !== 'operation.read') return own;
  const target = OPERATIONS[request.body.operation];
  return { ...own, plane: target.plane, permission: target.permission };
}

const encoder = new TextEncoder();
const size = value => encoder.encode(value).length;
const ms = value => Date.parse(value);
const ok = (extra = {}) => ({ valid: true, code: null, ...extra });
const fail = code => ({ valid: false, code });
const same = (left, right, fields) => fields.every(field => left[field] === right[field]);
const equal = (left, right) => canonicalJson(left) === canonicalJson(right);
const distinct = values => new Set(values).size === values.length;

/** Un constat du relais peut restreindre les accès, jamais les accorder ni confirmer une opération. */
export function validateDeviceRights(contract, request, reply, device) {
  const fields = ['contract', 'extension', 'request_id', 'instance_id'];
  const closed = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
  if (!closed(request, fields) || !closed(reply, [...fields, 'rights'])) return fail('invalid_shape');
  if (request.contract !== CONTRACT || request.extension !== DEVICE_RIGHTS_EXTENSION || !same(request, reply, fields)) {
    return fail('result_correlation');
  }
  // Réutiliser la forme et les invariants de rights.read, sans confondre les deux sources.
  const { request_id, instance_id, rights } = reply;
  const check = contract.validateMessage({ contract: CONTRACT, type: 'response', operation: 'rights.read',
    request_id, instance_id, account_id: device.account_id, result: rights });
  if (!check.valid) return check;
  if (!same(rights, device, ['account_id', 'session_id', 'device_id'])) return fail('result_scope');
  return ok({ rights });
}

/** JSON canonique : clés triées, entiers sûrs, texte Unicode valide, sans espace. */
export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (typeof value === 'string' && !/\p{Surrogate}/u.test(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${canonicalJson(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new TypeError('Value outside the canonical JSON domain');
}

/** Octets à authentifier avec le secret du lien d'association (HMAC-SHA256). */
export function associationTranscript(request) {
  const { confirmation_hmac: _proof, ...body } = request.body;
  return encoder.encode(canonicalJson({ domain: `${CONTRACT}/association-confirm`, account_id: request.account_id, body }));
}

/** Données associées HPKE : toute l'enveloppe visible, hors clé encapsulée et contenu. */
export function sealedAssociatedData(envelope) {
  const { encapsulated_key: _key, ciphertext: _ciphertext, ...header } = envelope;
  return encoder.encode(canonicalJson({ domain: `${CONTRACT}/sealed`, header }));
}

/** @param shape validateur compilé du schéma. @param sha256Hex SHA-256 d'octets, en hexadécimal. */
export function createMacroServerContract({ shape, sha256Hex }) {
  if (typeof shape !== 'function' || typeof sha256Hex !== 'function') throw new TypeError('Compiled schema and SHA-256 required');
  const digest = (kind, value) => sha256Hex(encoder.encode(canonicalJson({ domain: `${CONTRACT}/${kind}`, value })));
  const offerDigest = offer => digest('offer', offer);
  const planDigest = plan => digest('plan', plan);
  const configurationDigest = configuration => digest('configuration', configuration);
  function parametersDigest(request) {
    const { operation_id: _operationId, ...parameters } = request.body;
    return digest('parameters', { account_id: request.account_id, instance_id: request.instance_id ?? null, operation: request.operation, parameters });
  }

  function checkRights(rights) {
    return (rights.state === 'granted') === (rights.permissions.length > 0) ? null : 'rights_state';
  }

  function checkCapabilities(value) {
    const lifetime = ms(value.expires_at) - ms(value.observed_at);
    if (!(lifetime > 0 && lifetime <= LIMITS.capabilitiesMs)) return 'capabilities_lifetime';
    if (value.usage === 'invited' && PERSONAL.some(item => value.capabilities.includes(item))) return 'capability_forbidden';
    if (!distinct(value.agent_capabilities.map(item => item.capability))) return 'duplicate_capability';
    for (const { capability, state, reason } of value.agent_capabilities) {
      if ((state === 'unavailable') !== (reason !== null)) return 'capability_reason';
      if (capability === 'browser_automation' && state !== 'unavailable') return 'capability_forbidden';
      if (!['custom_scripts', 'local_network'].includes(capability)) continue;
      if (state === 'available') return 'approval_required';
      if (value.usage === 'invited' && state !== 'unavailable') return 'capability_forbidden';
    }
    return null;
  }

  const canResolvePublication = rights => ['deployments.read', 'deployments.publish', 'deployments.activate']
    .every(permission => rights.permissions.includes(permission));

  /** Une section est null si, et seulement si, le droit de la lire manque. Aucune autre donnée ne la révèle. */
  function checkInventory({ rights, deployments, runs, runs_truncated: truncated, publication_target: target }) {
    const has = permission => rights.permissions.includes(permission);
    if (rights.state !== 'granted' || !has('server.read')
      || (target && !canResolvePublication(rights))
      || (deployments !== null) !== has('deployments.read') || (runs !== null) !== has('runs.read')) return 'inventory_rights';
    const installed = deployments ?? [];
    if (runs === null && (truncated || installed.some(item => item.last_result !== null || item.active_run_id !== null || item.departures))) return 'inventory_rights';
    const listed = runs ?? [];
    if (!has('schedules.manage') && installed.some(item => item.schedule?.details)) return 'inventory_rights';
    if ((!has('runs.launch') && !has('schedules.manage') && installed.some(item => item.launch_context))
      || (deployments === null && listed.some(item => item.deployment_id))) return 'inventory_rights';
    if (listed.some(run => ('version' in run) !== ('started_at_ms' in run)
      || ('deployment_id' in run) !== (deployments !== null && 'version' in run))) return 'inventory_run';
    const live = listed.filter(item => ['active', 'paused', 'stopping'].includes(item.status));
    for (const { departures = [] } of installed) {
      if (departures.some((entry, index) => entry.first_due_at_ms > entry.due_at_ms
        || (index && entry.due_at_ms > departures[index - 1].due_at_ms)
        || (entry.blocking_run_id && (!['deployment_busy', 'space_busy'].includes(entry.reason)
          || !live.some(run => run.run_id === entry.blocking_run_id))))) return 'inventory_run';
    }
    const occupied = installed.flatMap(item => item.active_run_id ?? []);
    const unique = [installed.map(item => item.deployment_id), installed.map(item => item.mandate_id), listed.map(item => item.run_id), occupied,
      ...listed.map(item => item.requests.map(request => canonicalJson([request.thread_id, request.request_id])))];
    if (!unique.every(distinct)) return 'inventory_duplicate';
    if (listed.some(item => item.requests.length && !live.includes(item))) return 'inventory_run';
    // Une exécution en cours n'est jamais retirée de la liste, même tronquée.
    return installed.every(item => !item.active_run_id || live.some(run => run.run_id === item.active_run_id
      && (!run.deployment_id || run.deployment_id === item.deployment_id))) ? null : 'inventory_run';
  }

  /** Une page est une suite continue. Seule la dernière partie peut être coupée, et `next` désigne exactement la suite. */
  function checkRunDetail({ thread_id: thread, status, parts, next }) {
    const live = ['active', 'paused'].includes(status);
    const running = live || status === 'stopping';
    for (const { index, request, section } of parts) {
      if ((request === null) !== (section === 'report')) return 'detail_part';
      if (request === null) {
        if (index !== 0 || thread !== null || running) return 'detail_part';
        continue;
      }
      const waiting = ['open', 'submitted'].includes(request.state);
      if (thread !== null && !request.thread_ids.includes(thread)) return 'detail_part';
      if ((waiting && (!live || request.closed_at_ms !== null))
        || (request.outcome !== null && !['submitted', 'resolved'].includes(request.state))) return 'detail_part';
    }
    if (!parts.length) return next === null ? null : 'detail_order';
    const last = parts.at(-1);
    const continuous = parts.every((part, at) => part.index === parts[0].index + at
      && (at === 0 || part.offset === 0) && (part === last || part.complete));
    if (!continuous) return 'detail_order';
    // Une partie coupée avance toujours : une lecture se termine.
    if (!last.complete) return last.text && equal(next, { part: last.index, offset: last.offset + [...last.text].length }) ? null : 'detail_order';
    return next === null || equal(next, { part: last.index + 1, offset: 0 }) ? null : 'detail_order';
  }

  /** Un modèle par défaut est obligatoire dès qu'un fournisseur est déclaré. */
  function checkProviders(providers, defaultModel) {
    const models = providers.flatMap(item => item.models.map(model => model.name));
    if (![providers.map(item => item.connection_id), providers.map(item => item.provider_id), models].every(distinct)) return 'duplicate_provider';
    return (defaultModel === null ? providers.length === 0 : models.includes(defaultModel)) ? null : 'provider_default';
  }

  function checkTransfer(value) {
    const parts = [value.archive, value.settings];
    for (const part of parts) {
      if (part.next_offset > part.bytes) return 'transfer_cursor';
      const last = part.last_chunk;
      if (last ? last.offset + last.bytes !== part.next_offset : part.next_offset !== 0) return 'transfer_cursor';
    }
    const complete = parts.every(part => part.next_offset === part.bytes);
    if (value.state === 'receiving' ? complete : value.state !== 'aborted' && !complete) return 'transfer_state';
    return null;
  }

  function checkPlan(plan) {
    const { base_revision: base, next_revision: next } = plan.deployment;
    if (next !== (base ?? 0) + 1) return 'plan_revision';
    if (base === null && plan.changes.length) return 'plan_changes';
    if (!(ms(plan.expires_at) > ms(plan.prepared_at))) return 'plan_lifetime';
    const invited = plan.usage === 'invited';
    if ((invited && !plan.models.length) || plan.models.some(model => (model.provider === 'macro_ai') !== invited)) return 'provider_forbidden';
    if (!distinct(plan.connections.map(item => canonicalJson([item.component, item.connection_id])))) return 'duplicate_connection';
    const clear = item => !item.destination.startsWith('https://');
    const localAccess = item => plan.permissions.some(grant => grant.capability === 'local_network' && same(grant, item, ['component', 'destination']));
    if (invited && plan.models.some(clear)) return 'insecure_destination';
    if (plan.connections.some(item => clear(item) && !localAccess(item))) return 'insecure_destination';
    for (const item of plan.permissions) {
      const sensitive = ['custom_scripts', 'local_network'].includes(item.capability);
      if (sensitive && invited) return 'capability_forbidden';
      if (sensitive !== (item.approval_id !== null)) return 'approval_required';
      if ((item.capability === 'custom_scripts') !== (item.subject_sha256 !== null)) return 'permission_subject';
      if (['models', 'remote_mcp', 'local_network'].includes(item.capability) !== (item.destination !== null)) return 'permission_destination';
      const access = { models: ['call'], remote_mcp: ['call'], private_files: ['read', 'write'], custom_scripts: ['execute'], local_network: ['call'] };
      if (!access[item.capability].includes(item.access)) return 'permission_access';
      if (item.capability === 'models' && !plan.models.some(model => same(model, item, ['component', 'destination']))) return 'permission_destination';
      if (item.capability === 'remote_mcp' && clear(item)) return 'insecure_destination';
    }
    if (!plan.models.length && (
      !plan.permissions.some(p => p.capability === 'private_files' && p.access === 'read')
      || !plan.permissions.some(p => ['custom_scripts', 'remote_mcp'].includes(p.capability))
      || plan.permissions.some(p => p.access === 'write' || p.component.startsWith('agents/'))
    )) return 'permission_access';
    const approvals = plan.permissions.flatMap(item => item.approval_id ?? []);
    return distinct(approvals) ? null : 'duplicate_approval';
  }

  function checkMandate(mandate) {
    const lifetime = ms(mandate.expires_at) - ms(mandate.validated_at);
    if (!(lifetime > 0 && lifetime <= LIMITS.mandateMs)) return 'mandate_lifetime';
    return (mandate.state === 'revoked') === (mandate.revoked_at !== null) ? null : 'mandate_state';
  }

  function checkReceipt(receipt) {
    if (receipt.completed_at && ms(receipt.completed_at) < ms(receipt.recorded_at)) return 'receipt_time';
    const association = receipt.operation === 'association.confirm';
    if (receipt.state !== 'applied') return !association && receipt.instance_id === null ? 'receipt_scope' : null;
    const result = receipt.result;
    const accountId = receipt.actor.account_id;
    const instanceId = receipt.instance_id;
    if (instanceId === null) return 'receipt_scope';
    if (association) {
      const { binding, rights } = result;
      if (binding.account_id !== accountId || binding.instance_id !== instanceId) return 'receipt_scope';
      if (!same(rights, receipt.actor, ['account_id', 'session_id', 'device_id']) || rights.instance_id !== instanceId || rights.generation !== 1) return 'receipt_scope';
      return checkBinding(binding) ?? (rights.state === 'granted' ? checkRights(rights) : 'rights_state');
    }
    if (receipt.operation === 'rights.set') {
      return result.account_id === accountId && result.instance_id === instanceId ? checkRights(result) : 'receipt_scope';
    }
    if (receipt.operation === 'publication.begin') return checkTransfer(result);
    if (receipt.operation === 'schedule.create') return result.first_at_ms > ms(receipt.recorded_at) ? null : 'schedule_date';
    if (receipt.operation === 'publication.confirm') {
      const { deployment, mandate } = result;
      if (mandate.account_id !== accountId || mandate.instance_id !== instanceId) return 'receipt_scope';
      if (mandate.state !== 'active' || mandate.deployment_id !== deployment.deployment_id
        || mandate.deployment_revision !== deployment.revision || mandate.plan_sha256 !== result.plan_sha256) return 'mandate_scope';
      if (deployment.revision === 1 && (deployment.schedule !== 'none' || deployment.state !== 'active')) return 'activation_effect';
      return checkMandate(mandate);
    }
    return null;
  }

  function checkBinding(binding) {
    if (!distinct([binding.machine_id, binding.space_id, binding.instance_id])) return 'identity_reused';
    return distinct([binding.machine_signing_public_key, binding.instance_signing_public_key, binding.instance_encryption_public_key]) ? null : 'key_reused';
  }

  function checkOffer({ offer, offer_sha256: expected }) {
    const lifetime = ms(offer.expires_at) - ms(offer.issued_at);
    if (!(lifetime > 0 && lifetime <= LIMITS.offerMs)) return 'offer_lifetime';
    const { machine, space } = offer;
    if (machine.machine_id === space.space_id) return 'identity_reused';
    if (!distinct([machine.signing_public_key, space.signing_public_key, space.encryption_public_key])) return 'key_reused';
    return offerDigest(offer) === expected ? null : 'integrity_failed';
  }

  /** Séquence continue par instance : un retrait manquant reste détectable. */
  function checkSync(result) {
    const ordered = result.revocations.every((item, index) => item.sequence === result.after_sequence + index + 1);
    if (!ordered || result.through_sequence !== result.after_sequence + result.revocations.length) return 'revocation_order';
    return result.complete || result.revocations.length ? null : 'revocation_order';
  }

  // Without a secret, there is neither a name nor a header to approve.
  const checkDeclaration = ({ delivery, secret_name: name }) => (delivery.kind === 'none') === (name === null) ? null : 'connection_secret';

  function checkRequest(message) {
    const body = message.body;
    switch (message.operation) {
      case 'mandate.sync':
        return body.applied_through_sequence === undefined || body.applied_through_sequence === body.after_sequence
          ? null : 'revocation_order';
      case 'schedule.create': {
        const { first_at_ms: first, repeat } = body.timing;
        return repeat.kind !== 'hourly' || repeat.hours <= Math.floor((LIMITS.scheduleEndMs - first) / 3_600_000) ? null : 'schedule_interval';
      }
      case 'connections.authorize':
        if (!body.declaration.destination.startsWith('https://')) return 'insecure_destination';
        return body.declaration.delivery.kind === 'account' && body.declaration.secret_name !== null ? null : 'connection_secret';
      case 'connections.add': {
        if (!body.declaration.destination.startsWith('https://')) return 'insecure_destination';
        return checkDeclaration(body.declaration) ?? ((body.declaration.delivery.kind === 'none') === (body.secret === null) ? null : 'connection_secret');
      }
      case 'question.answer':
        return body.answer.kind === 'text' && (!body.answer.text.trim() || size(body.answer.text) > 16384) ? 'invalid_input' : null;
      case 'rights.set': return (body.permissions.length === 0) === (body.device_encryption_public_key === null) ? null : 'device_key';
      case 'rights.publish':
        return same(body.rights, message, ['account_id', 'instance_id']) ? checkRights(body.rights) : 'result_scope';
      case 'publication.chunk': {
        const bytes = decodeBase64(body.data);
        if (!bytes) return 'chunk_encoding';
        if (bytes.length !== body.bytes) return 'chunk_length';
        return sha256Hex(bytes) === body.sha256 ? null : 'integrity_failed';
      }
      case 'providers.configure':
        return body.providers.some(item => !item.destination.startsWith('https://') && !clearLoopback(item.destination)) ? 'insecure_destination'
          : checkProviders(body.providers, body.default_model);
      case 'publication.prepare': {
        const { inputs, connections, start_message: start } = body.configuration;
        if (!distinct(inputs.map(item => item.key))) return 'duplicate_input';
        if (!distinct(connections.map(item => canonicalJson([item.component, item.connection_id])))) return 'duplicate_connection';
        if (start !== null && (!start.trim() || size(start) > 16384)) return 'invalid_input';
        const invalid = item => item.type === 'text' ? !item.value.trim() || size(item.value) > 4096
          : item.type === 'number' && !validNumber(item.value);
        return inputs.some(invalid) ? 'invalid_input' : null;
      }
      default: return null;
    }
  }

  function checkResponse({ operation, account_id: accountId, instance_id: instanceId, result }) {
    if (result.receipt) {
      const receipt = result.receipt;
      if (receipt.actor.account_id !== accountId || (instanceId !== undefined && receipt.instance_id !== instanceId)) return 'receipt_scope';
      return checkReceipt(receipt);
    }
    switch (operation) {
      case 'association.read': return checkOffer(result);
      case 'connections.read':
        if (!distinct(result.connections.map(item => item.connection_id))) return 'duplicate_connection';
        return result.connections.some(({ declaration }) => declaration && checkDeclaration(declaration)) ? 'connection_secret' : null;
      case 'capabilities.read': return result.instance_id === instanceId ? checkCapabilities(result) : 'result_scope';
      case 'rights.read': return result.account_id === accountId && result.instance_id === instanceId ? checkRights(result) : 'result_scope';
      case 'providers.read':
        return distinct(result.connections.map(item => item.connection_id)) ? checkProviders(result.providers, result.default_model) : 'duplicate_provider';
      case 'inventory.read': return same(result.rights, { account_id: accountId, instance_id: instanceId }, ['account_id', 'instance_id']) ? checkInventory(result) : 'result_scope';
      case 'run.read': return checkRunDetail(result);
      case 'rights.publish': return same(result.rights, { account_id: accountId, instance_id: instanceId }, ['account_id', 'instance_id']) ? checkRights(result.rights) : 'result_scope';
      case 'publication.chunk': case 'publication.status': return checkTransfer(result);
      case 'publication.prepare': {
        if (result.outcome === 'blocked') return null;
        const plan = result.plan;
        if (plan.account_id !== accountId || plan.instance_id !== instanceId) return 'result_scope';
        return checkPlan(plan) ?? (planDigest(plan) === result.plan_sha256 ? null : 'integrity_failed');
      }
      case 'mandate.read': {
        const mandate = result.mandate;
        if (mandate.account_id !== accountId || mandate.instance_id !== instanceId) return 'result_scope';
        if (mandate.state !== 'revoked' && ms(result.observed_at) < ms(mandate.validated_at)) return 'clock_untrusted';
        const expected = mandate.state === 'revoked' ? 'revoked' : ms(result.observed_at) < ms(mandate.expires_at) ? 'allowed' : 'expired';
        return checkMandate(mandate) ?? (result.departures === expected ? null : 'mandate_state');
      }
      case 'mandate.sync': return checkSync(result);
      case 'mandate.validate': {
        const lifetime = ms(result.expires_at) - ms(result.validated_at);
        if (!(lifetime > 0 && lifetime <= LIMITS.mandateMs)) return 'mandate_lifetime';
        const proof = result.space_rights;
        if (proof === undefined) return null;
        if (!same(proof, { account_id: accountId, instance_id: instanceId }, ['account_id', 'instance_id'])) return 'result_scope';
        // Un seul contrôle de Connect donne les deux dates.
        return same(proof, result, ['validated_at', 'applied_through_sequence']) ? null : 'space_rights_mismatch';
      }
      default: return null;
    }
  }

  /** Forme et invariants internes. Ne prouve ni l'acteur, ni ses droits, ni la fraîcheur. */
  function validateMessage(message) {
    try {
      if (!shape(message)) return fail('invalid_shape');
      const bytes = size(canonicalJson(message));
      if (bytes > (message.type === 'sealed' ? LIMITS.sealedBytes : LIMITS.messageBytes)) return fail('message_too_large');
      let code = null;
      if (message.type === 'request') code = checkRequest(message);
      if (message.type === 'response') code = checkResponse(message);
      if (message.type === 'error') {
        if (message.retryable !== ['instance_offline', 'unavailable'].includes(message.code)) code = 'error_retry';
        else if ((message.code === 'capability_unavailable') !== ('capability' in message)) code = 'error_capability';
        else if (message.operation.startsWith('association.') === ('instance_id' in message)) code = 'error_scope';
        else if (message.code === 'deployment_busy' ? message.operation !== 'run.launch' : 'active_run_id' in message) code = 'error_busy';
      }
      if (message.type === 'sealed') {
        if (OPERATIONS[message.operation].plane !== 'instance') code = 'sealed_operation';
        else if (message.sender_public_key === message.recipient_public_key) code = 'key_reused';
        else if (!decodeBase64(message.ciphertext)) code = 'sealed_encoding';
      }
      return code ? fail(code) : ok();
    } catch { return fail('invalid_shape'); }
  }

  /** Corrélation d'une réponse avec la requête effectivement envoyée. */
  function validateExchange(request, response) {
    for (const message of [request, response]) {
      const checked = validateMessage(message);
      if (!checked.valid) return checked;
    }
    if (request.type !== 'request' || !['response', 'error'].includes(response.type)) return fail('exchange_type');
    if (!same(request, response, ['request_id', 'account_id', 'instance_id', 'operation'])) return fail('exchange_correlation');
    if (response.type === 'error') return ok();
    const body = request.body;
    const result = response.result;
    const mismatch = fail('result_correlation');
    const receipt = result.receipt;
    if (request.operation === 'operation.read') return same(body, receipt, ['operation_id', 'operation']) ? ok() : mismatch;
    if (receipt) {
      if (receipt.operation_id !== body.operation_id || receipt.parameters_sha256 !== parametersDigest(request)) return mismatch;
      return receipt.state !== 'applied' || matchesMutation(request, receipt.result) ? ok() : mismatch;
    }
    const matches = {
      'association.read': () => result.offer.association_id === body.association_id,
      'rights.publish': () => equal(result.rights, body.rights),
      'publication.chunk': () => {
        const cursor = result[body.part];
        return result.publication_id === body.publication_id && cursor.next_offset === body.offset + body.bytes && cursor.last_chunk?.sha256 === body.sha256;
      },
      'publication.status': () => result.publication_id === body.publication_id,
      'publication.prepare': () => result.outcome === 'blocked' ? result.publication_id === body.publication_id
        : result.plan.publication_id === body.publication_id && result.plan.configuration_sha256 === configurationDigest(body.configuration),
      'providers.configure': () => same(result, body, ['operation_id', 'default_model'])
        && result.generation === body.expected_generation + 1 && result.connections.length === body.providers.length
        && body.providers.every(({ connection_id, key }, index) => {
          const connection = result.connections[index];
          return connection.connection_id === connection_id
            && (key === null || (connection.active && connection.generation === key.expected_generation + 1));
        }),
      'providers.renew': () => same(result, body, ['operation_id', 'connection_id']) && result.generation === body.expected_generation + 1,
      'providers.revoke': () => same(result, body, ['operation_id', 'connection_id']),
      'inventory.read': () => result.rights.generation === request.rights_generation
        && ('publication_source' in body) === ('publication_target' in result)
        && (body.include_schedule_details || !(result.deployments ?? []).some(item => item.schedule?.details))
        && (body.include_departures || !(result.deployments ?? []).some(item => item.departures))
        && (body.include_context || !(result.deployments ?? []).some(item => item.launch_context))
        && (result.runs ?? []).every(run => ('version' in run) === (body.include_context === true)),
      // Une suite porte sur le même contenu et commence là où la page précédente s'arrête.
      'run.read': () => {
        const { cursor } = body;
        const [first] = result.parts;
        if (!same(result, body, ['run_id', 'thread_id'])) return false;
        if (cursor === null) return !first || (first.index === 0 && first.offset === 0);
        return result.content_sha256 === cursor.content_sha256 && first?.index === cursor.part && first.offset === cursor.offset;
      },
      'connections.add': () => same(result, body, ['operation_id', 'connection_id']) && result.generation === body.expected_generation + 1,
      'connections.authorize': () => same(result, body, ['connection_id']),
      'connections.renew': () => same(result, body, ['operation_id', 'connection_id']) && result.generation === body.expected_generation + 1,
      // Une écriture interrompue peut avoir réservé une génération de plus.
      'connections.revoke': () => same(result, body, ['operation_id', 'connection_id']) && result.generation > body.expected_generation,
      'mandate.read': () => result.mandate.deployment_id === body.deployment_id,
      'mandate.sync': () => result.after_sequence === body.after_sequence,
      'mandate.validate': () => {
        const { space_rights: asked, ...mandate } = body;
        const proof = result.space_rights;
        if (!same(result, mandate, Object.keys(mandate)) || (asked === undefined) !== (proof === undefined)) return false;
        return asked === undefined || same(proof, asked, ['space_id', 'rights_generation']);
      },
    }[request.operation];
    return !matches || matches() ? ok() : mismatch;
  }

  function matchesMutation(request, result) {
    const body = request.body;
    switch (request.operation) {
      case 'association.confirm': return same(result.binding, body, ['association_id', 'offer_sha256']);
      case 'rights.set': return same(result, body, ['session_id', 'device_id']) && result.generation === body.expected_generation + 1
        && equal([...result.permissions].sort(), [...body.permissions].sort());
      case 'publication.begin': return result.state === 'receiving' && ['archive', 'settings'].every(part => same(result[part], body[part], ['bytes', 'sha256']) && result[part].next_offset === 0);
      case 'publication.confirm': return same(result, body, ['publication_id', 'plan_sha256'])
        && result.deployment.deployment_id === body.deployment_id && result.deployment.revision === (body.expected_revision ?? 0) + 1;
      case 'publication.abort': return result.publication_id === body.publication_id;
      // Une heure répétée au changement d'heure ramène le départ à sa première occurrence, jamais plus tard.
      case 'schedule.create': return result.deployment_id === body.deployment_id && result.deployment_revision === body.expected_revision
        && result.first_at_ms <= body.timing.first_at_ms;
      case 'run.launch': case 'deployment.suspend': case 'deployment.resume': case 'schedule.clear':
        return result.deployment_id === body.deployment_id && result.deployment_revision === body.expected_revision;
      case 'run.stop': return result.run_id === body.run_id;
      case 'question.answer': case 'approval.resolve': return same(result, body, ['run_id', 'thread_id', 'request_id']);
      case 'mandate.revoke': return same(result, body, ['mandate_id', 'mandate_revision', 'deployment_id']);
      default: return false;
    }
  }

  /** Compare l'instance créée à l'offre dont le lien a fourni l'empreinte. */
  function validateAssociation({ offer, request, binding, now, appliedResponse }) {
    if (offerDigest(offer) !== request.body.offer_sha256 || offer.association_id !== request.body.association_id) return fail('integrity_failed');
    let confirmedAt = now;
    if (appliedResponse !== undefined) {
      if (request.operation !== 'association.confirm' || !validateExchange(request, appliedResponse).valid
        || appliedResponse.type !== 'response' || appliedResponse.result.receipt.state !== 'applied'
        || !equal(binding, appliedResponse.result.receipt.result.binding)) return fail('result_correlation');
      confirmedAt = ms(appliedResponse.result.receipt.recorded_at);
    }
    if (!(confirmedAt >= ms(offer.issued_at) && confirmedAt < ms(offer.expires_at) && now >= confirmedAt)) return fail('association_expired');
    if (binding.account_id !== request.account_id || !same(binding, request.body, ['association_id', 'offer_sha256'])) return fail('result_correlation');
    if (binding.machine_id !== offer.machine.machine_id || binding.space_id !== offer.space.space_id || binding.usage !== offer.space.usage
      || binding.machine_signing_public_key !== offer.machine.signing_public_key
      || binding.instance_signing_public_key !== offer.space.signing_public_key
      || binding.instance_encryption_public_key !== offer.space.encryption_public_key) return fail('identity_mismatch');
    const code = checkBinding(binding);
    return code ? fail(code) : ok();
  }

  /** Une instance par espace. Une machine peut porter les espaces de plusieurs comptes. */
  function validateBindings(bindings) {
    for (const binding of bindings) { const code = checkBinding(binding); if (code) return fail(code); }
    const ids = bindings.flatMap(item => [item.space_id, item.instance_id]).concat([...new Set(bindings.map(item => item.machine_id))]);
    if (!distinct(ids)) return fail('identity_reused');
    const machineKeys = new Map();
    for (const item of bindings) {
      if ((machineKeys.get(item.machine_id) ?? item.machine_signing_public_key) !== item.machine_signing_public_key) return fail('identity_mismatch');
      machineKeys.set(item.machine_id, item.machine_signing_public_key);
    }
    const keys = bindings.flatMap(item => [item.instance_signing_public_key, item.instance_encryption_public_key]);
    if (!distinct([...keys, ...machineKeys.values()])) return fail('key_reused');
    const personal = bindings.filter(item => item.usage === 'personal').map(item => item.machine_id);
    if (!distinct(personal)) return fail('personal_space_exists');
    const accounts = bindings.map(item => JSON.stringify([item.machine_id, item.account_id]));
    return distinct(accounts) ? ok() : fail('account_space_exists');
  }

  /** Contrôle au moment de l'effet, avec l'acteur authentifié et l'état courant de la cible. */
  function authorizeRequest(request, { actor, binding, rights, capabilities }) {
    const checked = validateMessage(request);
    if (!checked.valid || request.type !== 'request') return fail('validation_failed');
    const required = operationPolicy(request);
    if (actor.active !== true) return fail('unauthorized');
    if (actor.kind !== required.principal) return fail('forbidden');
    if (request.operation.startsWith('association.')) return actor.account_id === request.account_id ? ok() : fail('not_found');
    if (actor.account_id !== request.account_id || binding.account_id !== request.account_id || binding.instance_id !== request.instance_id) return fail('not_found');
    if (actor.kind === 'instance') {
      if (actor.instance_id !== request.instance_id) return fail('not_found');
    } else {
      if (!rights || !same(rights, actor, ['account_id', 'session_id', 'device_id']) || rights.instance_id !== request.instance_id || rights.state !== 'granted') return fail('forbidden');
      if (request.rights_generation !== undefined && request.rights_generation !== rights.generation) return fail('stale_rights');
      if (required.permission && !rights.permissions.includes(required.permission)) return fail('forbidden');
      if (request.operation === 'inventory.read' && request.body.publication_source && !canResolvePublication(rights)) return fail('forbidden');
      if (request.operation === 'rights.set') {
        const wanted = request.body.permissions;
        if (wanted.some(item => !rights.permissions.includes(item))) return fail('forbidden');
        if (binding.usage === 'invited' && wanted.some(item => ['providers.manage', 'invitations.manage'].includes(item))) return fail('forbidden');
      }
    }
    if (PERSONAL.includes(required.capability) && binding.usage !== 'personal') return fail('capability_unavailable');
    return !required.capability || capabilities.includes(required.capability) ? ok() : fail('capability_unavailable');
  }

  /** `stored` est null, ou le reçu durable trouvé pour ce compte, cette instance et cet identifiant. */
  function inspectRetry(stored, request, actor) {
    if (!stored) return ok({ action: 'execute' });
    if (stored.operation_id !== request.body.operation_id || stored.operation !== request.operation
      || !same(stored.actor, actor, ['account_id', 'session_id', 'device_id'])
      || stored.parameters_sha256 !== parametersDigest(request)) return fail('operation_conflict');
    return ok({ action: 'replay' });
  }

  /** À appeler avant d'écrire. Le curseur avance avec les octets dans une même validation durable. */
  function inspectChunk(transfer, request, now) {
    if (!validateMessage(request).valid || request.operation !== 'publication.chunk') return fail('validation_failed');
    const chunk = request.body;
    if (transfer.publication_id !== chunk.publication_id) return fail('not_found');
    if (!(now < ms(transfer.expires_at)) || transfer.state === 'aborted') return fail('transfer_expired');
    const part = transfer[chunk.part];
    if (part.last_chunk && same(part.last_chunk, chunk, ['offset', 'bytes', 'sha256'])) return ok({ action: 'replay' });
    if (transfer.state !== 'receiving' || chunk.offset !== part.next_offset) return fail('stale_revision');
    return chunk.offset + chunk.bytes <= part.bytes ? ok({ action: 'append' }) : fail('resource_limit');
  }

  /** `plan` est relu sur la cible. `currentRevision` vaut null si le déploiement n'existe pas. */
  function inspectConfirmation(request, { plan, currentRevision, now }) {
    if (!validateMessage(request).valid || request.operation !== 'publication.confirm') return fail('validation_failed');
    const body = request.body;
    if (plan.account_id !== request.account_id || plan.instance_id !== request.instance_id || plan.publication_id !== body.publication_id) return fail('not_found');
    if (checkPlan(plan)) return fail('validation_failed');
    if (plan.plan_id !== body.plan_id || plan.deployment.deployment_id !== body.deployment_id || planDigest(plan) !== body.plan_sha256) return fail('plan_changed');
    if (!(now >= ms(plan.prepared_at) && now < ms(plan.expires_at))) return fail('plan_expired');
    if (body.expected_revision !== plan.deployment.base_revision || currentRevision !== body.expected_revision) return fail('stale_revision');
    const required = plan.permissions.flatMap(item => item.approval_id ?? []).sort();
    return equal(required, [...body.approvals].sort()) ? ok() : fail('forbidden');
  }

  /** `lastObservedAt` est la plus grande heure durable déjà vue par l'instance. */
  function evaluateDeparture(mandate, { scope, now, lastObservedAt }) {
    if (checkMandate(mandate)) return fail('mandate_invalid');
    if (!same(mandate, scope, ['account_id', 'instance_id', 'space_id', 'deployment_id', 'deployment_revision', 'plan_sha256'])) return fail('mandate_scope');
    if (mandate.state === 'revoked') return fail('mandate_revoked');
    if (!Number.isFinite(now) || !Number.isFinite(lastObservedAt) || now < lastObservedAt || now < ms(mandate.validated_at)) return fail('clock_untrusted');
    return now < ms(mandate.expires_at) ? ok() : fail('mandate_expired');
  }

  function targets(request, deployment) {
    return !!deployment && same(deployment, request, ['account_id', 'instance_id']) && deployment.deployment_id === request.body.deployment_id;
  }

  /** `deployment` est relu sur la cible, ou null s'il n'existe pas. */
  function inspectDeployment(request, operation, { deployment, ...state }) {
    if (!validateMessage(request).valid || request.operation !== operation) return fail('validation_failed');
    if (!targets(request, deployment)) return fail('not_found');
    if (deployment.state !== 'active') return fail('deployment_suspended');
    if (deployment.deployment_revision !== request.body.expected_revision) return fail('stale_revision');
    return inspectMandate(deployment, state);
  }

  function inspectMandate(deployment, { mandate, now, lastObservedAt }) {
    if (!mandate) return fail('mandate_missing');
    return evaluateDeparture(mandate, { scope: deployment, now, lastObservedAt });
  }

  /** Avant d'écrire, après `inspectRetry`.
   * La cible vérifie encore le fuseau, le jour de semaine et l'heure ramenée à sa première occurrence. */
  function inspectSchedule(request, state) {
    const departure = inspectDeployment(request, 'schedule.create', state);
    if (!departure.valid) return departure;
    if ('expected_schedule_id' in request.body && request.body.expected_schedule_id !== state.scheduleId) return fail('stale_revision');
    return request.body.timing.first_at_ms > state.now ? ok() : fail('schedule_date');
  }

  /** Suspendre, réactiver ou effacer l'horaire, avant d'écrire et après `inspectRetry`. `scheduled` : le déploiement a un horaire.
   * Un état déjà atteint donne `stale_revision`. Seule la reprise exige un mandat valide. La cible vérifie alors encore ses droits,
   * la version, les connexions et les modèles approuvés, puis écarte les échéances passées. */
  function inspectLifecycle(request, { deployment, scheduled, ...state }) {
    if (!validateMessage(request).valid || !LIFECYCLE_OPERATIONS.includes(request.operation)) return fail('validation_failed');
    if (!targets(request, deployment)) return fail('not_found');
    const changes = { 'deployment.suspend': deployment.state === 'active', 'deployment.resume': deployment.state === 'suspended', 'schedule.clear': scheduled === true };
    if ('expected_schedule_id' in request.body && request.body.expected_schedule_id !== state.scheduleId) return fail('stale_revision');
    if (deployment.deployment_revision !== request.body.expected_revision || !changes[request.operation]) return fail('stale_revision');
    return request.operation === 'deployment.resume' ? inspectMandate(deployment, state) : ok();
  }

  /** Dans la transaction de départ, après `inspectRetry`. `occupied` couvre une exécution active et une échéance réservée.
   * La cible vérifie encore ses droits, la version, les connexions et les modèles approuvés. */
  function inspectLaunch(request, { occupied, ...state }) {
    const departure = inspectDeployment(request, 'run.launch', state);
    if (!departure.valid) return departure;
    return occupied === false ? ok() : fail('deployment_busy');
  }

  /** `run` est relu sur la cible, ou null s'il n'existe pas. Une exécution finie ou en cours d'arrêt n'accepte plus rien. */
  function inspectRun(request, run) {
    if (!run || !same(run, request, ['account_id', 'instance_id']) || run.run_id !== request.body.run_id) return fail('not_found');
    return ['active', 'paused'].includes(run.status) ? ok() : fail('stale_revision');
  }

  /** Avant d'enregistrer l'arrêt, après `inspectRetry`. */
  function inspectStop(request, { run }) {
    if (!validateMessage(request).valid || request.operation !== 'run.stop') return fail('validation_failed');
    return inspectRun(request, run);
  }

  /** Avant de transmettre la réponse au moteur, après `inspectRetry`. `pending` est la requête relue dans le journal du moteur,
   * échéances appliquées, ou null. `accepts` liste les réponses que la cible sait lui traduire. */
  function inspectAnswer(request, { run, pending }) {
    if (!validateMessage(request).valid || !['question.answer', 'approval.resolve'].includes(request.operation)) return fail('validation_failed');
    const { body } = request;
    const found = inspectRun(request, run);
    if (found.code === 'not_found') return found;
    if (!pending || !same(pending, body, ['run_id', 'request_id']) || !pending.thread_ids.includes(body.thread_id)) return fail('not_found');
    // Répondre à une question ne vaut pas approbation, et inversement.
    if (pending.kind !== (request.operation === 'question.answer' ? 'question' : 'approval')) return fail('forbidden');
    if (!found.valid) return found;
    if (pending.open !== true) return fail('stale_revision');
    if (pending.held !== false) return fail('request_held');
    return pending.accepts.includes(body.answer.kind) ? ok() : fail('answer_unsupported');
  }

  /** Côté client, avant de créer un autre `operation_id` pour ce déploiement. `attempts` contient chaque envoi de
   * l'opération précédente et chaque lecture de son reçu, avec `response: null` si aucune réponse n'est arrivée. */
  function inspectRelaunch(attempts) {
    const launches = attempts.filter(({ request }) => request.operation === 'run.launch').map(({ request }) => request);
    if (!launches.length || !attempts.every(({ request }) => validateMessage(request).valid)) return fail('validation_failed');
    const parameters = parametersDigest(launches[0]);
    const { account_id, instance_id, body } = launches[0];
    const related = ({ request }) => same(request, { account_id, instance_id }, ['account_id', 'instance_id'])
      && request.body.operation_id === body.operation_id
      && (request.operation === 'run.launch' ? parametersDigest(request) === parameters
        : request.operation === 'operation.read' && request.body.operation === 'run.launch');
    if (!attempts.every(related)) return fail('operation_conflict');
    const answered = attempts.filter(({ request, response }) => response && validateExchange(request, response).valid);
    const settled = answered.some(({ response }) => ['applied', 'rejected'].includes(response.result?.receipt.state)
      && response.result.receipt.parameters_sha256 === parameters);
    // Un conflit peut désigner cette même opération, envoyée depuis une autre session.
    const refused = ({ request, response }) => request.operation === 'run.launch' && response.type === 'error'
      && !response.retryable && response.code !== 'operation_conflict';
    return settled || answered.filter(refused).length === launches.length ? ok() : fail('outcome_unknown');
  }

  /** Côté Connect. Refuse la validation tant qu'une révocation connue n'est pas appliquée. */
  function inspectMandateValidation(request, { authorized, revoked, revocationSequence }) {
    if (!validateMessage(request).valid || request.operation !== 'mandate.validate') return fail('validation_failed');
    if (authorized !== true) return fail('forbidden');
    if (request.body.applied_through_sequence !== revocationSequence) return fail('revocations_pending');
    return revoked ? fail('mandate_revoked') : ok();
  }

  /** Côté instance. Le délai part de l'envoi : une réponse lente ne donne aucun temps. */
  function admitMandateValidation(mandate, request, response, { requestStartedAt, now, appliedThroughSequence }) {
    const exchange = validateExchange(request, response);
    if (!exchange.valid || response.type !== 'response' || request.operation !== 'mandate.validate') return fail('validation_failed');
    const result = response.result;
    if (mandate.account_id !== request.account_id || mandate.instance_id !== request.instance_id || mandate.revision !== result.mandate_revision
      || !same(mandate, result, ['mandate_id', 'deployment_id', 'deployment_revision', 'plan_sha256'])) return fail('mandate_scope');
    if (mandate.state === 'revoked') return fail('mandate_revoked');
    if (result.applied_through_sequence !== appliedThroughSequence || appliedThroughSequence < mandate.applied_through_sequence) return fail('revocations_pending');
    if (ms(result.validated_at) < ms(mandate.validated_at)) return fail('stale_revision');
    const deadline = Math.min(ms(result.expires_at), requestStartedAt + (ms(result.expires_at) - ms(result.validated_at)));
    if (!(now >= requestStartedAt && now < deadline && deadline > ms(result.validated_at))) return fail('clock_untrusted');
    return ok({ mandate: { ...mandate, validated_at: result.validated_at, expires_at: new Date(deadline).toISOString(), applied_through_sequence: appliedThroughSequence } });
  }

  /** Côté Connect, après `inspectMandateValidation` et sur le même état. `rightsGeneration` est celle de l'association,
   * jamais celle d'un appareil. `authority` : ce relais décide lui-même des droits de ce compte et de cette instance. */
  function inspectSpaceRightsValidation(request, { authority, accountActive, instanceActive, binding, rightsGeneration, revocationSequence }) {
    if (!validateMessage(request).valid || request.operation !== 'mandate.validate' || !request.body.space_rights) return fail('validation_failed');
    const { space_rights: asked, applied_through_sequence: applied } = request.body;
    if (!same(binding, request, ['account_id', 'instance_id']) || binding.space_id !== asked.space_id) return fail('not_found');
    if (authority !== true || accountActive !== true || instanceActive !== true) return fail('forbidden');
    if (asked.rights_generation !== rightsGeneration) return fail('stale_rights');
    return applied === revocationSequence ? ok() : fail('revocations_pending');
  }

  /** Côté instance, dans la transaction qui renouvelle le mandat. `space` est relu en base. `relayOrigin` est l'origine
   * de la connexion TLS qui a donné la réponse. Rend la date à enregistrer, jamais postérieure à l'envoi. */
  function admitSpaceRightsValidation(space, request, response, { relayOrigin, requestStartedAt, now, lastObservedAt, appliedThroughSequence }) {
    if (!validateExchange(request, response).valid || response.type !== 'response' || request.operation !== 'mandate.validate') return fail('validation_failed');
    const proof = response.result.space_rights;
    if (!proof) return fail('space_rights_missing');
    if (relayOrigin !== space.relay_origin) return fail('relay_untrusted');
    if (!same(proof, space, ['account_id', 'instance_id', 'space_id'])) return fail('space_rights_scope');
    if (proof.rights_generation !== space.rights_generation) return fail('stale_rights');
    if (proof.applied_through_sequence !== appliedThroughSequence) return fail('revocations_pending');
    const validatedAt = Math.min(ms(proof.validated_at), requestStartedAt);
    if (!(now >= requestStartedAt && now >= lastObservedAt && now < validatedAt + LIMITS.mandateMs)) return fail('clock_untrusted');
    return validatedAt >= space.rights_validated_at_ms ? ok({ rights_validated_at_ms: validatedAt }) : fail('stale_revision');
  }

  /** Après déchiffrement HPKE. `keys` contient les clés confirmées, pas celles annoncées par le relais. */
  function validateOpened(envelope, message, { actor, binding, deviceEncryptionPublicKey, now }) {
    if (!validateMessage(envelope).valid || envelope.type !== 'sealed' || !validateMessage(message).valid) return fail('validation_failed');
    const request = envelope.direction === 'request';
    if (request !== (message.type === 'request')) return fail('exchange_type');
    if (message.type === 'request' && operationPolicy(message).plane !== 'instance') return fail('sealed_operation');
    if (!same(envelope, message, ['request_id', 'account_id', 'instance_id', 'operation'])
      || !same(envelope, actor, ['account_id', 'session_id', 'device_id'])
      || envelope.account_id !== binding.account_id || envelope.instance_id !== binding.instance_id) return fail('exchange_correlation');
    // L'inventaire nomme son espace et l'appareil dont il applique les droits.
    if (message.type === 'response' && message.operation === 'inventory.read' && (message.result.space_id !== binding.space_id
      || !same(message.result.rights, actor, ['session_id', 'device_id']))) return fail('result_scope');
    if (message.type === 'response' && message.operation === 'run.read' && message.result.space_id !== binding.space_id) return fail('result_scope');
    const [sender, recipient] = request ? [deviceEncryptionPublicKey, binding.instance_encryption_public_key] : [binding.instance_encryption_public_key, deviceEncryptionPublicKey];
    if (envelope.sender_public_key !== sender || envelope.recipient_public_key !== recipient) return fail('identity_mismatch');
    return now < ms(envelope.expires_at) ? ok() : fail('message_expired');
  }

  return {
    validateMessage, validateExchange, validateAssociation, validateBindings, authorizeRequest, inspectRetry, inspectChunk,
    inspectConfirmation, inspectSchedule, inspectLifecycle, inspectLaunch, inspectStop, inspectAnswer, inspectRelaunch, evaluateDeparture, inspectMandateValidation, admitMandateValidation,
    inspectSpaceRightsValidation, admitSpaceRightsValidation, validateOpened,
    offerDigest, planDigest, configurationDigest, parametersDigest,
  };
}

function validNumber(text) {
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

function decodeBase64(text) {
  try {
    const binary = atob(text);
    return btoa(binary) === text ? Uint8Array.from(binary, char => char.charCodeAt(0)) : null;
  } catch { return null; }
}
