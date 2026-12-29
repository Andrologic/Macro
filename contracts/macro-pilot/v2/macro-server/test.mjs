import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { validateMessage as validateV2 } from '../validate.mjs';
import { OPERATIONS, LIMITS, SPACE_RIGHTS_EXTENSION, DEVICE_RIGHTS_EXTENSION, validateDeviceRights, associationTranscript, canonicalJson } from './rules.mjs';
import { macroServerContract as contract, shape } from './validate.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const files = path => readdirSync(new URL(path, import.meta.url)).filter(name => name.endsWith('.json')).sort();
// Horaires, suspension, lancements, connexions MCP, inventaire, détail, pilotage, droits de l'espace et fournisseurs ont chacun leur dossier : un hôte rejoue un lot quand il l'intègre.
const roots = ['fixtures/', 'fixtures/schedule/', 'fixtures/launch/', 'fixtures/inventory/', 'fixtures/details/', 'fixtures/control/', 'fixtures/space-rights/', 'fixtures/providers/', 'fixtures/connections/', 'fixtures/lifecycle/'];
const manifests = roots.map(root => read(`${root}manifest.json`));
const manifest = { ...manifests[0], exchanges: manifests.flatMap(item => item.exchanges), invalid: Object.assign({}, ...manifests.map(item => item.invalid)) };
const examples = kind => {
  const entries = roots.flatMap(root => files(`${root}${kind}/`).map(name => [name.slice(0, -5), read(`${root}${kind}/${name}`)]));
  assert.equal(new Set(entries.map(([name]) => name)).size, entries.length);
  return Object.fromEntries(entries);
};
const valid = examples('valid');
const invalid = examples('invalid');

for (const [name, message] of Object.entries(valid)) {
  assert.deepEqual(contract.validateMessage(message), { valid: true, code: null }, name);
}
assert.deepEqual(Object.keys(manifest.invalid).sort(), Object.keys(invalid).sort());
for (const [name, message] of Object.entries(invalid)) {
  const code = manifest.invalid[name];
  assert.equal(shape(message), code !== 'invalid_shape', `shape ${name}`);
  assert.deepEqual(contract.validateMessage(message), { valid: false, code }, name);
}

// Chaque requête a une réponse. Chaque opération a au moins un exemple dans les deux sens.
for (const [request, response] of manifest.exchanges) {
  assert.deepEqual(contract.validateExchange(valid[request], valid[response]), { valid: true, code: null }, `${request} / ${response}`);
}
// Une commande personnelle sans modèle conserve son approbation et son empreinte.
{
  const request = valid['request-publication-prepare-ready'];
  const response = structuredClone(valid['response-publication-prepare-ready']);
  const { plan } = response.result;
  plan.models = [];
  plan.connections = [];
  const validate = () => {
    response.result.plan_sha256 = contract.planDigest(plan);
    return contract.validateExchange(request, response);
  };
  assert.equal(validate().valid, false); // Permission de modèle sans modèle.
  const files = plan.permissions.find(item => item.capability === 'private_files');
  plan.permissions = plan.permissions.filter(item => item.capability === 'custom_scripts');
  assert.equal(validate().valid, false);
  plan.permissions.push({ ...files, component: 'flow', access: 'read' });
  assert.deepEqual(validate(), { valid: true, code: null });
  plan.usage = 'invited';
  plan.permissions = [];
  assert.equal(validate().valid, false);
}

const paired = new Set(manifest.exchanges.flat());
for (const name of Object.keys(valid)) if (name !== 'sealed-request') assert.ok(paired.has(name), name);
for (const type of ['request', 'response']) {
  const covered = new Set(Object.values(valid).filter(message => message.type === type).map(message => message.operation));
  assert.deepEqual([...covered].sort(), Object.keys(OPERATIONS).sort());
}
for (const [requestName] of manifest.exchanges) {
  for (const [, responseName] of manifest.exchanges) {
    if (valid[requestName].request_id !== valid[responseName].request_id) {
      assert.equal(contract.validateExchange(valid[requestName], valid[responseName]).valid, false, `${requestName} / ${responseName}`);
    }
  }
}

