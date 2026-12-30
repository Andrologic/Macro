// Personal reports of the recipe `service.sh`, with two local models.
// The VM uses synthetic models. Native IPC can also use two local inference servers.
// Publications go through the code of Desktop, over the channel it is given.
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ArchitectPublication, type Review } from '../../../src/services/architectPublication';
import { withPublicationTransfer } from '../../../src/services/architectPublicationTransfer';
import { desktopServerContract } from '../../../src/services/macroPilot/macroServerContract';
import { ServerProviders, type ServerProvidersPort } from '../../../src/services/macroPilot/serverProviders';

// Shell builtins only. A missing utility must never count as a refused write.
const PROBE = 'test "$PWD" = /workspace && test ! -r /etc/passwd && ! (printf bad > forbidden) && test ! -e forbidden && printf "write-%s" denied';
const MODEL = 'synthetic-model';
const SETTINGS = '{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}';
/** Model that each version names. The first one leaves the choice to the space.
 * The last two are later versions of the first system: the text of a report tells
 * which version produced it. */
const REPORTS: Record<string, { explicit: boolean; system: string; number: number }> = {
  default: { explicit: false, system: 'default', number: 1 },
  explicit: { explicit: true, system: 'explicit', number: 1 },
  confined: { explicit: false, system: 'confined', number: 1 },
  updated: { explicit: true, system: 'default', number: 2 },
  latest: { explicit: false, system: 'default', number: 3 },
};

/** Lists the folder of the run, then submits the report. Counts every request,
 * even one that it refuses: any contact is a departure. */
function localModel(name: string, key: string, signal?: AbortSignal) {
  let calls = 0;
  let waiting = 0;
  let gate: Promise<void> | undefined;
  let open: (() => void) | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, development: false,
    async fetch(request, server) {
      calls++;
      if (gate) {
        // A call held on purpose lasts until its release, or until the client leaves.
        server.timeout(request, 0);
        waiting++;
        await Promise.race([gate, new Promise(resolve => request.signal.addEventListener('abort', resolve))]);
        waiting--;
        if (request.signal.aborted) return new Response(null, { status: 499 });
      }
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/chat/completions'
        || request.headers.get('authorization') !== `Bearer ${key}`) return new Response(null, { status: 403 });
      const { model, stream, messages } = await request.json() as Wire;
      const sent = JSON.stringify(messages);
      const denied = sent.includes('write-denied');
      const orders = /orders\W+(\d+)/.exec(sent)?.[1];
      // The first step gets the confirmed input. After the probe the agent gets its output.
      if (model !== MODEL || !stream || (!orders && !denied) || !sent.includes('Report the orders.')
        || !sent.includes('Count every order once.')) return new Response(null, { status: 400 });
      const listed = messages.some((message: Wire) => message.role === 'tool');
      const [id, tool, input] = listed
        ? ['submit-1', 'agsdl_submit_result', { results: { report: denied ? 'write denied' : `${orders} orders, from the ${name} model` } }]
        : ['list-1', 'list', { path: '.' }];
      const chunk = { choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [
        { index: 0, id, function: { name: tool, arguments: JSON.stringify(input) } }] } }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  signal?.addEventListener('abort', () => {
    open?.();
    void server.stop(true);
  }, { once: true });
  return {
    name, key, model: MODEL, destination: `http://127.0.0.1:${server.port}/v1`, calls: () => calls, waiting: () => waiting,
    hold(held: boolean) {
      open?.();
      gate = held ? new Promise(resolve => { open = resolve; }) : undefined;
    },
  };
}

interface Desktop {
  signal?: AbortSignal;
  endpoints?: { destination: string; model: string }[];
  relayOrigin: string;
  device: { account_id: string; session_id: string; device_id: string };
  settingsPort(): Promise<ServerProvidersPort>;
  /** One complete request, sealed, and the whole opened answer. */
  exchange(request: Wire): Promise<Wire>;
  /** The same for an operation and its body. */
  ask(operation: string, body: Wire): Promise<Wire>;
  /** Archive of the shared report, with this `model` for its agent. */
  archive(model: Wire, command?: string): Promise<Uint8Array>;
}

