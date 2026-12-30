import { SettingsNotice } from '../SettingsNotice';
import React, { useEffect, useMemo, useState } from 'react';
import { open } from '../../../services/tauriDialog';
import { useTranslation } from 'react-i18next';
import { useSkillsStore, type SkillInstallResult } from '../../../stores/useSkillsStore';
import { useProviderStore } from '../../../stores/useProviderStore';
import { useConfigStore } from '../../../stores/useConfigStore';
import { getServiceRuntimeCapabilities } from '../../../services';
import { loadPreference, PREF_KEYS } from '../../../services/preferences';
import { DEFAULT_TOOL_RISK_LEVEL } from '../../../services/toolSecurityPolicy';
import { Folder, Library, Plus, RefreshCw, Upload } from 'lucide-react';
import { Button } from '../../ui/Button';
import { SettingsEmptyState } from '../../shared/SettingsEmptyState';
import { Tabs, TabsContent } from '../../ui/Tabs';
import { SettingsTabsList } from '../SettingsTabsList';
import type { SkillManifest, ToolRiskLevel } from '../../../types';
import { SkillCard } from './SkillCard';
import { SkillSourcesPanel } from './SkillSourcesPanel';
import { displaySkillFolder, userDestinations, validUserSkillFolder, type SkillsConfig } from './skillFolders';
import { Input } from '../../ui/Input';
import { Dialog } from '../../ui/Dialog';
import { Textarea } from '../../ui/Textarea';
import { notify } from '../../ui/toastService';
import { cn } from '../../../utils/cn';
import { ActionableErrorCallout } from '../../shared/ActionableErrorCallout';
import { presentServiceError } from '../../../services/degradedErrorPresentation';
import {
  SettingsCollectionHeader,
  SettingsSearchEmpty,
  useSettingsSearch,
} from '../search/SettingsSearch';