const scenarios = roots.flatMap(root => read(`${root}scenarios.json`));
{
  const [request, state] = structuredClone(scenarios.find(s => s.check === 'inspectSchedule' && s.expected.valid).args);
  const initial = contract.parametersDigest(request);
  request.body.expected_schedule_id = null;
  assert.notEqual(contract.parametersDigest(request), initial);
  assert.equal(contract.inspectSchedule(request, { ...state, scheduleId: null }).valid, true);
  assert.equal(contract.inspectSchedule(request, { ...state, scheduleId: 'schedule-new' }).code, 'stale_revision');
  request.body.expected_schedule_id = 'schedule-seen';
  assert.equal(contract.inspectSchedule(request, { ...state, scheduleId: 'schedule-seen' }).valid, true);
  assert.equal(contract.inspectSchedule(request, { ...state, scheduleId: 'schedule-new' }).code, 'stale_revision');
  delete request.body.timing;
  request.operation = 'schedule.clear';
  assert.equal(contract.inspectLifecycle(request, { ...state, scheduled: true, scheduleId: 'schedule-new' }).code, 'stale_revision');
  assert.equal(contract.inspectLifecycle(request, { ...state, scheduled: true, scheduleId: 'schedule-seen' }).valid, true);
}
for (const { name, check, args, expected } of scenarios) assert.deepEqual(contract[check](...args), expected, name);
assert.equal(new Set(scenarios.map(item => item.name)).size, scenarios.length);

// Le secret du lien authentifie la clé de l'appareil sans passer dans un message.
const confirm = valid['request-association-confirm'];
const response = valid['response-association-confirm'];
const offer = valid['response-association-read'].result.offer;
const binding = response.result.receipt.result.binding;
const late = { offer, request: confirm, binding, now: Date.parse(offer.expires_at) + 60_000 };
assert.equal(contract.validateAssociation(late).code, 'association_expired');
assert.equal(contract.validateAssociation({ ...late, appliedResponse: response }).valid, true);
const mismatch = { ...response, request_id: 'request-different' };
assert.equal(contract.validateAssociation({ ...late, appliedResponse: mismatch }).code, 'result_correlation');
const [owner, guest] = scenarios.find(s => s.check === 'validateBindings' && s.expected.valid).args[0];
assert.equal(contract.validateBindings([owner, { ...guest, account_id: owner.account_id }]).code, 'account_space_exists');
const rollback = structuredClone(valid['response-mandate-read-active']);
rollback.result.observed_at = new Date(Date.parse(rollback.result.mandate.validated_at) - 1000).toISOString();
assert.equal(contract.validateMessage(rollback).code, 'clock_untrusted');

const hmac = request => createHmac('sha256', manifest.association_secret).update(associationTranscript(request)).digest('hex');
assert.equal(hmac(confirm), confirm.body.confirmation_hmac);
assert.notEqual(hmac({ ...confirm, account_id: 'account-bruno' }), confirm.body.confirmation_hmac);
assert.notEqual(hmac({ ...confirm, body: { ...confirm.body, device_encryption_public_key: confirm.body.device_encryption_public_key.replace('B', 'C') } }), confirm.body.confirmation_hmac);

// Droits de l'espace : la preuve répond à une demande explicite, pour cet espace et cette génération.
const [askedRights, provenRights] = ['request', 'response'].map(type => valid[`${type}-mandate-validate-space-rights`]);
const withRights = (message, part, change) => ({ ...message, [part]: { ...message[part], space_rights: change && { ...message[part].space_rights, ...change } } });
const without = (message, part) => { const { space_rights: _rights, ...rest } = message[part]; return { ...message, [part]: rest }; };
for (const [request, response] of [
  [askedRights, without(provenRights, 'result')], [without(askedRights, 'body'), provenRights],
  [askedRights, withRights(provenRights, 'result', { space_id: 'space-bruno-01' })],
  [askedRights, withRights(provenRights, 'result', { rights_generation: 2 })],
]) assert.equal(contract.validateExchange(request, response).code, 'result_correlation');
assert.equal(contract.validateExchange(without(askedRights, 'body'), without(provenRights, 'result')).valid, true);
// L'extension se négocie avec le relais. Desktop ne la reçoit jamais comme une capacité de l'instance.
const announced = valid['response-capabilities-personal'];
assert.equal(shape({ ...announced, result: { ...announced.result, capabilities: [...announced.result.capabilities, SPACE_RIGHTS_EXTENSION] } }), false);

