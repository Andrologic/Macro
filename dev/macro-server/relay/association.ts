// Child of the Rust interoperability test. Only synthetic device messages
// travel over the two local pipes. No administrative HTTP endpoint.
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { ServerAssociation } from '../../../src/services/macroPilot/serverAssociation';
import { createOperateServerInboxStore } from '../../../src/stores/operateServerInboxStore';
import { selectOperateServerRows } from '../../../src/services/operateServerInbox';
import { createArchitectLaunchStore } from '../../../src/stores/useArchitectLaunchStore';
import { persistentRevocations, type RevocationStorage } from '../../../src/services/operateRevocationJournal';
import { withPublicationTransfer } from '../../../src/services/architectPublicationTransfer';
import { persistentSchedules } from '../../../src/services/operateScheduleJournal';
import { persistentLaunches } from '../../../src/services/operateLaunchJournal';
import { localRevocation, operateMandates, type MandatePort } from '../../../src/services/operateMandates';
import { operateLaunches } from '../../../src/services/operateLaunches';
import { operateSchedules } from '../../../src/services/operateSchedules';
import { PREFIX, TestRelay } from './relay';

const lines = createInterface({ input: process.stdin });
const input = lines[Symbol.asyncIterator]();
async function receive(): Promise<string> {
  const { done, value } = await input.next();
  if (done) throw new Error('test channel closed');
  return value;
}

