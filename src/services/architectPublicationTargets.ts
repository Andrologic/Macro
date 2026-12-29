import { canonicalJson, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { PublicationTransport } from './architectPublication';
import { hasCapability, publicationRequest, type PublicationPort } from './architectPublicationTransfer';
import type { VersionKey } from './ipc/architectLibrary';
import type { LaunchPreview } from './ipc/architectLaunch';
import { PilotClientError } from './macroPilot/clientError';
import { identifier, persistScopedJournal, type RevocationStorage } from './operateRevocationJournal';

export type PublicationPreview = Pick<LaunchPreview, 'startMessageRequired' | 'launchFields' | 'entryPrompt' | 'runInputSchema'> & Partial<Pick<LaunchPreview, 'permissions'>>;
type Description = ReturnType<PublicationTransport['describe']>;
type Deployed = { deployment_id: string; revision: number };

const LIBRARY_KEY = 'macroServer:library:v1';
const MAX_TARGETS = 512;

/** Identity of the local Architect library in published plans. It follows the
 * local database, so a restored backup keeps updating its own deployments. */
export async function localLibraryId(storage: RevocationStorage): Promise<string> {
  const read = async () => {
    const stored = await storage.dbGetAppSetting(LIBRARY_KEY);
    if (!stored) return null;
    const id: unknown = JSON.parse(stored.value_json);
    if (!identifier(id)) throw new Error('invalid_library_id');
    return id;
  };
  const known = await read();
  if (known) return known;
  const id = 'library-' + crypto.randomUUID();
  const { applied } = await storage.dbCompareAndSwapAppSetting({ key: LIBRARY_KEY, expectedValueJson: null, valueJson: JSON.stringify(id) });
  const kept = applied ? id : await read();
  if (!kept) throw new Error('invalid_library_id');
  return kept;
}

/** Fields that a person must fill before a version can be published. */
export function describeVersion(preview: PublicationPreview): Omit<Description, 'target'> {
  const fields = preview.launchFields?.fields;
  return {
    scripts: [...Object.entries(preview.permissions?.agents ?? {}).flatMap(([name, agent]) => [
      ...agent.permissions.rules.flatMap(rule => rule.action === 'shell' && rule.effect === 'allow' && rule.match
        ? [{ component: 'agents/' + name, command: rule.match }] : []),
      // Runs by itself on the answers of the agent, so the plan asks for it separately.
      ...(agent.completionCheck ? [{ component: `agents/${name}/completionCheck`, command: agent.completionCheck }] : []),
    ]),
    ...(preview.permissions?.directCalls ?? []).flatMap(({ component, usage, target }) =>
      component && usage === 'reachable' && target.type === 'shell' ? [{ component, command: target.command }] : []),
    ...Object.entries(preview.permissions?.mcpServers ?? {}).flatMap(([name, { review }]) =>
      review ? [{ component: 'mcpServers/' + name, command: review }] : [])],
    // Connections belong to the server, which names the missing ones in its plan.
    configuration: { start_message: null, inputs: [], connections: [] },
    // The dialog requires each field it shows, so leave optional ones out.
    missing: (fields ?? []).filter(field => field.required).map(({ key, type, label }) => ({ key, type, label })),
    requiresMessage: !fields && preview.startMessageRequired,
    ...(!fields && preview.startMessageRequired && !preview.runInputSchema && preview.entryPrompt
      ? { entryPrompt: preview.entryPrompt } : {}),
  };
}

/** Ask only about the source being published. A restored instance cannot list
 * the previous instance's mandates, even with full inventory rights. */
export async function resolvePublicationTarget(port: PublicationPort, version: VersionKey, requireLookup = false): Promise<Deployed | null> {
  const allowed = () => hasCapability(port, 'macro-server-inventory-1')
    && ['server.read', 'deployments.read', 'deployments.publish', 'deployments.activate'].every(p => port.permissions.includes(p));
  if (!allowed()) {
    if (requireLookup) throw new Error('publication_unavailable');
    return null;
  }
  const request = publicationRequest(port, 'inventory.read', {
    publication_source: { library_id: port.library_id, system_id: version.blueprintId, version: version.number },
  });
  if (!port.contract.validateMessage(request).valid) throw new Error('validation_failed');
  const response = await port.exchange(request);
  if (!allowed() || !port.contract.validateExchange(request, response).valid || response.type !== 'response'
    || response.result.space_id !== port.space_id || response.result.rights.session_id !== port.session_id
    || response.result.rights.device_id !== port.device_id || request.rights_generation !== port.rights_generation) {
    throw new Error('publication_unavailable');
  }
  const target = response.result.publication_target;
  return target.kind === 'update' ? { deployment_id: target.deployment_id, revision: target.expected_revision } : null;
}

/** Links between deployments and blueprints come from this instance's plans.
 * A targeted lookup can fill in a missing link until a new plan is received. */
export function publicationTargets(storage: RevocationStorage, scope: readonly string[], libraryId: string,
  preview: (version: VersionKey) => Promise<PublicationPreview>,
  inventory: () => { online: boolean; deployments: readonly Deployed[] } | null) {
  const systems = new Map<string, string>();
  const key = canonicalJson([...scope, libraryId]);
  const journal = persistScopedJournal(storage, 'macroServer:architect:targets:v1:' + key, key,
    name => JSON.stringify({ scope: name, entries: Array.from(systems, ([deployment_id, system_id]) => ({ deployment_id, system_id })) }),
    entries => {
      for (const { deployment_id, system_id } of entries) {
        if (!identifier(deployment_id) || typeof system_id !== 'string') throw new Error('invalid_publication_target');
        systems.set(deployment_id, system_id);
      }
    }, () => { if (![...scope.slice(1), libraryId].every(identifier)) throw new Error('invalid_publication_scope'); });
  // A refresh or a lost connection hides the inventory for a moment. Forgetting
  // the target then would turn an update into a second deployment.
  let known: readonly Deployed[] = [];
  const deployed = () => known = inventory()?.deployments ?? known;
  // The target follows the system across versions. Only the preview is version-specific.
  const descriptions = new Map<string, Omit<Description, 'target'>>();
  const resolved = new Map<string, Deployed>();
  const latest = new Map<string, symbol>();
  const versionKey = ({ blueprintId, number }: VersionKey) => JSON.stringify([blueprintId, number]);
  const candidates = (blueprintId: string) => [...systems].filter(([, system]) => system === blueprintId).map(([id]) => id);
  function listed(blueprintId: string) {
    const planned = candidates(blueprintId);
    return deployed().filter(item => planned.includes(item.deployment_id))
      .sort((a, b) => planned.indexOf(a.deployment_id) - planned.indexOf(b.deployment_id)).at(-1);
  }

  return {
    restore: journal.restore,
    blueprintId: (deploymentId: string) => systems.get(deploymentId),

    describe(version: VersionKey): Description {
      const description = descriptions.get(versionKey(version));
      const target = listed(version.blueprintId) ?? resolved.get(version.blueprintId);
      return { ...(description ?? describeVersion({ startMessageRequired: false })),
        target: target ? { deployment_id: target.deployment_id, revision: target.revision } : null };
    },

    /** Read what `describe` returns synchronously. */
    async load(version: VersionKey, refresh: () => Promise<unknown>, port: PublicationPort) {
      const { blueprintId } = version;
      const load = Symbol();
      latest.set(blueprintId, load);
      const [description] = await Promise.all([preview(version), refresh()]);
      // Without an inventory, an update would silently create a second deployment.
      const current = listed(version.blueprintId);
      const key = versionKey(version);
      const previous = resolved.get(blueprintId);
      if (latest.get(blueprintId) !== load) throw new Error('publication_unavailable');
      if (!inventory()?.online && (previous || candidates(version.blueprintId).length)) throw new Error('publication_unavailable');
      let target: Deployed | null = null;
      if (!current) {
        try {
          target = await resolvePublicationTarget(port, version, !!previous);
        } catch (error) {
          // Older instances reject unknown options when opening the sealed request.
          // Only fall back to an online inventory if no update would be lost.
          if (!(error instanceof PilotClientError) || error.code !== 'unavailable' || previous || !inventory()?.online) throw error;
        }
      }
      if (latest.get(blueprintId) !== load) throw new Error('publication_unavailable');
      if (target) resolved.set(blueprintId, target);
      else resolved.delete(blueprintId);
      descriptions.set(key, describeVersion(description));
    },

    /** Call with each validated `publication.prepare` answer, before using it. */
    async planned(result: Wire) {
      const plan = result.plan;
      if (!plan || plan.source.library_id !== libraryId) return;
      const { deployment_id } = plan.deployment;
      if (systems.get(deployment_id) === plan.source.system_id) return;
      const existing = new Set(deployed().map(item => item.deployment_id));
      for (const id of systems.keys()) {
        if (systems.size < MAX_TARGETS) break;
        if (!existing.has(id)) systems.delete(id);
      }
      systems.set(deployment_id, plan.source.system_id);
      await journal.save();
    },
  };
}