// L'état publié est corrélé à la lecture et à la session authentifiée, y compris après retrait.
{
  const { contract: version, request_id, instance_id, result: rights } = valid['response-rights-read'];
  const read = { contract: version, extension: DEVICE_RIGHTS_EXTENSION, request_id, instance_id };
  const reply = { ...read, rights };
  const inspect = (response, request = read) => validateDeviceRights(contract, request, response, rights);
  const revoked = { ...rights, state: 'revoked', permissions: [], generation: 2 };
  for (const value of [rights, revoked]) {
    assert.deepEqual(inspect({ ...read, rights: value }), { valid: true, code: null, rights: value });
  }
  for (const key of ['account_id', 'session_id', 'device_id', 'instance_id']) {
    assert.equal(inspect({ ...read, rights: { ...rights, [key]: 'other-id' } }).code, 'result_scope');
  }
  for (const key of Object.keys(read)) assert.equal(inspect({ ...reply, [key]: 'other-id' }).code, 'result_correlation');
  const wrong = { ...read, extension: SPACE_RIGHTS_EXTENSION };
  assert.equal(inspect({ ...wrong, rights }, wrong).valid, false);
  assert.equal(inspect(reply, { ...read, device_id: rights.device_id }).valid, false);
  for (const value of [null, [], read, { ...reply, extra: true }, { ...reply, rights: null },
    { ...reply, rights: { ...revoked, permissions: ['server.read'] } },
    { ...reply, rights: { ...rights, permissions: [] } }, { ...reply, rights: { ...rights, generation: 0 } }]) {
    assert.equal(inspect(value).valid, false);
  }
  assert.equal(shape({ ...announced, result: { ...announced.result, capabilities: [...announced.result.capabilities, DEVICE_RIGHTS_EXTENSION] } }), false);
}

// Horaire : le dernier intervalle représentable passe, et chaque paramètre compte dans l'empreinte.
const daily = valid['request-schedule-create-daily'];
const timed = timing => ({ ...daily, body: { ...daily.body, timing: { ...daily.body.timing, ...timing } } });
const hours = Math.floor((LIMITS.scheduleEndMs - daily.body.timing.first_at_ms) / 3_600_000);
assert.equal(contract.validateMessage(timed({ repeat: { kind: 'hourly', hours } })).valid, true);
assert.equal(contract.validateMessage(timed({ repeat: { kind: 'hourly', hours: hours + 1 } })).code, 'schedule_interval');
for (const time_zone of ['UTC', 'Etc/GMT+1', 'America/Argentina/Buenos_Aires']) assert.equal(contract.validateMessage(timed({ time_zone })).valid, true);
for (const time_zone of ['', '+01:00', 'Europe/', '/etc/localtime', '../UTC', 'Europe/Paris\n']) assert.equal(contract.validateMessage(timed({ time_zone })).code, 'invalid_shape');
const digests = [daily, timed({ first_at_ms: daily.body.timing.first_at_ms + 1 }), timed({ time_zone: 'UTC' }), timed({ repeat: { kind: 'once' } }),
  { ...daily, body: { ...daily.body, expected_revision: 2 } }, { ...daily, body: { ...daily.body, deployment_id: 'deployment-02' } }].map(contract.parametersDigest);
assert.equal(new Set(digests).size, digests.length);
assert.equal(contract.parametersDigest({ ...daily, request_id: 'request-retry-01', rights_generation: 2 }), digests[0]);

// Fournisseur local : HTTP ne vise que la machine du serveur, par son adresse littérale.
const configured = valid['request-providers-configure-default'];
const toward = destination => contract.validateMessage({ ...configured, body: { ...configured.body, providers: configured.body.providers.map((item, index) => index ? item : { ...item, destination }) } });
for (const address of ['http://127.0.0.1', 'http://127.255.0.9:65535/v1', 'http://[::1]:11434/v1']) assert.equal(toward(address).valid, true, address);
for (const address of ['http://localhost:11434/v1', 'http://10.0.0.1/v1', 'http://[fd00::1]/v1', 'http://127.0.0.1.example.test/v1', 'http://127.1/v1', 'http://127.0.0.01/v1', 'http://127.0.0.256/v1', 'http://127.0.0.1:0/v1', 'http://127.0.0.1:65536/v1', 'http://127.0.0.1:/v1', 'http://[::ffff:127.0.0.1]/v1']) assert.equal(toward(address).code, 'insecure_destination', address);

