import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, FileText, FolderOpen, X } from 'lucide-react';
import { isSkillTrustCurrent } from '../../../services/skills/settings';
import type { SkillManifest, SkillSettings } from '../../../types';
import { cn } from '../../../utils/cn';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Switch } from '../../ui/Switch';
import { SettingsNotice } from '../SettingsNotice';

interface SkillCardProps {
  skill: SkillManifest;
  settings: SkillSettings;
  strict: boolean;
  namespaceLabel: string;
  onEnabledChange: (enabled: boolean) => void;
  onScriptsEnabledChange: (enabled: boolean) => void;
  onOpenFile: () => void;
  onOpenFolder: () => void;
  onCopySkillPath: (path: string) => void;
}

export function SkillCard({
  skill, settings, strict, namespaceLabel, onEnabledChange, onScriptsEnabledChange,
  onOpenFile, onOpenFolder, onCopySkillPath,
}: SkillCardProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const nameId = useId();
  const project = skill.source.kind === 'project'
    ? skill.source.projectName || t('skills.projectSource', 'Project') : null;
  const source = project ? `${namespaceLabel} · ${project}` : namespaceLabel;
  const scriptTrustChanged = skill.scripts.length > 0 && settings.scriptsEnabled
    && !isSkillTrustCurrent(settings, skill.contentHash);
  const status = !skill.isValid ? t('skills.invalid', 'Invalid')
    : scriptTrustChanged ? t('skills.reviewScripts', 'Review scripts')
    : skill.shadowedBySkillId ? t('skills.shadowed', 'Alternate version') : null;
  const activationDisabled = !skill.isValid && !settings.enabled;
  const local = !skill.location || skill.location.kind === 'local';
  const file = skill.skillFilePath || skill.location?.uri;
  const root = skill.source.skillRootPath || skill.rootPath;

  return (
    <li className="flex items-center gap-3 py-1">
      <button type="button" aria-haspopup="dialog" title={t('skills.details', 'Details')}
        onClick={() => setOpen(true)}
        className="-ml-2 flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-accent/50">
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span id={nameId} className="truncate text-sm font-medium">{skill.name}</span>
            {status && <span className={cn('text-xs', skill.isValid ? 'text-muted-foreground' : 'text-destructive')}>{status}</span>}
          </span>
          {skill.description && <span className="block truncate text-xs text-muted-foreground">{skill.description}</span>}
        </span>
        <span className="max-w-[35%] truncate text-xs text-muted-foreground" title={source}>{source}</span>
      </button>
      <Switch checked={settings.enabled} disabled={activationDisabled} className="aria-[checked=false]:bg-foreground/30"
        aria-label={t('common.enable', 'Enable')} aria-describedby={nameId}
        title={settings.enabled ? skill.name : t('skills.modeHint', 'Review the instructions before enabling a skill.')}
        onCheckedChange={onEnabledChange} />

      {open && (
        <Dialog title={skill.name} onClose={() => setOpen(false)} closeOnBackdropClick
          panelClassName="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-xl border border-border bg-card p-5 text-sm shadow-xl">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h3 className="break-words font-semibold">{skill.name}</h3>
              <p className="break-words text-xs text-muted-foreground">{namespaceLabel} · {project ?? t('skills.sources.userScope', 'User')}</p>
            </div>
            <Button size="sm" variant="ghost" className="h-8 w-8 shrink-0 p-0" aria-label={t('common.close', 'Close')} onClick={() => setOpen(false)}>
              <X size={16} aria-hidden="true" />
            </Button>
          </div>
          <div className="mt-4 space-y-4 break-words">
            {skill.description && <p>{skill.description}</p>}
            {skill.shadowedBySkillId && <SettingsNotice>
              {t('skills.unavailable.shadowed', 'Another version takes priority. Select this source explicitly to use it.')}
            </SettingsNotice>}
            {!skill.isValid && (
              <div role="alert" className="space-y-1 text-xs text-destructive">
                <p className="font-medium">{t('skills.fixSkillMd', 'Fix SKILL.md')}</p>
                {skill.validationErrors.map(error => <p key={error}>{error}</p>)}
              </div>
            )}
            <div className="settings-group">
              <div className="settings-row min-h-12">
                <span className="font-medium">{t('skills.enableSkill', 'Enable skill')}</span>
                <Switch checked={settings.enabled} disabled={activationDisabled} className="aria-[checked=false]:bg-foreground/30"
                  aria-label={t('skills.enableSkill', 'Enable skill')} onCheckedChange={onEnabledChange} />
              </div>
              {skill.scripts.length > 0 && (
                <div className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium">{t('skills.scripts', 'Scripts')}</p>
                    {(strict || !scriptTrustChanged) && <p className="text-xs text-muted-foreground">
                      {strict ? t('skills.unavailable.strictScripts', 'Strict mode blocks scripts.')
                        : t('skills.scriptsHelp', 'Running scripts requires an enabled skill and your permission.')}
                    </p>}
                  </div>
                  <Switch checked={settings.scriptsEnabled && !scriptTrustChanged} className="aria-[checked=false]:bg-foreground/30"
                    disabled={scriptTrustChanged || (!settings.scriptsEnabled && (!skill.isValid || !skill.contentHash))}
                    aria-label={t('skills.scripts', 'Scripts')} onCheckedChange={onScriptsEnabledChange} />
                </div>
              )}
              {scriptTrustChanged && (
                <div className="space-y-2 py-3">
                  <p className="text-xs">{t('skills.unavailable.trustChanged', 'Review the changed skill before allowing scripts again.')}</p>
                  <div className="flex flex-wrap gap-2">
                    {skill.isValid && skill.contentHash && (
                      <Button size="sm" variant="secondary" onClick={() => onScriptsEnabledChange(true)}>
                        {t('skills.approveVersion', 'Approve this version')}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => onScriptsEnabledChange(false)}>
                      {t('skills.revokePermission', 'Revoke permission')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs [&>dt]:max-w-36 [&>dt]:text-muted-foreground [&>dd]:[overflow-wrap:anywhere]">
              {file && <>
                <dt className="self-center">SKILL.md</dt>
                <dd className="flex items-center gap-1">
                  <span className="min-w-0">{file}</span>
                  <Button size="sm" variant="ghost" className="h-7 w-7 shrink-0 p-0"
                    title={t('skills.copySkillPath', 'Copy path')} aria-label={t('skills.copySkillPath', 'Copy path')}
                    onClick={() => onCopySkillPath(file)}>
                    <Copy size={14} aria-hidden="true" />
                  </Button>
                </dd>
              </>}
              {root && <><dt>{t('skills.rootPath', 'Root')}</dt><dd>{root}</dd></>}
              {skill.location && !local && skill.location.uri !== file && <><dt>{skill.location.kind}</dt><dd>{skill.location.uri}</dd></>}
              {skill.resources.length > 0 && <><dt>{t('skills.resourcesCount', '{{count}} resources', { count: skill.resources.length })}</dt>
                <dd>{skill.resources.map(item => item.path).join(', ')}</dd></>}
              {skill.scripts.length > 0 && <><dt>{t('skills.scriptsCount', '{{count}} scripts', { count: skill.scripts.length })}</dt>
                <dd>{skill.scripts.map(item => item.path).join(', ')}</dd></>}
              {skill.compatibility && <><dt>{t('skills.compatibility', 'Compatibility')}</dt><dd>{skill.compatibility}</dd></>}
              {skill.allowedTools && <><dt>{t('skills.allowedTools', 'Declared tools')}</dt><dd>{skill.allowedTools}</dd></>}
              {skill.license && <><dt>{t('skills.license', 'License')}</dt><dd>{skill.license}</dd></>}
              {Object.entries(skill.metadata ?? {}).map(([key, value]) => (
                <div className="contents" key={key}><dt className="max-w-36 text-muted-foreground">{key}</dt><dd className="break-all">{value}</dd></div>
              ))}
            </dl>
            {skill.diagnostics?.filter(item => !skill.validationErrors.includes(item.message)).map(item => (
              <p className={cn('text-xs', item.severity === 'error' ? 'text-destructive' : 'text-muted-foreground')}
                key={`${item.code}:${item.message}`} title={item.code}>{item.message}</p>
            ))}
            <div className="flex flex-wrap items-center gap-1">
              {local && skill.skillFilePath && <Button size="sm" variant="secondary" onClick={onOpenFile}>
                <FileText size={14} aria-hidden="true" />{t('skills.openFile', 'Open SKILL.md')}
              </Button>}
              {local && skill.rootPath && <Button size="sm" variant="ghost" onClick={onOpenFolder}>
                <FolderOpen size={14} aria-hidden="true" />{t('skills.openFolder', 'Open folder')}
              </Button>}
            </div>
          </div>
        </Dialog>
      )}
    </li>
  );
}