// Only the settings IPC is simulated. Reopen SQLite across service restarts.
const directory = mkdtempSync(join(tmpdir(), 'macro-test-architect-'));
const openSettings = (settingsDb: string): RevocationStorage => ({
  async dbGetAppSetting(key) {
    const db = new Database(settingsDb);
    try {
      db.run('CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
      return db.query<{ key: string; value_json: string; updated_at: string }, [string]>(
        'SELECT * FROM app_settings WHERE key = ?').get(key);
    } finally { db.close(); }
  },
  async dbCompareAndSwapAppSetting({ key, valueJson, expectedValueJson }) {
    const db = new Database(settingsDb);
    try {
      const result = expectedValueJson === null
        ? db.run('INSERT OR IGNORE INTO app_settings VALUES (?, ?, CURRENT_TIMESTAMP)', [key, valueJson])
        : db.run('UPDATE app_settings SET value_json = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ? AND value_json = ?',
          [valueJson, key, expectedValueJson]);
      return { applied: result.changes === 1 };
    } finally { db.close(); }
  },
});
const storage = openSettings(join(directory, 'desktop.db'));
const freshStorage = openSettings(join(directory, 'fresh.db'));

// A restarted producer completes one empty poll after acknowledging the revocation.
const spaceRights = process.argv.includes('--space-rights');
let elapsed = 0;
const relayNow = () => Date.now() + elapsed;
const relay = new TestRelay({ pollMs: 1_000, spaceRights, now: relayNow });
try {
  console.log(JSON.stringify([relay.origin, relay.certificate]));
  const fragment = new URLSearchParams(await receive());
  const link = { association_id: fragment.get('association_id')!, offer_sha256: fragment.get('offer_sha256')! };
  const deviceKey = await receive();
  const device = relay.openDevice('account-local');
  const token = relay.deviceToken(device.session_id);
  async function post(route: 'messages' | 'deliveries', message: Wire): Promise<Wire> {
    const response = await fetch(relay.origin + PREFIX + '/device/' + route, {
      method: 'POST', redirect: 'error', tls: { ca: relay.certificate },
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-request-id': message.request_id },
      body: JSON.stringify(message), signal: AbortSignal.timeout(65_000),
    });
    if (response.status !== 200) throw new Error('device exchange failed: ' + response.status);
    return await response.json() as Wire;
  }
  let capabilities: Wire | undefined;
  let rights: Wire | undefined;
  async function sealed(request: Wire): Promise<Wire> {
    console.log(JSON.stringify(request));
    const envelope = JSON.parse(await receive());
    const answer = await post('deliveries', envelope);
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
      if (request.operation === 'association.read') return post('messages', request);
      if (request.operation !== 'association.confirm') {
        const reply = await sealed(request);
        if (request.operation === 'capabilities.read') capabilities = reply;
        if (request.operation === 'rights.read') rights = reply.result;
        return reply;
      }
      return post('messages', request);
    },
  });
  await desktop.open();
  if (desktop.snapshot().phase !== 'review') throw new Error('offer rejected');
  await desktop.confirm();
  const state = desktop.snapshot();
  if (state.phase !== 'online') throw new Error('unexpected association state');
  if (!capabilities || !rights) throw new Error('missing rights');
  const archive = new Uint8Array(Buffer.from(await receive(), 'base64'));
  const approval = process.argv.includes('--approval');
  const settings = new TextEncoder().encode(JSON.stringify({
    schemaVersion: 1, hiddenAgentIds: [], workingFolderMode: 'perExecution',
    ...(approval && { startMessageRequired: false }),
  }));
  let publicationResult: Wire | undefined;
  const port = withPublicationTransfer({
    contract: macroServerContract, capabilities, ...device, instance_id: state.instance,
    library_id: 'library-test', space_id: state.offer.space.space_id, server: 'Test', relayOrigin: relay.origin,
    permissions: rights.permissions, rights_generation: rights.generation,
    now: Date.now, id: () => crypto.randomUUID(),
    describe: () => ({ configuration: { inputs: approval ? [] : [{ key: 'orders', type: 'number', value: '3' }], connections: [], start_message: null },
      missing: [], requiresMessage: false, target: null }),
    async exchange(request: Wire) {
      const reply = await sealed(request);
      if (request.operation === 'operation.read') publicationResult = reply.result.receipt.result;
      if (request.operation === 'publication.confirm') throw new Error('simulated lost reply');
      return reply;
    },
  }, async () => ({ archive, settings }));
  async function restartArchitect() {
    const store = createArchitectLaunchStore(storage);
    await store.getState().bindPublication(port);
    const service = store.getState().publication;
    if (!service) throw new Error('publication journal unavailable');
    return service;
  }
  const publication = await restartArchitect();
  const version = { blueprintId: 'daily-summary', number: 1 };
  const prepared = await publication.prepare(version, new Map());
  if (prepared.kind !== 'ready') throw new Error('plan unavailable: ' + prepared.kind);
  const approvals = prepared.review.plan.permissions.flatMap(item => item.approval_id ?? []);
  const uncertain = await publication.confirm(version, prepared.review, approvals);
  if (uncertain.kind !== 'unknown') throw new Error('lost confirmation was treated as certain');
  const fresh = await restartArchitect();
  if (fresh.pendingVersion(version) !== version.number) throw new Error('lost publication journal');
  const activated = await fresh.receipt(version);
  if ((await restartArchitect()).pendingVersion(version) !== undefined) throw new Error('stale publication journal');
  if (activated.kind !== 'applied') throw new Error('activation failed: ' + (activated.kind === 'rejected' ? activated.code : activated.kind));
  if (!publicationResult || publicationResult.plan_sha256 !== prepared.review.plan_sha256) {
    throw new Error('receipt mismatch');
  }
  const binding = { ...device, origin: relay.origin, instance_id: state.instance,
    space_id: state.offer.space.space_id, generation: rights.generation };
  let connected = true;
  let revokes = 0;
  let revocationStorage: RevocationStorage | undefined;
  const mandatePort: MandatePort = {
    contract: macroServerContract, permissions: rights.permissions,
    capabilities: capabilities.result.capabilities, isCurrent: () => true, sealed,
    async relay(request) {
      const response = await post('messages', request);
      // The relay recorded the intent. Operate must recover it by operation ID.
      if (request.operation === 'mandate.revoke') {
        connected = false;
        revokes++;
        throw new Error('simulated lost revocation reply');
      }
      return response;
    },
  };
  const initialJournal = persistentRevocations(storage, binding, macroServerContract);
  await initialJournal.restore();
  const first = operateMandates(mandatePort, binding, () => connected, initialJournal.journal, () => {}, initialJournal.save);
  const item = await first.read({ ...publicationResult.deployment, label: version.blueprintId,
    schedule: undefined, mandate_id: publicationResult.mandate.mandate_id, plan_sha256: prepared.review.plan_sha256 });
  let scheduledAt: number | undefined;
  if (capabilities.result.capabilities.includes('macro-server-schedules-1')) {
    let submissions = 0;
    let lookups = 0;
    let live = true;
    const schedulePort: MandatePort = {
      async relay() { throw new Error('expected sealed schedule'); },
      contract: macroServerContract, permissions: rights.permissions,
      capabilities: capabilities.result.capabilities, usage: capabilities.result.usage, isCurrent: () => true,
      async sealed(message) {
        const response = await sealed(message);
        if (message.operation === 'schedule.create') {
          submissions++;
          live = false;
          throw new Error('simulated lost schedule reply');
        }
        if (message.operation === 'operation.read') lookups++;
        return response;
      },
    };
    const saved = persistentSchedules(storage, binding, schedulePort);
    await saved.restore();
    const schedules = operateSchedules(schedulePort, binding, () => live, saved.journal, () => {}, Date.now, saved.save);
    // Choose 06:00 or 18:00 UTC, outside repeated hours in Paris. Only a fresh grant can cover tomorrow.
    const hour = 3_600_000;
    const firstAtMs = (spaceRights ? 24 * hour : 0) + (Math.ceil((Date.now() / hour + 1 - 6) / 12) * 12 + 6) * hour;
    const timeZone = 'Europe/Paris';
    await schedules.createDaily(item, { firstAtMs, timeZone });
    const reopened = persistentSchedules(storage, binding, schedulePort);
    await reopened.restore();
    const resumed = operateSchedules(schedulePort, binding, () => true, reopened.journal, () => {}, Date.now, reopened.save);
    const result = await resumed.resume(item);
    if (submissions !== 1 || lookups !== 1 || !result?.scheduleId
      || result.nextAtMs !== firstAtMs || result.timeZone !== timeZone) throw new Error('schedule receipt mismatch');
    scheduledAt = result.nextAtMs;
  }
  if (capabilities.result.capabilities.includes('macro-server-launch-1')) {
    let submissions = 0;
    let lookups = 0;
    let runId: string | undefined;
    let live = true;
    const launchPort: MandatePort = {
      contract: macroServerContract, permissions: rights.permissions,
      capabilities: capabilities.result.capabilities, usage: capabilities.result.usage, isCurrent: () => true,
      async relay() { throw new Error('manual launch requires a sealed message'); },
      async sealed(message) {
        const response = await sealed(message);
        if (message.operation === 'run.launch') {
          submissions++;
          live = false;
          runId = response.result?.receipt?.result?.run_id;
          throw new Error('simulated lost launch reply');
        }
        if (message.operation === 'operation.read') lookups++;
        return response;
      },
    };
    const saved = persistentLaunches(storage, binding, launchPort);
    await saved.restore();
    const initial = operateLaunches(launchPort, binding, () => live, saved.journal, () => {}, Date.now, saved.save);
    await initial.launch(item, () => live, () => true);
    const reopened = persistentLaunches(storage, binding, launchPort);
    await reopened.restore();
    const launches = operateLaunches(launchPort, binding, () => true, reopened.journal, () => {}, Date.now, reopened.save);
    const recovered = await launches.resume(item, () => true);
    if (!recovered || submissions !== 1 || lookups !== 1 || !runId || launches.status(item)?.runId !== runId) {
      throw new Error('launch receipt mismatch');
    }
    if (capabilities.result.capabilities.includes('macro-server-inventory-1')) {
      // Read from a fresh client without local receipts. Only the server can
      // supply the run, its result and the upcoming scheduled departure.
      revocationStorage = freshStorage;
      const cancel = process.argv.includes('--stop-run');
      // The first question has no validator. The second one comes from an MCP server.
      const elicitation = process.argv.includes('--elicitation');
      const question = elicitation || process.argv.includes('--question');
      const expected = elicitation ? 'applied' : 'rejected';
      let questionOperationId: string | undefined;
      let questionReads = 0;
      let questionSubmissions = 0;
      const control = approval ? 'approval.resolve' : 'run.stop';
      let submissions = 0;
      let controlReads = 0;
      const inbox = createOperateServerInboxStore(Date.now, freshStorage);
      const stream = inbox.connect({
        binding, mandates: {
          ...mandatePort, usage: capabilities.result.usage,
          async sealed(request) {
            const answer = await sealed(request);
            if (request.operation === 'question.answer') {
              questionSubmissions++;
              questionOperationId = request.body.operation_id;
              throw new Error('simulated lost question reply');
            }
            if (request.operation === 'operation.read' && request.body.operation === 'question.answer') {
              const receipt = answer.result.receipt;
              if (request.body.operation_id !== questionOperationId || receipt.state !== expected
                || receipt.failure !== (elicitation ? null : 'validation_failed')) throw new Error('unexpected question receipt');
              questionReads++;
            }
            if (request.operation === control) {
              submissions++;
              throw new Error('simulated lost control reply');
            }
            if (request.operation === 'operation.read' && request.body.operation === control) controlReads++;
            return answer;
          },
        },
        async syncRevocations() { /* The producer synchronized at connection. */ },
      });
      if (!await stream.refresh()) throw new Error('inventory refresh failed');
      const state = inbox.inbox.getState();
      const rows = selectOperateServerRows(state, {}, Date.now());
      const deployed = rows.find(row => row.kind === 'deployment');
      let run = rows.find(row => row.kind === 'run' && row.runId === runId);
      if (rows.length !== (elicitation ? 4 : approval || question ? 3 : 2) || state.reads[0].snapshot.runsTruncated !== false
        || !deployed || deployed.deploymentId !== item.deployment_id || deployed.revision !== item.revision
        || deployed.schedule?.nextAtMs !== scheduledAt || run?.kind !== 'run' || run.offline) {
        throw new Error('inconsistent server inventory');
      }
      if (question) {
        const request = rows.find(row => row.kind === 'request');
        if (!request?.canRespond || (request.runId === runId) === elicitation || request.title !== 'Quel jour ?'
          || await stream.answer(request, { kind: 'text', text: 'Lundi' }) !== elicitation) {
          throw new Error('unexpected outcome of the answer');
        }
        if (questionSubmissions !== 1 || questionReads !== 1) throw new Error('question receipt mismatch');
        // Operate refreshes by itself only after a rejection.
        if (elicitation && !await stream.refresh()) throw new Error('inventory refresh failed after the answer');
        const refreshed = selectOperateServerRows(inbox.inbox.getState(), {}, Date.now());
        const settled = refreshed.find(row => row.kind === 'request' && row.key === request.key);
        if (elicitation) {
          const answered = refreshed.find(row => row.kind === 'run' && row.runId === request.runId);
          if (settled || answered?.kind !== 'run' || answered.status !== 'succeeded') {
            throw new Error('the MCP run did not end after the answer');
          }
        } else if (settled?.kind !== 'request' || settled.control?.state !== 'rejected'
          || settled.control.operation_id !== questionOperationId || settled.canRespond) {
          throw new Error('question receipt mismatch');
        }
        run = refreshed.find(row => row.kind === 'run' && row.runId === runId);
        if (run?.kind !== 'run') throw new Error('missing run after question');
      }
      if (cancel) {
        if (run.status !== 'active' || !run.canStop || !await stream.stop(run) || submissions !== 1 || controlReads !== 1) {
          throw new Error('stop receipt mismatch');
        }
      } else if (approval) {
        const request = rows.find(row => row.kind === 'request');
        if (!request?.canApprove || request.runId !== runId || request.title !== 'Préparer le rapport ?'
          || !await stream.answer(request, { kind: 'accept' }) || submissions !== 1 || controlReads !== 1) {
          throw new Error('approval receipt mismatch');
        }
      } else if (deployed.lastResult !== 'succeeded' || run.status !== 'succeeded'
        || run.reportSummary !== 'three orders' || run.canStop) {
        throw new Error('unexpected completed run');
      }
      stream.lost();
      const deployment = () => selectOperateServerRows(inbox.inbox.getState(), {}, Date.now())
        .find(row => row.kind === 'deployment');
      const offline = deployment();
      if (!offline?.offline || !offline.canRevoke || offline.canLaunch || offline.canSchedule) {
        throw new Error('unexpected offline controls');
      }
      // Leave the planner alone with its local grant before the device revokes.
      console.log('offline');
      if (spaceRights) {
        if (await receive() !== 'advance') throw new Error('expected clock advance');
        elapsed = 23 * 3_600_000;
        console.log('advanced');
      }
      if (await receive() !== 'revoke') throw new Error('unexpected offline transition');
      await stream.revoke(offline);
      const pending = deployment();
      if (!pending?.canReadRevocationReceipt || pending.canRevoke || pending.mandate !== 'pending'
        || !await stream.receipt(pending) || deployment()?.mandate !== 'pending') {
        throw new Error('revocation did not remain pending offline');
      }
      stream.close();
    }
  }
  if (!revocationStorage) await first.revoke(item);
  const restored = persistentRevocations(revocationStorage ?? storage, binding, macroServerContract);
  await restored.restore();
  const operate = operateMandates(mandatePort, binding, () => true, restored.journal, () => {}, restored.save);
  const status = () => localRevocation(restored.journal, binding, item);
  if (item.mandateRead.departures !== 'allowed' || revokes !== 1 || !await operate.resume(item) || status() !== 'pending') {
    throw new Error('missing pending revocation');
  }
  console.log(state.instance);
  await receive();
  if (!await operate.resume(item) || status() !== 'pending') throw new Error('reading a page is not an acknowledgement');
  console.log('pending');
  await receive();
  if (!await operate.resume(item) || status() !== 'applied') throw new Error('unconfirmed revocation');
  const machine = state.offer.machine.machine_id;
  relay.authorizeGuests(machine, true);
  const guest = relay.openDevice('guest-local');
  relay.invite(state.instance, 'invitation-local', guest.account_id, relayNow() + 60_000);
  relay.acceptInvitation(guest.session_id, 'invitation-local');
  console.log('accepted');
  if (await receive() !== 'withdraw') throw new Error('expected withdrawal');
  relay.authorizeGuests(machine, false);
  console.log('withdrawn');
  if (await receive() !== 'done') throw new Error('expected end of rehearsal');
} finally {
  lines.close();
  rmSync(directory, { recursive: true, force: true });
  await relay.stop();
}