// Suspension, reprise et horaire effacé : chaque paramètre compte, et l'opération aussi. Elles voyagent scellées.
const changesOf = ['request-deployment-suspend', 'request-deployment-resume', 'request-schedule-clear'].map(name => valid[name]);
const changed = changesOf.flatMap(request => [{}, { deployment_id: 'deployment-02' }, { expected_revision: 2 }]
  .map(change => contract.parametersDigest({ ...request, body: { ...request.body, ...change } })));
assert.equal(new Set(changed).size, changed.length);
for (const request of changesOf) {
  assert.equal(contract.parametersDigest({ ...request, request_id: 'request-retry-01', rights_generation: 2 }), contract.parametersDigest(request));
  assert.equal(contract.validateMessage({ ...valid['sealed-request'], operation: request.operation }).valid, true);
}

// Lancement : une répétition garde l'empreinte, et chaque paramètre y compte.
const launch = valid['request-run-launch'];
assert.equal(contract.parametersDigest({ ...launch, request_id: 'request-retry-01', rights_generation: 2 }), contract.parametersDigest(launch));
const variants = [{}, { deployment_id: 'deployment-02' }, { expected_revision: 2 }].map(change => contract.parametersDigest({ ...launch, body: { ...launch.body, ...change } }));
assert.equal(new Set(variants).size, variants.length);
// Seul un résultat sûr libère le lancement suivant, quel que soit l'ordre des réponses.
const lost = { request: launch, response: null };
const found = { request: valid['request-operation-read-launch'], response: valid['response-operation-read-launch'] };
const refused = { request: launch, response: valid['error-launch-deployment-busy'] };
for (const attempts of [[lost, found], [found, lost], [refused, refused]]) assert.equal(contract.inspectRelaunch(attempts).valid, true);
for (const attempts of [[lost, refused], [refused, lost], [lost, lost]]) assert.equal(contract.inspectRelaunch(attempts).code, 'outcome_unknown');
assert.equal(contract.inspectRelaunch([]).code, 'validation_failed');
// Le lancement voyage dans une enveloppe scellée.
assert.equal(contract.validateMessage({ ...valid['sealed-request'], operation: 'run.launch' }).valid, true);

// Inventaire : la borne est celle du message. Un cas courant tient avec les listes pleines, un dépassement est refusé.
const inventory = valid['response-inventory-read'];
const contextual = valid['response-inventory-context'];
const lookup = { ...valid['request-inventory-read'], body: { publication_source: valid['request-publication-begin'].body.source } };
const resolved = structuredClone(inventory);
const authorizeLookup = rights => contract.authorizeRequest(lookup, {
  actor: { ...rights, kind: 'session', active: true }, binding: { ...rights, usage: 'personal' },
  rights, capabilities: ['macro-server-inventory-1'],
});
assert.equal(authorizeLookup(resolved.result.rights).valid, true);
resolved.result.publication_target = { kind: 'update', deployment_id: 'deployment-restored', expected_revision: 4 };
assert.equal(contract.validateExchange(lookup, resolved).valid, true);
assert.equal(contract.validateExchange(lookup, inventory).code, 'result_correlation');
assert.equal(contract.validateExchange(valid['request-inventory-read'], resolved).code, 'result_correlation');
for (const missing of ['deployments.read', 'deployments.publish', 'deployments.activate']) {
  const denied = structuredClone(resolved);
  denied.result.rights.permissions = denied.result.rights.permissions.filter(right => right !== missing);
  if (missing === 'deployments.read') denied.result.deployments = null;
  assert.equal(authorizeLookup(denied.result.rights).code, 'forbidden');
  assert.equal(contract.validateMessage(denied).code, 'inventory_rights');
}
resolved.result.publication_target.mandate_id = 'mandate-private';
assert.equal(contract.validateMessage(resolved).code, 'invalid_shape');
assert.equal(contract.validateExchange(valid['request-inventory-read'], contextual).code, 'result_correlation');
assert.equal(contract.validateExchange(valid['request-inventory-context'], inventory).code, 'result_correlation');
for (const name of ['https://provider.example', 'provider-demo · /tmp/model', 'provider-demo · sk-abcdefghijklmnop']) {
  const response = structuredClone(contextual);
  response.result.deployments[0].launch_context.models = [name];
  assert.equal(contract.validateMessage(response).code, 'invalid_shape');
}
const withoutDeploymentRights = structuredClone(contextual);
withoutDeploymentRights.result.deployments = null;
withoutDeploymentRights.result.rights.permissions = ['server.read', 'runs.read'];
assert.equal(contract.validateMessage(withoutDeploymentRights).code, 'inventory_rights');
delete withoutDeploymentRights.result.runs[0].deployment_id;
assert.equal(contract.validateExchange(valid['request-inventory-context'], withoutDeploymentRights).valid, true);
const listed = (count, text) => {
  const { deployments: [deployment], runs: [run] } = inventory.result;
  const each = make => Array.from({ length: count }, (_, index) => make(String(index).padStart(4, '0')));
  return { ...inventory, result: { ...inventory.result,
    deployments: each(id => ({ ...deployment, deployment_id: `deployment-${id}`, mandate_id: `mandate-${id}`, active_run_id: `run-${id}` })),
    runs: each(id => ({ ...run, run_id: `run-${id}`, report_summary: text })) } };
};
assert.equal(contract.validateMessage(listed(128, 'a'.repeat(200))).valid, true);
assert.equal(contract.validateMessage(listed(128, '漢'.repeat(200))).valid, true);
assert.equal(contract.validateMessage(listed(128, '😀'.repeat(200))).code, 'message_too_large');
assert.equal(contract.validateMessage(listed(129, null)).code, 'invalid_shape');
for (const text of ['', 'a'.repeat(201), 'deux\nlignes']) assert.equal(contract.validateMessage(listed(1, text)).code, 'invalid_shape');
assert.equal(contract.validateMessage({ ...valid['sealed-request'], operation: 'inventory.read' }).valid, true);

