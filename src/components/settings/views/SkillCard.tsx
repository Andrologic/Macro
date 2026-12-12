import React from 'react';
import { useTranslation } from 'react-i18next';
import type { SkillManifest, SkillSettings } from '../../../types';
import { cn } from '../../../utils/cn';
import { Icon } from '../../ui/Icon';
import { Switch } from '../../ui/Switch';

interface SkillCardProps {
  skill: SkillManifest;
  settings: SkillSettings;
  availabilityReasons: string[];
  sourceLabel: string;
  namespaceLabel: string;
  rootPath: string;
  skillPath: string;
  expanded: boolean;
  onToggleExpanded: () => void;
  onEnabledChange: (enabled: boolean) => void;
  onScriptsEnabledChange: (enabled: boolean) => void;
  onOpenFolder: () => void;
  onCopySkillPath: () => void;
}

export const SkillCard: React.FC<SkillCardProps> = ({
  skill,
  settings,
  availabilityReasons,
  sourceLabel,
  namespaceLabel,
  rootPath,
  skillPath,
  expanded,
  onToggleExpanded,
  onEnabledChange,
  onScriptsEnabledChange,
  onOpenFolder,
  onCopySkillPath,
}) => {
  const { t } = useTranslation();
  const diagnostics = skill.diagnostics ?? [];
  const metadataEntries = Object.entries(skill.metadata ?? {});
  const statusLabel = !skill.isValid
    ? t('skills.invalid', 'Invalid')
    : skill.shadowedBySkillId
      ? t('skills.shadowed', 'Shadowed')
      : settings.enabled && availabilityReasons.length > 0
        ? t('skills.unavailableStatus', 'Unavailable')
        : null;
  const statusClassName = !skill.isValid
    ? 'bg-destructive/10 text-destructive'
    : 'bg-muted text-muted-foreground';

  const nameId = React.useId();
  return (
    <div className="border-b border-border/60">
      <div className="flex items-center gap-3 py-1 pr-1">
        <button
          type="button"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          title={t('skills.details', 'Details')}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-accent/50"
        >
          <Icon name="chevron-right" size={14} className={cn('shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span id={nameId} className="truncate text-sm font-medium text-foreground">{skill.name}</span>
              {statusLabel && <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[11px]', statusClassName)}>{statusLabel}</span>}
            </span>
            {skill.description && <span className={cn('block text-xs text-muted-foreground', expanded ? 'break-words' : 'truncate')}>
              {skill.description}
            </span>}
          </span>
          {skill.source.kind === 'project' && <span className="max-w-[30%] truncate text-xs text-muted-foreground">{sourceLabel}</span>}
        </button>
        <Switch
          checked={settings.enabled}
          disabled={!skill.isValid}
          aria-label={t('common.enable', 'Enable')}
          aria-describedby={nameId}
          title={settings.enabled ? skill.name : t('skills.modeHint', 'Review the instructions before enabling a skill.')}
          onCheckedChange={onEnabledChange}
        />
      </div>

      {expanded && (
        <div className="pb-3 pl-8 pr-1">
          <div className="flex flex-col gap-3">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto text-xs text-muted-foreground">{namespaceLabel} · {sourceLabel}</span>
                <button
                  type="button"
                  onClick={onOpenFolder}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <Icon name="folder-open" size={12} />
                  {t('skills.openFolder', 'Open folder')}
                </button>
                <button
                  type="button"
                  onClick={onCopySkillPath}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <Icon name="copy" size={12} />
                  {t('skills.copySkillPath', 'Copy path')}
                </button>
              </div>

              {(skill.resources.length > 0 || skill.scripts.length > 0) && (
                <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                  {skill.resources.length > 0 && <span>{t('skills.resourcesCount', '{{count}} resources', { count: skill.resources.length })}</span>}
                  {skill.scripts.length > 0 && <span>{t('skills.scriptsCount', '{{count}} scripts', { count: skill.scripts.length })}</span>}
                </div>
              )}

              {availabilityReasons.length > 0 && (
                <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                  <p className="font-medium">{t('skills.unavailableStatus', 'Unavailable')}</p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    {availabilityReasons.map((reason) => <li key={reason}>{reason}</li>)}
                  </ul>
                </div>
              )}

              {skill.validationErrors.length > 0 && (
                <div className="space-y-1 rounded-lg border border-destructive/20 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
                  <div className="font-medium">
                    {t('skills.fixSkillMd', 'Fix SKILL.md')}
                  </div>
                  <ul className="space-y-0.5">
                    {skill.validationErrors.map((error) => (
                      <li key={error}>{error}</li>
                    ))}
                  </ul>
                </div>
              )}

              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer py-1 hover:text-foreground">
                  {t('skills.technicalDetails', 'Technical details')}
                </summary>
                <div className="space-y-3 py-2">
                  {(skill.compatibility || skill.allowedTools || skill.license) && (
                    <div className="space-y-0.5 text-xs text-muted-foreground">
                      {skill.compatibility && (
                        <p>{t('skills.compatibility', 'Compatibility')}: {skill.compatibility}</p>
                      )}
                      {skill.allowedTools && (
                        <p>{t('skills.allowedTools', 'Allowed tools')}: {skill.allowedTools}</p>
                      )}
                      {skill.license && (
                        <p>{t('skills.license', 'License')}: {skill.license}</p>
                      )}
                    </div>
                  )}

                  <div className="space-y-1">
                    <p className="break-all" title={skillPath}>{t('skills.skillPath', 'SKILL.md')}: {skillPath}</p>
                    <p className="break-all" title={rootPath}>{t('skills.rootPath', 'Root')}: {rootPath}</p>
                    {skill.location && skill.location.kind !== 'local' && (
                      <p className="break-all" title={skill.location.uri}>{skill.location.kind}: {skill.location.uri}</p>
                    )}
                  </div>
                  {diagnostics.length > 0 && (
                    <div className="space-y-1 rounded-md border border-border bg-background/50 p-2">
                      {diagnostics.map((diagnostic) => (
                        <div key={`${diagnostic.code}:${diagnostic.message}`} className={cn(
                          diagnostic.severity === 'error' && 'text-destructive',
                          diagnostic.severity === 'warning' && 'text-amber-700 dark:text-amber-300',
                        )}>
                          {diagnostic.severity}: {diagnostic.message}
                        </div>
                      ))}
                    </div>
                  )}
                  {metadataEntries.length > 0 && (
                    <div className="space-y-1 rounded-md border border-border bg-background/50 p-2">
                      <p>{t('skills.metadataCount', '{{count}} metadata', { count: metadataEntries.length })}</p>
                      {metadataEntries.map(([key, value]) => (
                        <div key={key} className="grid grid-cols-[120px_minmax(0,1fr)] gap-2">
                          <span className="truncate text-muted-foreground/70">{key}</span>
                          <span className="break-all">{String(value)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </details>
            </div>

            {skill.scripts.length > 0 && <div className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>{t('skills.scripts', 'Scripts')}</span>
              <Switch
                checked={settings.scriptsEnabled}
                disabled={!skill.isValid}
                aria-label={t('skills.scripts', 'Scripts')}
                onCheckedChange={onScriptsEnabledChange}
              />
              <span className="col-span-2 text-xs leading-snug text-muted-foreground">
                {t(
                  'skills.scriptsHelp',
                  'Scripts can run only when this skill is enabled and script access is on.',
                )}
              </span>
            </div>}
          </div>
        </div>
      )}
    </div>
  );
};