export function reportCommands(desktop: Desktop): Record<string, (input: Wire) => Promise<unknown>> {
  const simulated: ReturnType<typeof localModel>[] = [];
  let models: { name: string; key: string; model: string; destination: string }[] = [];
  const reports = new Map<string, { publication: ArchitectPublication; review: Review; runId?: string; launchId?: string }>();
  const version = (report: string) => ({ blueprintId: `report-${REPORTS[report].system}`, number: REPORTS[report].number });
  /** Revision in force of each system, and the first departure of its schedule. */
  const installed = new Map<string, { deployment_id: string; revision: number }>();
  const dueAt = new Map<string, number>();
  const manual = new Set<string | undefined>();
  const nameOf = (destination: string | null) => models.find(item => item.destination === destination)?.name ?? destination;
  const approvals = (review: Review) => review.plan.permissions.flatMap(item => item.approval_id ?? []);

  function known(report: string) {
    const found = reports.get(report);
    if (!found) throw new Error(`no plan for ${report}`);
    return found;
  }
  async function send(operation: string, body: Wire) {
    const answer = await desktop.ask(operation, body);
    return answer.type === 'error' ? { error: answer.code } : answer.result;
  }
  const inventory = async () => {
    const result = await send('inventory.read', {});
    if (result.error) throw new Error(`inventory: ${result.error}`);
    return result;
  };

  const commands: Record<string, (input: Wire) => Promise<unknown>> = {
    /** Declare both models as the settings of Desktop do. The first is the default. */
    async models() {
      models = ['first', 'second'].map((name, index) => {
        const key = `synthetic-key-local-${name}-000${index + 5}`;
        if (desktop.endpoints) return { name, key, ...desktop.endpoints[index] };
        const server = localModel(name, key, desktop.signal);
        simulated.push(server);
        return server;
      });
      const service = new ServerProviders(await desktop.settingsPort());
      await service.refresh();
      for (const { name, key, destination, model } of models) {
        const draft = { alias: name, protocol: 'chat-completions' as const, destination, models: [model], makeDefault: false };
        if (!await service.add(draft, key)) throw new Error(`${name}: ${service.snapshot().notice}`);
      }
      const { settings } = service.snapshot();
      if (JSON.stringify(settings).includes('synthetic-key-')) throw new Error('secret in read');
      return [settings?.default_model, ...settings?.connections.map(item => item.state) ?? []];
    },
    /** Send a version and read its plan: its provider, and each local address to approve. */
    async propose({ report }) {
      const capabilities = await desktop.ask('capabilities.read', {});
      const { binding, permissions, generation } = await desktop.settingsPort();
      const { explicit } = REPORTS[report];
      const expected = models[explicit ? 1 : 0];
      const command = report === 'confined' ? PROBE : undefined;
      const archive = await desktop.archive(explicit ? { name: `second/${expected.model}` } : {}, command);
      const port = withPublicationTransfer({
        ...desktop.device, contract: desktopServerContract, server: 'Recipe', relayOrigin: desktop.relayOrigin,
        instance_id: binding.instance_id as string, space_id: binding.space_id as string, library_id: 'library-recipe',
        permissions, rights_generation: generation, capabilities, now: Date.now, id: () => crypto.randomUUID(),
        describe: () => ({ configuration: { start_message: null, inputs: [], connections: [] },
          scripts: command ? [{ component: 'flow/steps/probe', command }] : [],
          missing: [{ key: 'orders', type: 'number' }], requiresMessage: false,
          target: installed.get(REPORTS[report].system) ?? null }),
        exchange: desktop.exchange,
      }, async () => ({ archive, settings: new TextEncoder().encode(SETTINGS) }));
      const publication = new ArchitectPublication(port, new Map());
      const prepared = await publication.prepare(version(report), new Map([['orders', '3']]));
      if (prepared.kind !== 'ready') return prepared;
      reports.set(report, { publication, review: prepared.review });
      const { plan } = prepared.review;
      if (desktop.endpoints && (plan.models.length !== 1 || plan.models[0].model_id !== expected.model
        || plan.models[0].destination !== expected.destination)) throw new Error('unexpected inference destination or model');
      return [plan.models.map(item => item.provider_id), plan.permissions.filter(item => item.approval_id)
        .map(item => [item.capability, item.component, nameOf(item.destination)]).sort()];
    },
    /** Confirm with no approval, network alone, or the approvals of another report.
     * Desktop must refuse to send it, and the server must refuse it too. */
    async refuse({ report, approved, networkOnly }) {
      const { publication, review } = known(report);
      const given = networkOnly ? approvals(review).filter(id => !review.commands.has(id))
        : approved ? approvals(known(approved).review) : [];
      const local = await publication.confirm(version(report), review, given);
      const { plan, plan_sha256 } = review;
      const remote = await send('publication.confirm', {
        operation_id: crypto.randomUUID(), publication_id: plan.publication_id, plan_id: plan.plan_id, plan_sha256,
        deployment_id: plan.deployment.deployment_id, expected_revision: plan.deployment.base_revision,
        approvals: given, confirmation: 'activate_deployment',
      });
      return [local.kind === 'rejected' ? local.code : local.kind,
        remote.error ?? [remote.receipt.state, remote.receipt.failure]];
    },
    /** Give the approvals of this plan. */
    async approve({ report }) {
      const { publication, review } = known(report);
      const state = await publication.confirm(version(report), review, approvals(review));
      return state.kind === 'rejected' ? state : state.kind;
    },
    /** Prepare a version and confirm its plan at once, over the revision in force of
     * its system. Tell whether the deployment stays suspended. */
    async publish({ report }) {
      const plan = await commands.propose({ report });
      if (!Array.isArray(plan)) return plan;
      const { publication, review } = known(report);
      const state = await publication.confirm(version(report), review, approvals(review));
      if (state.kind !== 'applied') return state;
      const { deployment_id, next_revision } = review.plan.deployment;
      installed.set(REPORTS[report].system, { deployment_id, revision: next_revision });
      return [state.kind, state.suspended];
    },
    async launch({ report }) {
      const found = known(report);
      const { deployment_id, next_revision } = found.review.plan.deployment;
      const operation_id = crypto.randomUUID();
      const result = await send('run.launch', { operation_id, deployment_id, expected_revision: next_revision });
      if (result.error) return result.error;
      found.launchId = operation_id;
      found.runId = result.receipt.result?.run_id;
      manual.add(found.runId);
      return result.receipt.state;
    },
    /** Send the last launch again, as a device that lost its answer does. */
    async repeat({ report }) {
      const { review, runId, launchId } = known(report);
      const { deployment_id, next_revision } = review.plan.deployment;
      const result = await send('run.launch', { operation_id: launchId, deployment_id, expected_revision: next_revision });
      return result.error ?? [result.receipt.state, result.replayed, result.receipt.result?.run_id === runId];
    },
    /** Hold or release the answers of both models. */
    async holdModels({ held }) { for (const model of simulated) model.hold(held); },
    async heldCalls() { return simulated.reduce((total, model) => total + model.waiting(), 0); },
    /** Suspend or resume the revision in force. */
    async change({ report, operation }) {
      const target = installed.get(REPORTS[report].system)!;
      const result = await send(`deployment.${operation}`, {
        operation_id: crypto.randomUUID(), deployment_id: target.deployment_id, expected_revision: target.revision });
      return result.error ?? result.receipt.state;
    },
    /** State, revision and schedule of a deployment, as the next Desktop shows them. */
    async deployment({ report }) {
      const { system } = REPORTS[report];
      const found = (await inventory()).deployments.find((item: Wire) => item.deployment_id === installed.get(system)?.deployment_id);
      const next = found?.schedule?.next_at_ms;
      return [found?.state, found?.revision, next === undefined ? 'manual' : next === dueAt.get(system) ? 'kept' : next > Date.now() ? 'next' : 'late'];
    },
    /** The report as the inventory shows it: result of the deployment, then its run. */
    async report({ report }) {
      const { review, runId } = known(report);
      const { deployments, runs } = await inventory();
      const deployment = deployments.find((item: Wire) => item.deployment_id === review.plan.deployment.deployment_id);
      const run = runs.find((item: Wire) => item.run_id === runId);
      return [deployment?.last_result ?? null, run?.status ?? null, run?.label ?? null, run?.report_summary ?? null];
    },
    /** Change the same deployment through the sealed channel. Check each receipt
     * independently, and inspect what the next Desktop inventory would show. */
    async lifecycle({ report }) {
      const { deployment_id, next_revision } = known(report).review.plan.deployment;
      const due = Date.now() + 3_600_000;
      const seen = [];
      for (const operation of ['schedule.create', 'deployment.suspend', 'deployment.resume', 'schedule.clear']) {
        const operation_id = crypto.randomUUID();
        const body = { operation_id, deployment_id, expected_revision: next_revision,
          ...(operation === 'schedule.create' && { timing: { first_at_ms: due, time_zone: 'Europe/Paris', repeat: { kind: 'daily' } } }) };
        const written = await send(operation, body);
        if (written.receipt?.state !== 'applied') throw new Error(operation + ': ' + (written.error ?? written.receipt?.failure));
        const read = await send('operation.read', { operation_id, operation });
        if (read.receipt?.state !== 'applied' || read.receipt.operation_id !== operation_id) throw new Error(operation + ': receipt');
        const found = (await inventory()).deployments.find((item: Wire) => item.deployment_id === deployment_id);
        seen.push([found.state, found.schedule === null ? 'manual' : found.schedule.next_at_ms === due ? 'daily' : 'moved']);
        if (operation === 'deployment.suspend') {
          const denied = await send('run.launch', { operation_id: crypto.randomUUID(), deployment_id, expected_revision: next_revision });
          // The internal deployment_suspended reason is mapped to the public wire code.
          if (denied.error !== 'validation_failed') throw new Error('unexpected launch result: ' + (denied.error ?? denied.receipt?.state));
        }
      }
      return seen;
    },
    async schedule({ report, seconds = 15 }) {
      const { deployment_id, next_revision } = known(report).review.plan.deployment;
      const first_at_ms = Date.now() + seconds * 1_000;
      dueAt.set(REPORTS[report].system, first_at_ms);
      const result = await send('schedule.create', {
        operation_id: crypto.randomUUID(), deployment_id, expected_revision: next_revision,
        timing: { first_at_ms, time_zone: 'Europe/Paris', repeat: { kind: 'daily' } },
      });
      return [result.receipt?.state, result.receipt?.result?.first_at_ms === first_at_ms];
    },
    // Observe the models without sending any device request while the relay is offline.
    async modelCalls() { return simulated.map(item => item.calls()); },
    async scheduledReport({ report }) {
      const { runs, deployments } = await inventory();
      const scheduled = runs.filter((item: Wire) => !manual.has(item.run_id));
      const id = known(report).review.plan.deployment.deployment_id;
      const next = deployments.find((item: Wire) => item.deployment_id === id)?.schedule?.next_at_ms;
      return [scheduled.length, scheduled[0]?.status, scheduled[0]?.report_summary, next > Date.now()];
    },
    /** Deployments and runs of the space, then the requests that each model received. */
    async departures() {
      const { deployments, runs } = await inventory();
      return [deployments.length, runs.length, ...simulated.map(item => item.calls())];
    },
  };
  return commands;
}
