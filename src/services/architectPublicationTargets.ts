import { canonicalJson, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { PublicationTransport } from './architectPublication';
import type { VersionKey } from './ipc/architectLibrary';
import type { LaunchPreview } from './ipc/architectLaunch';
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

/** Which deployment a blueprint updates. The inventory names no blueprint: the
 * link comes from the plans this library received, kept before confirmation. */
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
  const descriptions = new Map<string, Omit<Description, 'target'>>();
  const versionKey = ({ blueprintId, number }: VersionKey) => JSON.stringify([blueprintId, number]);
  const candidates = (blueprintId: string) => [...systems].filter(([, system]) => system === blueprintId).map(([id]) => id);

  return {
    restore: journal.restore,
    blueprintId: (deploymentId: string) => systems.get(deploymentId),

    describe(version: VersionKey): Description {
      const planned = candidates(version.blueprintId);
      const target = deployed().filter(item => planned.includes(item.deployment_id))
        .sort((a, b) => planned.indexOf(a.deployment_id) - planned.indexOf(b.deployment_id)).at(-1);
      return { ...(descriptions.get(versionKey(version)) ?? describeVersion({ startMessageRequired: false })),
        target: target ? { deployment_id: target.deployment_id, revision: target.revision } : null };
    },

    /** Read what `describe` returns synchronously. */
    async load(version: VersionKey, refresh: () => Promise<unknown>) {
      const [description] = await Promise.all([preview(version), refresh()]);
      // Without an inventory, an update would silently create a second deployment.
      deployed();
      if (!inventory()?.online && candidates(version.blueprintId).length) throw new Error('publication_unavailable');
      descriptions.set(versionKey(version), describeVersion(description));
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
