// Personal instance for the Desktop journey. It speaks HTTPS and HPKE like the
// Rust producer, but its engine, its deployments and its questions are doubles.
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual, type KeyObject } from 'node:crypto';
import capabilitiesFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/response-capabilities-control.json';
import prepareFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-ready.json';
import { associationTranscript, CONTRACT, sealedAssociatedData, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { syntheticProviders } from '../../../src/services/macroPilot/serverProviders.testSupport';
import { keyPair, open, seal } from './hpke';
import { PREFIX, proofBytes, type Proof, type TestRelay } from './relay';

const HOUR = 60 * 60_000;
const id = (kind: string) => `${kind}-${randomUUID()}`;
const iso = (time = Date.now()) => new Date(time).toISOString();
function lifetime(start: 'issued_at' | 'observed_at' | 'validated_at' | 'prepared_at', duration: number) {
  const now = Date.now();
  return { [start]: iso(now), expires_at: iso(now + duration) };
}
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const signingKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, x: publicKey.export({ format: 'jwk' }).x! };
};
class Refused extends Error {}
type Failure = { failure: string };

export class TestSpace {
  readonly providers = syntheticProviders();
  readonly secret = randomBytes(32).toString('base64url');
  /** Clear requests that reached the instance, in order. */
  readonly requests: Wire[] = [];
  /** Texts that the double of the MCP service received. */
  readonly delivered: string[] = [];
  private readonly origin = { version: 1, started_at_ms: Date.now(), deployment_id: id('deployment') };
  readonly run = { run_id: id('run'), label: 'daily-summary', status: 'active' as string };
  /** Whole report, given in two pages once the run is over. */
  readonly report = `Synthèse du jour disponible\n${'Ligne du rapport. '.repeat(40)}\nFin du rapport 😀`;
  deleted = false;
  question: Wire | null = { request_id: id('request'), thread_id: 'thread-' + sha256(Buffer.from('agent')), kind: 'question', title: 'Quel jour ?' };
  private readonly asked = this.question!;
  readonly deployments: Wire[] = [];
  private readonly receipts = new Map<string, Wire>();
  private readonly mandates = new Map<string, Wire>();
  private readonly transfers = new Map<string, Wire>();
  private readonly plans = new Map<string, Wire>();
  private readonly machine = signingKey();
  private readonly space = signingKey();
  private readonly encryption = keyPair();
  private readonly stopping = new AbortController();
  private binding!: Wire;
  private rights!: Wire;
  private deviceKey = '';
  private serviceToken?: string;
  private serving: Promise<unknown> = Promise.resolve();

  constructor(private readonly relay: TestRelay) {}