export const SkillsView: React.FC = () => {
  const { t } = useTranslation();
  const {
    skills,
    sourceErrors = {},
    isLoading,
    saving,
    lastError,
    loadSettings,
    refreshSkills,
    installSkillFromLocalPath,
    createSkillTemplate,
    openSkillLocation,
    getSkillSettings,
    setSkillEnabled,
    setSkillScriptsEnabled,
  } = useSkillsStore();
  const configSnapshot = useConfigStore((state) => state.snapshot);
  const nativeToolsSupported = useProviderStore((state) =>
    state.selectedSupportsNativeToolCalling()
  );
  const runtimeCapabilities = useMemo(() => getServiceRuntimeCapabilities(), []);
  const { matches, query, setQuery } = useSettingsSearch();
  const [tab, setTab] = useState('library');
  const [enabledOnly, setEnabledOnly] = useState(false);
  const [toolRiskLevel, setToolRiskLevel] =
    useState<ToolRiskLevel>(DEFAULT_TOOL_RISK_LEVEL);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createLocationId, setCreateLocationId] = useState<string | null>(null);
  const config = (configSnapshot?.effective.skills ?? {}) as SkillsConfig;
  const createLocations = userDestinations(config).filter(([, value]) => validUserSkillFolder(value.path));
  const selectedLocation = createLocations.find(([id]) => id === (createLocationId ?? config.defaultGlobalDestination))
    ?? (createLocations.length === 1 ? createLocations[0] : undefined);
  const canImport = createLocations.some(([id]) => id === config.defaultGlobalDestination);
  const skillCreationSupported = runtimeCapabilities.skills && runtimeCapabilities.skillCreation !== false;

  useEffect(() => {
    if (runtimeCapabilities.skills) void loadSettings();
  }, [loadSettings, runtimeCapabilities.skills]);

  useEffect(() => {
    let cancelled = false;
    void loadPreference<ToolRiskLevel>(PREF_KEYS.TOOL_RISK_LEVEL).then((level) => {
      if (!cancelled) {
        setToolRiskLevel(level);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const filteredSkills = useMemo(() => {
    return skills.filter((skill) =>
      matches(
        skill.name,
        skill.description,
        skill.id,
        skill.source.namespace,
        skill.source.rootId,
        skill.source.projectName ?? '',
        skill.rootPath,
        skill.skillFilePath,
        skill.source.skillRootPath ?? '',
        skill.compatibility ?? '',
        skill.allowedTools ?? '',
        skill.location?.uri ?? '',
        skill.shadowedBySkillId ?? '',
        ...(skill.diagnostics ?? []).map((diagnostic) => `${diagnostic.code} ${diagnostic.message}`)
      )
    );
  }, [matches, skills]);

  const getNamespaceLabel = (skill: SkillManifest): string => {
    switch (skill.source.namespace) {
      case 'codex':
        return t('skills.source.codex', 'Codex');
      case 'opencode':
        return t('skills.source.opencode', 'OpenCode');
      case 'claude':
        return t('skills.source.claude', 'Claude');
      case 'agents':
        return t('skills.source.agents', 'Agents');
      default:
        return skill.source.namespace || skill.source.rootId || t('skills.source.agents', 'Agents');
    }
  };

  const showInstallationWarning = (result: Extract<SkillInstallResult, { status: 'installed' }>) => {
    if (result.reason !== 'source') {
      notify.warning(result.reason === 'refresh'
        ? t('skills.refreshFailed', 'Skill installed. Could not refresh the library.')
        : t('skills.activationFailed', 'Skill installed. Could not save activation.'),
      { description: result.error });
      return;
    }
    notify.actionRequired(t('skills.notDiscovered', 'Skill saved. Check its source folder before enabling it.'), {
      tone: 'warning',
      actions: [{ label: t('skills.sources.title', 'Folders'), onClick: () => setTab('folders') }],
    });
  };

  const handleImport = async () => {
    const selectedPath = await open({
      directory: true,
      multiple: false,
      title: t('skills.importDialogTitle', 'Select a skill folder'),
    }).catch(error => {
      notify.error(t('skills.importFailed', 'Could not import skill'), {
        description: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (typeof selectedPath !== 'string') return;
    const result = await installSkillFromLocalPath(selectedPath);
    if (result.status === 'failed') {
      notify.error(t('skills.importFailed', 'Could not import skill'), { description: result.error });
    } else if (result.status === 'installed') {
      showInstallationWarning(result);
    } else {
      setQuery('');
      notify.success(t('skills.imported', 'Skill imported'));
    }
  };

  const resetCreateDialog = () => {
    setCreateName('');
    setCreateDescription('');
    setCreateLocationId(null);
  };

  const handleCreateSkill = async () => {
    if (!selectedLocation) {
      notify.error(t('skills.createLocationRequired', 'Choose where to create the skill.'));
      return;
    }
    const result = await createSkillTemplate({
      name: createName,
      description: createDescription,
      destinationKind: 'global',
      destinationId: selectedLocation[0],
      projectId: null,
    });
    if (result.status === 'failed') {
      notify.error(t('skills.createFailed', 'Could not create skill'), {
        description: result.error,
      });
      return;
    }
    setCreateDialogOpen(false);
    resetCreateDialog();
    if (result.status === 'installed' && result.reason !== 'refresh') {
      showInstallationWarning(result);
      return;
    }
    const { skill } = result;
    setQuery('');
    if (result.status === 'installed') {
      notify.warning(t('skills.createdUpdateFailed', 'Skill created, but the catalog could not be updated'), {
        description: result.error,
      });
    } else {
      notify.success(t('skills.created', 'Skill template created'));
    }
    const opened = await openSkillLocation(skill.id, 'skillFile');
    const openError = useSkillsStore.getState().lastError;
    if (!opened) {
      notify.error(t('skills.openSkillFileFailed', 'Could not open SKILL.md'), {
        description: openError ?? skill.skillFilePath ?? undefined,
      });
    }
  };

  const handleOpenSkillLocation = async (
    skill: SkillManifest,
    target: 'skillFile' | 'folder',
  ) => {
    const opened = await openSkillLocation(skill.id, target);
    if (!opened) {
      const error = useSkillsStore.getState().lastError;
      notify.error(
        target === 'skillFile'
          ? t('skills.openSkillFileFailed', 'Could not open SKILL.md')
          : t('skills.openFolderFailed', 'Could not open folder'),
        {
          description: error ?? (target === 'skillFile' ? skill.skillFilePath : skill.rootPath) ?? undefined,
        },
      );
    }
  };

  const handleCopySkillPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      notify.success(t('skills.pathCopied', 'SKILL.md path copied'));
    } catch (error) {
      notify.error(t('skills.copyPathFailed', 'Could not copy path'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (!runtimeCapabilities.skills) {
    return <SettingsNotice>{t('skills.remoteUnsupportedWarning', 'Skills are not supported in remote mode yet.')}</SettingsNotice>;
  }

  const isActive = (skill: SkillManifest) => skill.isValid && getSkillSettings(skill.id).enabled;
  const enabledCount = skills.filter(isActive).length;
  const visible = enabledOnly ? filteredSkills.filter(isActive) : filteredSkills;
  const hasSourceErrors = Object.keys(sourceErrors).length > 0;
  const closeCreate = () => {
    if (saving) return;
    setCreateDialogOpen(false);
    resetCreateDialog();
  };
  const directories = t('skills.sources.title', 'Folders');
  const createLabel = t('skills.newSkill', 'New skill');
  const importLabel = t('skills.import', 'Import');
  const actions = (
    <>
      <Button size="sm" variant="ghost" className="h-9" disabled={saving || !canImport}
        aria-label={importLabel} title={canImport ? importLabel : t('skills.noDestination', 'Choose an installation folder in Folders.')}
        onClick={() => void handleImport()}>
        <Upload size={15} aria-hidden="true" />{importLabel}
      </Button>
      <Button size="sm" className="h-9" disabled={saving || !skillCreationSupported}
        aria-label={createLabel} title={skillCreationSupported ? createLabel : t('skills.createUnavailable', 'Local skill creation is only available in desktop mode.')}
        onClick={() => setCreateDialogOpen(true)}>
        <Plus size={15} aria-hidden="true" />{t('skills.createAction', 'Create')}
      </Button>
    </>
  );

  const emptyActions = (
    <div className="flex flex-wrap justify-center gap-2">
      <Button size="sm" variant="ghost" className="h-9" disabled={saving} onClick={() => void refreshSkills()}>
        <RefreshCw size={14} aria-hidden="true" />{t('common.refresh', 'Refresh')}
      </Button>
      {actions}
    </div>
  );
  return (
    <Tabs defaultValue="library" value={tab} onValueChange={setTab} className="[container-type:inline-size]">
      <SettingsTabsList label={t('settings.skills', 'Skills')} tabs={[
        { value: 'library', label: t('skills.library', 'Library'), icon: Library },
        { value: 'folders', label: directories, icon: Folder },
      ]} />
      {lastError && <ActionableErrorCallout className="mt-4" compact
        presentation={presentServiceError(lastError, {
          fallbackBody: t('skills.loadFailed', 'Macro could not load the skills configuration.'),
        })} />}
      <TabsContent value="library" className="space-y-4">
        {hasSourceErrors && <SettingsNotice inline role="status">
          <span>{t('skills.sources.incomplete', 'Some sources could not be read.')}</span>
          <Button size="sm" variant="secondary" onClick={() => setTab('folders')}>{directories}</Button>
        </SettingsNotice>}
        {!nativeToolsSupported && <SettingsNotice>
          {t('skills.nativeToolSupportWarning', 'Select skills manually with this model. Automatic loading, resources and scripts require a compatible model.')}
        </SettingsNotice>}
        {!canImport && configSnapshot && <SettingsNotice inline>
          <span>{t('skills.noDestination', 'Choose an installation folder in Folders.')}</span>
          <Button size="sm" variant="secondary" onClick={() => setTab('folders')}>{directories}</Button>
        </SettingsNotice>}
        {skills.length > 0 && (
          <SettingsCollectionHeader searchPlaceholder={t('skills.searchPlaceholder', 'Search skills…')}
            action={<div className="ml-auto flex flex-wrap items-center justify-end gap-1 [@container(max-width:32rem)]:w-full">
              <Button size="sm" variant={enabledOnly ? 'secondary' : 'ghost'} aria-pressed={enabledOnly}
                className="mr-auto h-9 px-2 aria-pressed:bg-primary/15 aria-pressed:text-foreground"
                onClick={() => setEnabledOnly(value => !value)}>
                {t('skills.enabledOnly', 'Enabled')} ({enabledCount})
              </Button>
              <Button size="sm" variant="ghost" className="h-9 w-9 p-0" disabled={isLoading || saving}
                aria-label={t('common.refresh', 'Refresh')} title={t('common.refresh', 'Refresh')}
                onClick={() => void refreshSkills()}>
                <RefreshCw size={15} className={cn(isLoading && 'motion-safe:animate-spin')} aria-hidden="true" />
              </Button>
              {actions}
            </div>} />
        )}
        {visible.length > 0 ? (
          <ul className="settings-group">
            {visible.map(skill => <SkillCard key={skill.id}
              skill={skill} settings={getSkillSettings(skill.id)}
              strict={toolRiskLevel === 'strict'} namespaceLabel={getNamespaceLabel(skill)}
              onEnabledChange={enabled => void setSkillEnabled(skill.id, enabled)}
              onScriptsEnabledChange={enabled => void setSkillScriptsEnabled(skill.id, enabled)}
              onOpenFile={() => void handleOpenSkillLocation(skill, 'skillFile')}
              onOpenFolder={() => void handleOpenSkillLocation(skill, 'folder')}
              onCopySkillPath={path => void handleCopySkillPath(path)}
            />)}
          </ul>
        ) : isLoading ? <p role="status" className="py-8 text-center text-sm text-muted-foreground">{t('skills.loading', 'Loading skills…')}</p>
          : skills.length > 0 ? <SettingsSearchEmpty message={enabledOnly && !query.trim()
            ? t('skills.noEnabledSkills', 'No skills enabled') : t('skills.noneFound', 'No skills found.')} />
          : lastError || hasSourceErrors ? emptyActions
          : <SettingsEmptyState icon="sparkles" title={t('skills.empty', 'No skills discovered')}
            description={t('skills.emptyHint', 'Import a folder containing SKILL.md or create a skill.')}
            action={emptyActions} />}
      </TabsContent>
      <TabsContent value="folders">
        <SkillSourcesPanel onChanged={refreshSkills} sourceErrors={sourceErrors} />
      </TabsContent>
      {createDialogOpen && (
        <Dialog title={t('skills.createTitle', 'Create skill')} onClose={closeCreate}
          panelClassName="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-xl border border-border bg-card p-5 text-sm shadow-xl">
          <form className="space-y-4" onSubmit={event => {
            event.preventDefault();
            if (!saving && createName.trim() && createDescription.trim() && selectedLocation) void handleCreateSkill();
          }}>
            <h3 className="font-semibold">{t('skills.createTitle', 'Create skill')}</h3>
            <label className="block space-y-1.5">
              <span>{t('skills.createNameLabel', 'Name')}</span>
              <Input value={createName} disabled={saving} className="rounded-lg border-border shadow-none"
                onChange={event => setCreateName(event.target.value)} placeholder="release-review" />
            </label>
            <label className="block space-y-1.5">
              <span>{t('skills.createDescriptionLabel', 'Description')}</span>
              <Textarea value={createDescription} disabled={saving} onChange={event => setCreateDescription(event.target.value)}
                rows={3} className="block resize-none border-border shadow-none"
                placeholder={t('skills.createDescriptionPlaceholder', 'When should Macro use this skill?')} />
            </label>
            {createLocations.length > 0 ? (
              <label className="block space-y-1.5">
                <span>{t('skills.createLocationLabel', 'Location')}</span>
                <select aria-label={t('skills.createLocationLabel', 'Location')} value={selectedLocation?.[0] ?? ''}
                  disabled={saving || createLocations.length === 1} onChange={event => setCreateLocationId(event.target.value)}
                  className="block h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground">
                  {!selectedLocation && <option value="" disabled>{t('skills.createLocationRequired', 'Choose where to create the skill.')}</option>}
                  {createLocations.map(([id, location]) => <option key={id} value={id}>
                    {displaySkillFolder(location.path)}
                  </option>)}
                </select>
              </label>
            ) : <SettingsNotice inline>
              <span>{t('skills.noDestination', 'Choose an installation folder in Folders.')}</span>
              <Button size="sm" type="button" variant="secondary" onClick={() => { closeCreate(); setTab('folders'); }}>{directories}</Button>
            </SettingsNotice>}
            <div className="flex justify-end gap-2">
              <Button size="sm" type="button" variant="secondary" disabled={saving} onClick={closeCreate}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button size="sm" type="submit" isLoading={saving} disabled={!createName.trim() || !createDescription.trim() || !selectedLocation}>
                {t('skills.createAction', 'Create')}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </Tabs>
  );
};
