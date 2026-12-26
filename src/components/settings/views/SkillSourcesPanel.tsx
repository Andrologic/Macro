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
  displaySkillFolder, isBuiltInDestination, type SkillDestination, type SkillFolder, type SkillRoot, type SkillsConfig,
} from './skillFolders';

const sources = [
  { id: 'agents', name: 'Agents', logo: undefined },
  { id: 'codex', name: 'Codex', logo: providerLogo('openai') },
  { id: 'opencode', name: 'OpenCode', logo: providerLogo('opencode-go') },
  { id: 'claude', name: 'Claude', logo: providerLogo('anthropic') },
] as const;

const asRecord = <T,>(value: unknown): Record<string, T> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, T> : {};

export function SkillSourcesPanel({ onChanged }: { onChanged: () => Promise<void> }) {
  const { t } = useTranslation();
  const snapshot = useConfigStore(state => state.snapshot);
  const config = (snapshot?.effective.skills ?? {}) as SkillsConfig;
  const [editing, setEditing] = useState<SkillFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const roots = config.roots ?? {};
  const destinations = config.installDestinations ?? {};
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
        : { ...current[id], path, scope: folder.scope };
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
  const defaultSelect = (scope: SkillDestination['scope']) => {
    const key = scope === 'user' ? 'defaultGlobalDestination' : 'defaultProjectDestination';
    const options = Object.entries(destinations).filter(([, value]) => value.scope === scope);
    if (!options.length && !config[key]) return null;
    return (
      <label className="min-w-0 space-y-1.5">
        <span className="text-xs text-muted-foreground">{scope === 'user'
          ? t('skills.sources.defaultGlobal', 'User default')
          : t('skills.sources.defaultProject', 'Project default')}</span>
        <select value={config[key] ?? ''} disabled={disabled}
          onChange={event => void updateTopLevel(key, event.target.value || null)}
          className="block h-9 w-full rounded-lg border border-border bg-background px-2 text-sm text-foreground">
          <option value="">—</option>
          {options.map(([id, value]) => <option key={id} value={id}>{displaySkillFolder(value.path)}</option>)}
        </select>
      </label>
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
              <div key={id} className="settings-row min-h-12">
                <ConnectionIdentity name={label} logo={logo} icon={Sparkles} />
                <Switch checked={config.conventionalRoots?.[id] !== false} disabled={disabled}
                  aria-label={label} className="aria-[checked=false]:bg-foreground/30"
                  onCheckedChange={enabled => void updateTopLevel('conventionalRoots', (value: unknown) => ({
                    ...config.conventionalRoots, ...asRecord<boolean>(value), [id]: enabled,
                  }))} />
              </div>
            );
          })}
          {Object.entries(roots).map(([id, root]) => (
            <div key={id} role="group" aria-label={id} className="settings-row min-h-14">
              <ConnectionIdentity icon={Folder} name={id}>
                <p className="truncate text-xs text-muted-foreground" title={root.path}>{displaySkillFolder(root.path)}</p>
              </ConnectionIdentity>
              {editButton({ kind: 'roots', id, path: root.path, priority: root.priority ?? 0 })}
              <Switch checked={root.enabled !== false} disabled={disabled} aria-label={id}
                className="aria-[checked=false]:bg-foreground/30"
                onCheckedChange={enabled => void updateTopLevel('roots', (value: unknown) => {
                  const current = { ...roots, ...asRecord<SkillRoot>(value) };
                  return { ...current, [id]: { ...current[id], enabled } };
                })} />
            </div>
          ))}
        </div>
      </section>
      <section className="space-y-2">
        <SettingsSectionHeader title={t('skills.sources.destinations', 'Installation folders')} className="items-center"
          action={addButton({ kind: 'installDestinations', id: '', path: '', scope: 'user' },
            t('skills.sources.addDestination', 'Add an installation folder'))} />
        <div className="settings-group">
          {Object.entries(destinations).map(([id, destination]) => (
            <div key={id} role="group" aria-label={id} className="settings-row min-h-14">
              <ConnectionIdentity name={displaySkillFolder(destination.path)} icon={Folder}>
                <p className="truncate text-xs text-muted-foreground">
                  {destination.scope === 'user' ? t('skills.sources.userScope', 'User') : t('skills.projectSource', 'Project')}
                  {!isBuiltInDestination(id) && <> · {id}</>}
                </p>
              </ConnectionIdentity>
              {editButton({ kind: 'installDestinations', id, path: destination.path, scope: destination.scope })}
            </div>
          ))}
          {Object.keys(destinations).length ? (
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-3 py-3">
              {defaultSelect('user')}
              {defaultSelect('project')}
            </div>
          ) : <p className="py-3 text-sm text-muted-foreground">{t('skills.sources.noFolders', 'No installation folder configured.')}</p>}
        </div>
      </section>
      {editing && <SkillFolderDialog initial={editing} existingIds={Object.keys(config[editing.kind] ?? {})}
        isDefault={editing.kind === 'installDestinations' && Boolean(editing.id)
          && (editing.id === config.defaultGlobalDestination || editing.id === config.defaultProjectDestination)}
        busy={busy} onClose={() => setEditing(null)} onSave={saveFolder} />}
    </div>
  );
}