// Détail : une page coupée compte des caractères, avance toujours et ne porte ni chemin ni secret.
const detail = valid['response-run-read'];
const cutAt = (text, next) => contract.validateMessage({ ...detail, result: { ...detail.result, next,
  parts: [{ ...detail.result.parts[0], text, complete: false }] } });
assert.equal(cutAt('😀é', { part: 0, offset: 2 }).valid, true);
for (const [text, next] of [['😀é', { part: 0, offset: 3 }], ['😀é', null], ['😀é', { part: 1, offset: 0 }], ['', { part: 0, offset: 0 }]]) {
  assert.equal(cutAt(text, next).code, 'detail_order');
}
for (const text of ['Lu dans /home/alice/notes', 'ghp_abc', 'a'.repeat(98305)]) assert.equal(cutAt(text, { part: 0, offset: [...text].length }).code, 'invalid_shape');
assert.equal(contract.validateMessage({ ...valid['sealed-request'], operation: 'run.read' }).valid, true);

// Pilotage : une répétition garde l'empreinte, et chaque paramètre y compte, réponse et sel compris.
const [stop, answer, approval] = ['request-run-stop', 'request-question-answer', 'request-approval-accept'].map(name => valid[name]);
const altered = (request, change) => ({ ...request, body: { ...request.body, ...change } });
const salt = Buffer.alloc(32, 9).toString('base64url');
const other = { run_id: 'run-0002', thread_id: 'thread-other-01', request_id: 'human-request-99', answer_salt: salt };
const changes = Object.entries(other).map(([key, value]) => ({ [key]: value }));
for (const [request, variants] of [[stop, changes.slice(0, 1)], [answer, [...changes, { answer: { kind: 'decline' } }]], [approval, [...changes, { answer: { kind: 'refuse' } }]]]) {
  assert.equal(contract.parametersDigest({ ...request, request_id: 'request-retry-01', rights_generation: 2 }), contract.parametersDigest(request));
  const all = [{}, ...variants].map(change => contract.parametersDigest(altered(request, change)));
  assert.equal(new Set(all).size, all.length);
  assert.equal(contract.validateMessage({ ...valid['sealed-request'], operation: request.operation }).valid, true);
}
// Accepter et refuser ont la même taille : l'enveloppe scellée ne trahit pas la décision.
assert.equal(canonicalJson(approval).length, canonicalJson(altered(approval, { answer: { kind: 'refuse' } })).length);
// La borne d'une réponse compte les octets, pas les caractères.
const text = value => contract.validateMessage(altered(answer, { answer: { kind: 'text', text: value } }));
assert.equal(text('a'.repeat(16384)).valid, true);
assert.equal(text('é'.repeat(8193)).code, 'invalid_input');
// Ni réponse, ni décision, ni sel dans un reçu, quel que soit son état.
for (const message of Object.values(valid)) {
  const receipt = message.result?.receipt;
  if (!['question.answer', 'approval.resolve'].includes(receipt?.operation)) continue;
  const stored = canonicalJson(receipt);
  for (const secret of [answer.body.answer.text, answer.body.answer_salt, approval.body.answer_salt, '"answer"', 'accept', 'refuse', 'decline']) assert.ok(!stored.includes(secret));
  for (const leak of [{ answer: { kind: 'refuse' } }, { answer_salt: salt }, { comment: 'texte' }]) {
    assert.equal(shape({ ...message, result: { ...message.result, receipt: { ...receipt, ...leak } } }), false);
    if (receipt.result) assert.equal(shape({ ...message, result: { ...message.result, receipt: { ...receipt, result: { ...receipt.result, ...leak } } } }), false);
  }
}

