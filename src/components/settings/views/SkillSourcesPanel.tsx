import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder, Pencil, Plus, Sparkles } from 'lucide-react';
import { providerLogo } from '../../../config/providerLogos';
import { useConfigStore } from '../../../stores/useConfigStore';
import { patchConfigTopLevel } from '../../../services/configDocuments';
import { Switch } from '../../ui/Switch';
import { Button } from '../../ui/Button';
import { notify } from '../../ui/toastService';
import { SettingsSectionHeader } from '../SettingsSectionHeader';
import { ConnectionIdentity } from './ai/ConnectionRow';
import { SkillFolderDialog } from './SkillFolderDialog';
import {
  displaySkillFolder, isBuiltInDestination, reservedSkillSource, skillSourcePaths, userDestinations,
  validUserSkillFolder, type SkillDestination, type SkillFolder, type SkillRoot, type SkillsConfig,
} from './skillFolders';

const sources = [
  { id: 'agents', name: 'Agents', logo: undefined },
  { id: 'codex', name: 'Codex', logo: providerLogo('openai') },
  { id: 'opencode', name: 'OpenCode', logo: providerLogo('opencode-go') },
  { id: 'claude', name: 'Claude', logo: providerLogo('anthropic') },
] as const;

const asRecord = <T,>(value: unknown): Record<string, T> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, T> : {};

interface Props {
  onChanged: () => Promise<void>;
  sourceErrors?: Partial<Record<string, string>>;
}