  private async post(path: string, body: Wire, token?: string): Promise<Wire | null> {
    const response = await fetch(this.relay.origin + PREFIX + path, {
      method: 'POST', redirect: 'error', tls: { ca: this.relay.certificate }, signal: this.stopping.signal,
      headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ contract: CONTRACT, ...body }),
    });
    if (response.status === 204) return null;
    if (!response.ok) throw new Refused(`${path}: ${await response.text()}`);
    return await response.json() as Wire;
  }

  /** Publish a new generation through the instance's authenticated channel. */
  async publishAccess(permissions: string[] | null) {
    if (!this.serviceToken) throw new Error('Instance has no session');
    const { account_id, instance_id } = this.binding;
    const rights = { ...this.rights, generation: this.rights.generation + 1,
      state: permissions === null ? 'revoked' : 'granted', permissions: permissions ?? [] };
    const answer = await this.post(`/instances/${instance_id}/messages`, {
      type: 'request', request_id: id('request'), account_id, instance_id, operation: 'rights.publish', body: { rights },
    }, this.serviceToken);
    if (answer?.type !== 'response') throw new Error('Access not published');
    this.rights = rights;
  }

  private prove(key: KeyObject, domain: Proof, challenge: Wire, subject: Wire) {
    return sign(null, proofBytes(domain, this.relay.origin, challenge, subject), key).toString('base64url');
  }

  /** Register an offer and serve from its confirmation on. Returns the link. */
  async offer(): Promise<string> {
    const offer = {
      association_id: id('association'),
      machine: { machine_id: id('machine'), label: 'Serveur de recette', signing_public_key: this.machine.x, platform: 'ubuntu-24.04', architecture: 'aarch64' },
      space: { space_id: id('space'), usage: 'personal', signing_public_key: this.space.x, encryption_public_key: this.encryption.public },
      ...lifetime('issued_at', 10 * 60_000),
    };
    const offer_sha256 = rules.offerDigest(offer);
    const { association_id } = offer;
    const subject = { association_id, offer_sha256, machine_id: offer.machine.machine_id, space_id: offer.space.space_id };
    const challenge = (await this.post('/offers/challenges', {}))!;
    const registered = (await this.post('/offers', { challenge_id: challenge.challenge_id, offer, offer_sha256,
      machine_signature: this.prove(this.machine.privateKey, 'machine-offer-proof', challenge, subject),
      space_signature: this.prove(this.space.privateKey, 'space-offer-proof', challenge, subject) }))!;
    this.serving = this.serve(association_id, registered.offer_token).catch(error => {
      if (!this.stopping.signal.aborted) throw error;
    });
    return `${this.relay.origin}/connect#${new URLSearchParams({ association_id, offer_sha256, secret: this.secret })}`;
  }

  async stop() {
    this.stopping.abort();
    await this.serving;
  }

  private async serve(association: string, token: string) {
    let delivery: Wire | null = null;
    while (!delivery) delivery = await this.post(`/offers/${association}/poll`, {}, token);
    const request: Wire = delivery.message;
    const proof = createHmac('sha256', this.secret).update(associationTranscript(request)).digest();
    const accepted = timingSafeEqual(proof, Buffer.from(request.body.confirmation_hmac, 'hex'));
    const answer = (await this.post(`/offers/${association}/decision`, { delivery_id: delivery.delivery_id, accepted }, token))!;
    ({ binding: this.binding, rights: this.rights } = answer.result.receipt.result);
    this.deviceKey = request.body.device_encryption_public_key;

    const { account_id, instance_id, space_id } = this.binding;
    const path = `/instances/${instance_id}`;
    const subject = { account_id, instance_id, space_id, producer_generation: id('producer') };
    const challenge = (await this.post(`${path}/sessions/challenges`, {}))!;
    const session = (await this.post(`${path}/sessions`, { challenge_id: challenge.challenge_id, subject,
      signature: this.prove(this.space.privateKey, 'service-session-proof', challenge, subject) }))!;
    this.serviceToken = session.session_token;
    for (;;) {
      const next = await this.post(`${path}/deliveries/poll`, {}, session.session_token);
      if (!next) continue;
      const route = `${path}/deliveries/${next.delivery_id}`;
      const message = await this.answer(next.message, next.actor);
      await this.post(`${route}/authorize`, {}, session.session_token);
      await this.post(`${route}/result`, { outcome: 'answered', message }, session.session_token);
    }
  }

  private async answer(envelope: Wire, device: Wire): Promise<Wire> {
    const aad = (value: Wire) => new TextDecoder().decode(sealedAssociatedData(value));
    const request = JSON.parse(open(this.encryption, this.deviceKey, envelope.encapsulated_key, aad(envelope), envelope.ciphertext)) as Wire;
    const actor = { kind: 'session' as const, active: true, account_id: device.account_id, session_id: device.session_id, device_id: device.device_id };
    const checked = rules.validateOpened(envelope, request, { actor, binding: this.binding, deviceEncryptionPublicKey: this.deviceKey, now: Date.now() });
    if (!checked.valid) throw new Error(`refused envelope: ${checked.code}`);
    this.requests.push(request);
    const { request_id, account_id, instance_id, operation } = request;
    const base = { contract: CONTRACT, request_id, account_id, instance_id, operation };
    const providerReply = operation.startsWith('providers.') ? await this.providers.port.sealed(request) : null;
    const result = providerReply ? providerReply.result ?? providerReply.code : this.handle(request, { account_id, session_id: actor.session_id, device_id: actor.device_id });
    const message = typeof result === 'string' ? { ...base, type: 'error', code: result, retryable: false } : { ...base, type: 'response', result };
    const valid = rules.validateExchange(request, message);
    if (!valid.valid) throw new Error(`${operation}: ${valid.code}`);
    const { encapsulated_key: _key, ciphertext: _text, ...header } = envelope;
    const reply: Wire = { ...header, direction: 'response', expires_at: iso(Date.now() + 60_000),
      sender_public_key: this.encryption.public, recipient_public_key: this.deviceKey };
    const sealed = seal(this.encryption, this.deviceKey, aad(reply), JSON.stringify(message));
    return { ...reply, encapsulated_key: sealed.encapsulatedKey, ciphertext: sealed.ciphertext };
  }

  /** A string is the code of a refusal, which leaves no receipt. */
  private handle(request: Wire, actor: Wire): Wire | string {
    const { body, operation } = request;
    switch (operation) {
      case 'rights.read': return this.rights;
      case 'capabilities.read': return { ...structuredClone(capabilitiesFixture.result),
        capabilities: [...capabilitiesFixture.result.capabilities, 'macro-server-providers-1', 'macro-server-details-1'], instance_id: this.binding.instance_id,
        ...lifetime('observed_at', 300_000) };
      case 'inventory.read': return { space_id: this.binding.space_id, server_label: 'Serveur de recette', observed_at: iso(), rights: this.rights,
        ...(body.publication_source && { publication_target: this.publicationTarget(body.publication_source) }),
        deployments: this.deployments, runs: this.deleted ? [] : [{ ...this.run, ...(body.include_context && this.origin),
          report_summary: this.run.status === 'succeeded' ? 'Synthèse du jour disponible' : null, requests: this.question ? [this.question] : [] }], runs_truncated: false };
      case 'run.read': return this.detail(body);
      case 'mandate.read': return { mandate: this.mandates.get(body.deployment_id)!, departures: 'allowed', observed_at: iso() };
      case 'operation.read': {
        const receipt = this.receipts.get(body.operation_id);
        return receipt?.operation === body.operation ? { receipt } : 'not_found';
      }
      case 'publication.chunk': return this.chunk(body);
      case 'publication.status': return this.transfers.get(body.publication_id) ?? 'not_found';
      case 'publication.prepare': return this.prepare(body);
    }
    const stored = this.receipts.get(body.operation_id) ?? null;
    const retry = rules.inspectRetry(stored, request, actor as Parameters<typeof rules.inspectRetry>[2]);
    if (!retry.valid) return retry.code!;
    if (stored) return { receipt: stored, replayed: true };
    const effect = this.apply(request);
    if (typeof effect === 'string') return effect;
    const failure = 'failure' in effect ? effect.failure as string : null;
    const receipt = { operation_id: body.operation_id, operation, actor, instance_id: this.binding.instance_id,
      parameters_sha256: rules.parametersDigest(request), state: failure ? 'rejected' : 'applied', recorded_at: iso(), completed_at: iso(),
      result: failure ? null : effect, failure };
    this.receipts.set(body.operation_id, receipt);
    return { receipt, replayed: false };
  }

  private detail({ run_id, thread_id, cursor }: Wire): Wire | string {
    if (this.deleted || run_id !== this.run.run_id) return 'not_found';
    const over = this.run.status === 'succeeded';
    const content_sha256 = sha256(Buffer.from(JSON.stringify([thread_id, this.run.status, this.delivered])));
    if (cursor && cursor.content_sha256 !== content_sha256) return 'stale_revision';
    const request = { request_id: this.asked.request_id, thread_ids: [this.asked.thread_id], kind: 'question', state: over ? 'resolved' : 'open',
      outcome: over ? 'answered' : null, opened_at_ms: 1_768_028_400_000, closed_at_ms: over ? 1_768_028_700_000 : null, withheld: false };
    const texts = [{ request, section: 'prompt', text: 'Quel jour ?\nPrécisez la semaine.' }, ...(over ? [{ request, section: 'answer', text: this.delivered.at(-1)! }] : [])];
    const whole = over && thread_id === null ? [{ request: null, section: 'report', text: this.report }, ...texts] : texts;
    const parts = whole.map((part, index) => ({ index, offset: 0, redacted: false, complete: true, ...part }));
    const base = { space_id: this.binding.space_id, run_id, thread_id, status: this.run.status, observed_at: iso(), content_sha256 };
    const characters = [...this.report];
    const half = characters.length >> 1;
    if (whole[0].section !== 'report') return { ...base, parts, next: null };
    if (!cursor) return { ...base, parts: [{ ...parts[0], text: characters.slice(0, half).join(''), complete: false }], next: { part: 0, offset: half } };
    return { ...base, parts: [{ ...parts[0], offset: half, text: characters.slice(half).join('') }, ...parts.slice(1)], next: null };
  }

  private apply({ operation, body }: Wire): Wire | Failure | string {
    if (operation === 'question.answer') {
      const { run_id, thread_id, request_id, answer } = body;
      if (!this.question || run_id !== this.run.run_id || request_id !== this.question.request_id) return 'stale_revision';
      // The schema of the MCP service asks for three characters: the engine
      // refuses the text after the operation was recorded, and keeps the question.
      if (answer.kind === 'text' && answer.text.length < 3) return { failure: 'validation_failed' };
      if (answer.kind === 'text') this.delivered.push(answer.text);
      this.question = null;
      this.run.status = 'succeeded';
      return { run_id, thread_id, request_id };
    }
    if (operation === 'publication.begin') {
      const cursor = (file: Wire) => ({ ...file, next_offset: 0, last_chunk: null });
      const transfer = { publication_id: id('publication'), state: 'receiving', archive: cursor(body.archive), settings: cursor(body.settings), expires_at: iso(Date.now() + HOUR) };
      this.transfers.set(transfer.publication_id, transfer);
      this.plans.set(transfer.publication_id, { source: body.source });
      return structuredClone(transfer);
    }
    if (operation === 'publication.confirm') {
      const plan = this.plans.get(body.publication_id)!;
      const { deployment_id, next_revision: revision } = plan.deployment;
      const mandate = { mandate_id: id('mandate'), revision: 1, account_id: plan.account_id, instance_id: plan.instance_id, space_id: plan.space_id,
        deployment_id, deployment_revision: revision, plan_sha256: body.plan_sha256, state: 'active', ...lifetime('validated_at', 24 * HOUR),
        revoked_at: null, applied_through_sequence: 0 };
      this.mandates.set(deployment_id, mandate);
      this.deployments.push({ deployment_id, revision, version: plan.source.version, state: 'active', label: plan.source.system_id,
        plan_sha256: body.plan_sha256, mandate_id: mandate.mandate_id, schedule: null, last_result: null, active_run_id: null });
      return { publication_id: body.publication_id, plan_sha256: body.plan_sha256, mandate,
        deployment: { deployment_id, revision, version: plan.source.version, state: 'active', schedule: 'none', run_started: false } };
    }
    return 'capability_unavailable';
  }

  private chunk(body: Wire): Wire | string {
    const transfer = this.transfers.get(body.publication_id);
    if (!transfer) return 'not_found';
    const data = Buffer.from(body.data, 'base64');
    if (sha256(data) !== body.sha256 || body.offset !== transfer[body.part].next_offset) return 'integrity_failed';
    transfer[body.part].next_offset += data.length;
    transfer[body.part].last_chunk = { offset: body.offset, bytes: data.length, sha256: body.sha256 };
    if (['archive', 'settings'].every(part => transfer[part].next_offset === transfer[part].bytes)) transfer.state = 'complete';
    return structuredClone(transfer);
  }

  private publicationTarget(source: Wire) {
    for (const plan of this.plans.values()) {
      if (plan.source.library_id !== source.library_id || plan.source.system_id !== source.system_id) continue;
      const current = this.deployments.find(item => item.deployment_id === plan.deployment?.deployment_id);
      if (current) return { kind: 'update', deployment_id: current.deployment_id, expected_revision: current.revision };
    }
    return { kind: 'new' };
  }

  private prepare(body: Wire): Wire {
    const transfer = this.transfers.get(body.publication_id)!;
    const { source } = this.plans.get(body.publication_id)!;
    const { account_id, instance_id, space_id } = this.binding;
    const example = structuredClone(prepareFixture.result.plan);
    const plan = { ...example, plan_id: id('plan'), publication_id: body.publication_id, account_id, instance_id, space_id, source,
      deployment: { deployment_id: id('deployment'), base_revision: null, next_revision: 1 },
      version: { ...example.version, archive_bytes: transfer.archive.bytes, archive_sha256: transfer.archive.sha256, settings_sha256: transfer.settings.sha256 },
      configuration_sha256: rules.configurationDigest(body.configuration), connections: [],
      permissions: example.permissions.filter(({ capability }) => capability === 'models' || capability === 'private_files'),
      ...lifetime('prepared_at', HOUR / 2) };
    this.plans.set(body.publication_id, plan);
    return { outcome: 'ready', plan, plan_sha256: rules.planDigest(plan) };
  }
}
