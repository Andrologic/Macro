import React, { useEffect, useMemo, useState } from 'react';
import { open } from '../../../services/tauriDialog';
import { useTranslation } from 'react-i18next';
import { useSkillsStore } from '../../../stores/useSkillsStore';
import { useProviderStore } from '../../../stores/useProviderStore';
import { useAppStore } from '../../../stores/useAppStore';
import { useConfigStore } from '../../../stores/useConfigStore';
import { getServiceRuntimeCapabilities } from '../../../services';
import { loadPreference, PREF_KEYS } from '../../../services/preferences';
import { DEFAULT_TOOL_RISK_LEVEL } from '../../../services/toolSecurityPolicy';
import { isSkillTrustCurrent } from '../../../services/skills/settings';
import type { Project, SkillManifest, SkillSettings, ToolRiskLevel } from '../../../types';
import { SkillCard } from './SkillCard';
import { SkillSourcesPanel } from './SkillSourcesPanel';
import { Icon } from '../../ui/Icon';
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

type SkillCreateLocation = {
  id: string;
  destinationKind: 'global' | 'project';
  label: string;
  description: string;
  projectId?: string;
  destinationId?: string;
};

type SkillsConfig = {
  installDestinations?: Record<string, { scope: 'user' | 'project'; path: string }>;
  defaultGlobalDestination?: string | null;
  defaultProjectDestination?: string | null;
};