export function SkillSourcesPanel({ onChanged, sourceErrors = {} }: Props) {
  const { t } = useTranslation();
  const snapshot = useConfigStore(state => state.snapshot);
  const config = (snapshot?.effective.skills ?? {}) as SkillsConfig;
  const [editing, setEditing] = useState<SkillFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const roots = config.roots ?? {};
  const destinations = userDestinations(config);
  const disabled = busy || !snapshot;

  const updateTopLevel = async (key: keyof SkillsConfig, update: unknown) => {
    setBusy(true);
    try {
      await patchConfigTopLevel('skills', { type: 'user' }, key, update);
      setEditing(null);
      await onChanged();
    } catch (error) {
      notify.error(t('skills.sources.saveFailed', 'Could not update skill sources'), {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const saveFolder = async (folder: SkillFolder, remove: boolean) => {
    const { id, kind, path } = folder;
    await updateTopLevel(kind, (value: unknown) => {
      const current: Record<string, SkillRoot | SkillDestination> = {
        ...config[kind], ...asRecord<SkillRoot | SkillDestination>(value),
      };
      if (remove) {
        delete current[id];
        return current;
      }
      if (!editing?.id && Object.hasOwn(current, id)) {
        throw new Error(t('skills.sources.duplicate', 'This name is already in use.'));
      }
      const entry = kind === 'roots'
        ? { enabled: true, ...current[id], sourceType: 'local', path, priority: folder.priority }
        : { ...current[id], path, scope: 'user' };
      return { ...current, [id]: entry };
    });
  };

  const addButton = (folder: SkillFolder, title: string) => (
    <Button size="sm" variant="ghost" title={title} aria-label={title} disabled={disabled}
      onClick={() => setEditing(folder)} className="h-7 px-2 text-xs">
      <Plus size={14} aria-hidden="true" />{t('common.add', 'Add')}
    </Button>
  );
  const editButton = (folder: SkillFolder) => (
    <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setEditing(folder)}
      className="h-8 w-8 p-0" title={t('common.edit', 'Edit')} aria-label={t('common.edit', 'Edit')}>
      <Pencil size={15} aria-hidden="true" />
    </Button>
  );
  const toggleSource = (id: string, enabled: boolean, conventional: boolean) => {
    if (conventional) {
      return updateTopLevel('conventionalRoots', (value: unknown) => ({
        ...config.conventionalRoots, ...asRecord<boolean>(value), [id]: enabled,
      }));
    }
    return updateTopLevel('roots', (value: unknown) => {
      const current = { ...roots, ...asRecord<SkillRoot>(value) };
      return { ...current, [id]: { ...current[id], enabled } };
    });
  };

  const errorLabel = (id: string) => sourceErrors[id] && Object.hasOwn(sourceErrors, id) && (
    <p className="text-xs text-destructive" title={sourceErrors[id]}>
      {t('skills.sources.unreadable', 'Could not read this source')}
    </p>
  );
  const linkSource = (id: string, path: string) => {
    const displayed = displaySkillFolder(path).replace(/[/\\]+$/, '');
    if (!validUserSkillFolder(path)) return null;
    const builtIn = sources.find(source => skillSourcePaths[source.id].includes(displayed));
    const custom = Object.entries(roots).filter(([id, root]) =>
      !reservedSkillSource(id) && displaySkillFolder(root.path).replace(/[/\\]+$/, '') === displayed);
    if ((builtIn && config.conventionalRoots?.[builtIn.id] !== false)
      || custom.some(([, root]) => root.enabled !== false)) return null;
    const inactive = builtIn?.id ?? custom[0]?.[0];
    const suggestedId = isBuiltInDestination(id) || reservedSkillSource(id) || Object.hasOwn(roots, id) ? '' : id;
    return (
      <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" disabled={disabled}
        onClick={() => inactive ? void toggleSource(inactive, true, Boolean(builtIn))
          : setEditing({ kind: 'roots', id: '', suggestedId, path, priority: 0 })}>
        {inactive ? t('skills.sources.enableSource', 'Enable source') : t('skills.sources.linkSource', 'Add to sources')}
      </Button>
    );
  };

  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <SettingsSectionHeader title={t('skills.sources.conventional', 'Source folders')}
          className="items-center"
          action={addButton({ kind: 'roots', id: '', path: '', priority: 0 }, t('skills.sources.addRoot', 'Add a source folder'))} />
        <div className="settings-group">
          {sources.map(({ id, name, logo }) => {
            const label = t(`skills.source.${id}`, name);
            return (
              <div key={id} className="settings-row min-h-14">
                <ConnectionIdentity name={label} logo={logo} icon={Sparkles}>
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    {skillSourcePaths[id].map(path => <span key={path} className="break-all">{path}</span>)}
                  </div>
                  {!Object.hasOwn(roots, id) && errorLabel(id)}
                </ConnectionIdentity>
                <Switch checked={config.conventionalRoots?.[id] !== false} disabled={disabled}
                  aria-label={label} className="aria-[checked=false]:bg-foreground/30"
                  onCheckedChange={enabled => void toggleSource(id, enabled, true)} />
              </div>
            );
          })}
          {Object.entries(roots).map(([id, root]) => (
            <div key={`root-${id}`} role="group" aria-label={id} className="settings-row min-h-14">
              <ConnectionIdentity icon={Folder} name={id}>
                <p className="truncate text-xs text-muted-foreground" title={root.path}>{displaySkillFolder(root.path)}</p>
                {reservedSkillSource(id) || !validUserSkillFolder(root.path)
                  ? <p className="text-xs text-destructive">{reservedSkillSource(id)
                    ? t('skills.sources.reserved', 'This source name is reserved.')
                    : t('skills.sources.checkPath', 'Check the path')}</p>
                  : errorLabel(id)}
              </ConnectionIdentity>
              {editButton({ kind: 'roots', id, path: root.path, priority: root.priority ?? 0 })}
              <Switch checked={root.enabled !== false} disabled={disabled || (root.enabled === false &&
                (reservedSkillSource(id) || !validUserSkillFolder(root.path)))} aria-label={id}
                className="aria-[checked=false]:bg-foreground/30"
                onCheckedChange={enabled => void toggleSource(id, enabled, false)} />
            </div>
          ))}
        </div>
      </section>
      <section className="space-y-2">
        <SettingsSectionHeader title={t('skills.sources.destinations', 'Installation folders')} className="items-center"
          action={addButton({ kind: 'installDestinations', id: '', path: '' },
            t('skills.sources.addDestination', 'Add an installation folder'))} />
        <div className="settings-group">
          {destinations.map(([id, destination]) => (
            <div key={id} role="group" aria-label={id} className="settings-row min-h-14">
              <ConnectionIdentity name={displaySkillFolder(destination.path)} icon={Folder}>
                <p className="truncate text-xs text-muted-foreground">
                  {!validUserSkillFolder(destination.path)
                    ? <span className="text-destructive">{t('skills.sources.checkPath', 'Check the path')}</span>
                    : isBuiltInDestination(id) ? t('skills.sources.userScope', 'User') : id}
                </p>
              </ConnectionIdentity>
              {linkSource(id, destination.path)}
              {editButton({ kind: 'installDestinations', id, path: destination.path })}
            </div>
          ))}
          {destinations.length ? (
            <label className="settings-row min-h-14">
              <span className="text-sm">{t('skills.sources.defaultGlobal', 'Default folder')}</span>
              <select value={config.defaultGlobalDestination ?? ''} disabled={disabled}
                onChange={event => void updateTopLevel('defaultGlobalDestination', event.target.value || null)}
                className="h-9 w-56 min-w-0 max-w-[60%] truncate rounded-lg border border-border bg-background pl-3 pr-8 text-sm text-foreground">
                <option value="">—</option>
                {destinations.map(([id, destination]) => <option key={id} value={id} disabled={!validUserSkillFolder(destination.path)}>
                  {displaySkillFolder(destination.path)}
                </option>)}
              </select>
            </label>
          ) : <p className="py-3 text-sm text-muted-foreground">{t('skills.sources.noFolders', 'No installation folder configured.')}</p>}
        </div>
      </section>
      {editing && <SkillFolderDialog initial={editing} existingIds={Object.keys(config[editing.kind] ?? {})}
        isDefault={editing.kind === 'installDestinations' && Boolean(editing.id) && editing.id === config.defaultGlobalDestination}
        busy={busy} onClose={() => setEditing(null)} onSave={saveFolder} />}
    </div>
  );
}