// Connexions MCP : elles voyagent scellées, et le secret garde des bornes qu'un en-tête peut porter.
const added = valid['request-connections-add'];
const secret = value => contract.validateMessage(altered(added, { secret: value })).valid;
for (const value of ['a', 'Basic abc', 'a'.repeat(8192)]) assert.equal(secret(value), true);
for (const value of ['', ' a', 'a ', 'a\nb', 'clé', 'a'.repeat(8193)]) assert.equal(secret(value), false);
for (const operation of Object.keys(OPERATIONS).filter(name => name.startsWith('connections.'))) {
  assert.equal(contract.validateMessage({ ...valid['sealed-request'], operation }).valid, true);
  assert.equal(OPERATIONS[operation].plane, 'instance');
}

// Bornes et domaine canonique.
assert.equal(canonicalJson({ b: [1, null], a: 'é' }), '{"a":"é","b":[1,null]}');
for (const value of [1.5, NaN, undefined, '\ud800', 2 ** 53]) assert.throws(() => canonicalJson(value), TypeError);
// Un serveur peut annoncer toutes ses fonctions à la fois.
const every = structuredClone(valid['response-capabilities-providers']);
every.result.capabilities = read('schema.json').$defs.capability.enum;
assert.equal(contract.validateMessage(every).valid, true);
const chunk = valid['request-publication-chunk-first'];
const sized = async bytes => {
  const data = Buffer.alloc(bytes, 7);
  const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', data)).toString('hex');
  return { ...chunk, body: { ...chunk.body, bytes, sha256, data: data.toString('base64') } };
};
assert.equal(contract.validateMessage(await sized(LIMITS.chunkBytes)).valid, true);
assert.equal(contract.validateMessage(await sized(LIMITS.chunkBytes + 1)).valid, false);
const sealed = valid['sealed-request'];
const largest = Buffer.alloc(LIMITS.messageBytes + 16).toString('base64');
assert.equal(contract.validateMessage({ ...sealed, ciphertext: largest }).valid, true);
for (const value of [null, undefined, 1, {}, [], 'text']) assert.deepEqual(contract.validateMessage(value), { valid: false, code: 'invalid_shape' });

// Cloisonnement : aucun message ne change de protocole, aucune capacité n'entre dans v2.
for (const [name, message] of Object.entries(valid)) assert.equal(validateV2(message).valid, false, `v2 accepted ${name}`);
let foreign = 0;
for (const root of ['../fixtures/valid/', '../../v1/fixtures/valid/']) {
  for (const name of files(root)) { assert.equal(contract.validateMessage(read(root + name)).valid, false, root + name); foreign++; }
}
assert.ok(foreign > 0);
const active = readFileSync(new URL('../schema.json', import.meta.url), 'utf8') + readFileSync(new URL('../schema-set.json', import.meta.url), 'utf8');
assert.ok(!active.includes('macro-server'));

console.log(`Macro Server: ${Object.keys(valid).length} valid and ${Object.keys(invalid).length} rejected messages, ${manifest.exchanges.length} exchanges, ${scenarios.length} scenarios, ${foreign} v1/v2 messages kept separate.`);