export const SkillsView: React.FC = () => {
  const { t } = useTranslation();
  const {
    skills,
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
  const projectGroups = useAppStore((state) => state.projectGroups);
  const standaloneProjects = useAppStore((state) => state.standaloneProjects);
  const configSnapshot = useConfigStore((state) => state.snapshot);
  const nativeToolsSupported = useProviderStore((state) =>
    state.selectedSupportsNativeToolCalling()
  );
  const runtimeCapabilities = useMemo(() => getServiceRuntimeCapabilities(), []);
  const { matches, query } = useSettingsSearch();
  const [expandedSkillIds, setExpandedSkillIds] = useState<Set<string>>(() => new Set());
  const [toolRiskLevel, setToolRiskLevel] =
    useState<ToolRiskLevel>(DEFAULT_TOOL_RISK_LEVEL);
  const listRef = React.useRef<HTMLDivElement>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createLocationId, setCreateLocationId] = useState('global');

  const projectsWithPaths = useMemo<Project[]>(
    () => [
      ...(standaloneProjects ?? []),
      ...projectGroups.flatMap((group) => group.projects),
    ]
      .filter((project) => project.path.trim().length > 0),
    [projectGroups, standaloneProjects],
  );

  const createLocations = useMemo<SkillCreateLocation[]>(() => {
    const globalConfig = (configSnapshot?.effective.skills ?? {}) as SkillsConfig;
    const globalDestinations = Object.entries(globalConfig.installDestinations ?? {})
      .filter(([, destination]) => destination.scope === 'user');
    const globalDefault = globalConfig.defaultGlobalDestination;
    const locations: SkillCreateLocation[] = globalDestinations.map(([id, destination]) => ({
      id: id === globalDefault ? 'global' : `global:${id}`,
      destinationKind: 'global',
      destinationId: id,
      label: id === globalDefault
        ? t('skills.createGlobalLocation', 'Global skills')
        : `${t('skills.createGlobalLocation', 'Global skills')} · ${id}`,
      description: destination.path,
    }));
    for (const project of projectsWithPaths) {
      const projectConfig = (configSnapshot?.projectEffective[project.id]?.skills ?? globalConfig) as SkillsConfig;
      const projectDefault = projectConfig.defaultProjectDestination;
      for (const [id, destination] of Object.entries(projectConfig.installDestinations ?? {})) {
        if (destination.scope !== 'project') continue;
        locations.push({
          id: id === projectDefault ? `project:${project.id}` : `project:${project.id}:${id}`,
          destinationKind: 'project',
          destinationId: id,
          projectId: project.id,
          label: id === projectDefault ? project.name : `${project.name} · ${id}`,
          description: destination.path,
        });
      }
    }
    return locations;
  }, [configSnapshot, projectsWithPaths, t]);
  const selectedLocation = createLocations.find(location => location.id === createLocationId);
  const skillCreationSupported = runtimeCapabilities.skills && runtimeCapabilities.skillCreation !== false;

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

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
        skill.source.namespace ?? '',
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
      default:
        return t('skills.source.agents', 'Agents');
    }
  };

  const handleImport = async () => {
    const selectedPath = await open({
      directory: true,
      multiple: false,
      title: t('skills.importDialogTitle', 'Select a skill folder'),
    });
    if (typeof selectedPath !== 'string') return;
    await installSkillFromLocalPath(selectedPath);
    const error = useSkillsStore.getState().lastError;
    if (error) {
      notify.error(t('skills.importFailed', 'Could not import skill'), { description: error });
    } else {
      notify.success(t('skills.imported', 'Skill imported'));
    }
  };

  const resetCreateDialog = () => {
    setCreateName('');
    setCreateDescription('');
    setCreateLocationId('global');
  };

  const handleCreateSkill = async () => {
    if (!selectedLocation) {
      notify.error(t('skills.createLocationRequired', 'Choose where to create the skill.'));
      return;
    }
    const skill = await createSkillTemplate({
      name: createName,
      description: createDescription,
      destinationKind: selectedLocation.destinationKind,
      destinationId: selectedLocation.destinationId ?? null,
      projectId: selectedLocation.projectId ?? null,
    });
    const error = useSkillsStore.getState().lastError;
    if (!skill || error) {
      notify.error(t('skills.createFailed', 'Could not create skill'), {
        description: error ?? undefined,
      });
      return;
    }
    notify.success(t('skills.created', 'Skill template created'));
    setCreateDialogOpen(false);
    resetCreateDialog();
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

  const toggleSkillDetails = (skillId: string) => {
    setExpandedSkillIds((current) => {
      const next = new Set(current);
      if (next.has(skillId)) {
        next.delete(skillId);
      } else {
        next.add(skillId);
      }
      return next;
    });
  };

  const getSkillAvailabilityReasons = (
    skill: SkillManifest,
    settings: SkillSettings,
  ): string[] => {
    const reasons: string[] = [];
    if (!runtimeCapabilities.skills) {
      reasons.push(t('skills.unavailable.remoteUnsupported', 'Remote mode does not support skills yet.'));
    }
    if (!skill.isValid) {
      reasons.push(t('skills.unavailable.invalid', 'Invalid skill.'));
    }
    if (skill.shadowedBySkillId) {
      reasons.push(t(
        'skills.unavailable.shadowed',
        'Shadowed by a higher-priority skill. Select this exact source to use it.'
      ));
    }
    if (!nativeToolsSupported) {
      reasons.push(t(
        'skills.unavailable.providerUnsupported',
        'Implicit skill loading and skill tools require native tool calling.'
      ));
    }
    if (skill.scripts.length > 0 && toolRiskLevel === 'strict') {
      reasons.push(t('skills.unavailable.strictScripts', 'Strict risk mode blocks skill scripts.'));
    }
    if (skill.scripts.length > 0 && settings.scriptsEnabled && !isSkillTrustCurrent(settings, skill.contentHash)) {
      reasons.push(t(
        'skills.unavailable.trustChanged',
        'The skill content changed. Approve the current version before running scripts.',
      ));
    }
    return Array.from(new Set(reasons));
  };

  return (
    <div className="h-full flex flex-col animate-in fade-in slide-in-from-bottom-2 duration-300">
      {!runtimeCapabilities.skills && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0" />
          <span>
            {t(
              'skills.remoteUnsupportedWarning',
              'Skills are not supported in remote mode yet.'
            )}
          </span>
        </div>
      )}

      {runtimeCapabilities.skills && !nativeToolsSupported && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0" />
          <span>
            {t(
              'skills.nativeToolSupportWarning',
              'The selected provider or model does not support native tool calling. Explicitly selected skills still load as instructions; implicit skill loading, resources and scripts require a compatible model.'
            )}
          </span>
        </div>
      )}

      <SettingsCollectionHeader
        searchPlaceholder={skills.length > 0
          ? t('skills.searchPlaceholder', 'Search skills...')
          : undefined}
        className="mb-4"
        action={(
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                if (listRef.current) listRef.current.scrollTop = 0;
                setSourcesOpen(open => !open);
              }}
              aria-expanded={sourcesOpen}
              aria-label={t('skills.sources.title', 'Skill folders')}
              title={t('skills.sources.title', 'Skill folders')}
              className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-primary/10 aria-expanded:text-primary"
            >
              <Icon name="folder" size={16} />
            </button>
            <button
              onClick={() => void refreshSkills()}
              className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              disabled={isLoading}
              aria-label={t('common.refresh', 'Refresh')}
              title={t('common.refresh', 'Refresh')}
            >
              <Icon name={isLoading ? 'loader' : 'refresh-cw'} size={16} className={cn(isLoading && 'animate-spin')} />
            </button>
            <button
              onClick={() => setCreateDialogOpen(true)}
              className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-60"
              disabled={saving || !skillCreationSupported}
              aria-label={t('skills.newSkill', 'New skill')}
              title={
                skillCreationSupported
                  ? t('skills.newSkill', 'New skill')
                  : t('skills.createUnavailable', 'Local skill creation is only available in desktop mode.')
              }
            >
              <Icon name="plus" size={16} />
            </button>
            <button
              onClick={() => void handleImport()}
              className="inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
              disabled={saving}
              aria-label={t('skills.import', 'Import')}
              title={t('skills.import', 'Import')}
            >
              <Icon name={saving ? 'loader' : 'upload'} size={14} className={cn(saving && 'animate-spin')} />
              {t('skills.import', 'Import')}
            </button>
          </div>
        )}
      />

      {lastError && (
        <ActionableErrorCallout
          className="mb-4"
          compact
          presentation={presentServiceError(lastError, {
            fallbackBody: t('skills.loadFailed', 'Macro could not load the skills configuration.'),
          })}
        />
      )}

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
        <div hidden={!sourcesOpen}>
          <SkillSourcesPanel projects={projectsWithPaths} onChanged={refreshSkills} />
        </div>
        {filteredSkills.map((skill) => {
          const settings = getSkillSettings(skill.id);
          const sourceLabel = skill.source.kind === 'project'
            ? skill.source.projectName || t('skills.projectSource', 'Project')
            : t('skills.globalSource', 'Global');
          return (
            <SkillCard
              key={skill.id}
              skill={skill}
              settings={settings}
              availabilityReasons={getSkillAvailabilityReasons(skill, settings)}
              sourceLabel={sourceLabel}
              namespaceLabel={getNamespaceLabel(skill)}
              rootPath={skill.source.skillRootPath ?? skill.rootPath ?? skill.location?.uri ?? skill.id}
              skillPath={skill.skillFilePath ?? skill.location?.uri ?? skill.id}
              expanded={expandedSkillIds.has(skill.id)}
              onToggleExpanded={() => toggleSkillDetails(skill.id)}
              onEnabledChange={(enabled) => setSkillEnabled(skill.id, enabled)}
              onScriptsEnabledChange={(enabled) => setSkillScriptsEnabled(skill.id, enabled)}
              onOpenFolder={() => void handleOpenSkillLocation(skill, 'folder')}
              onCopySkillPath={() => void handleCopySkillPath(skill.skillFilePath ?? skill.id)}
            />
          );
        })}

        {filteredSkills.length === 0 && (isLoading
          ? <p className="py-8 text-center text-sm text-muted-foreground">{t('skills.loading', 'Loading skills...')}</p>
          : query.trim()
            ? <SettingsSearchEmpty message={t('skills.noneFound', 'No skills found.')} />
            : (
              <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
                {t('skills.empty', 'No skills discovered')}
              </div>
            ))}
      </div>

      {createDialogOpen && (
        <Dialog
          title={t('skills.createTitle', 'Create skill')}
          onClose={() => {
            setCreateDialogOpen(false);
            resetCreateDialog();
          }}
          backdropClassName="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          panelClassName="flex w-full justify-center"
        >
          <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-card p-4 shadow-2xl">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-foreground">
                {t('skills.createTitle', 'Create skill')}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setCreateDialogOpen(false);
                  resetCreateDialog();
                }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title={t('common.cancel', 'Cancel')}
              >
                <Icon name="x" size={16} />
              </button>
            </div>

            <div className="space-y-3">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('skills.createNameLabel', 'Name')}
                </span>
                <Input
                  value={createName}
                  onChange={(event) => setCreateName(event.target.value)}
                  placeholder="release-review"
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('skills.createDescriptionLabel', 'Description')}
                </span>
                <Textarea
                  value={createDescription}
                  onChange={(event) => setCreateDescription(event.target.value)}
                  rows={3}
                  className="resize-none"
                  placeholder={t('skills.createDescriptionPlaceholder', 'When should Macro use this skill?')}
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('skills.createLocationLabel', 'Location')}
                </span>
                <select
                  aria-label={t('skills.createLocationLabel', 'Location')}
                  value={selectedLocation?.id ?? ''}
                  disabled={!createLocations.length}
                  onChange={(event) => setCreateLocationId(event.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-sm focus:outline-none focus:ring-1 focus:ring-ring"
                >
                  {!selectedLocation && <option value="" disabled>
                    {createLocations.length
                      ? t('skills.createLocationRequired', 'Choose where to create the skill.')
                      : t('skills.noDestination', 'Add an installation folder in Skill folders.')}
                  </option>}
                  {createLocations.map((location) => (
                    <option key={location.id} value={location.id}>
                      {location.label} - {location.description}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCreateDialogOpen(false);
                  resetCreateDialog();
                }}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-border px-3 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {t('common.cancel', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleCreateSkill()}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
                disabled={saving || !createName.trim() || !createDescription.trim() || !selectedLocation}
              >
                <Icon name={saving ? 'loader' : 'plus'} size={14} className={cn(saving && 'animate-spin')} />
                {t('skills.createAction', 'Create')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
};
