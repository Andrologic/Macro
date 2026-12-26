import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen } from 'lucide-react';
import { open } from '../../../services/tauriDialog';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Input } from '../../ui/Input';
import { notify } from '../../ui/toastService';
import { displaySkillFolder, isBuiltInDestination, type SkillFolder } from './skillFolders';

interface Props {
  initial: SkillFolder;
  existingIds: string[];
  isDefault: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: (folder: SkillFolder, remove: boolean) => Promise<void>;
}

export function SkillFolderDialog({ initial, existingIds, isDefault, busy, onClose, onSave }: Props) {
  const { t } = useTranslation();
  const [folder, setFolder] = useState(() => ({ ...initial, path: displaySkillFolder(initial.path) }));
  const editing = Boolean(initial.id);
  const id = folder.id.trim();
  const inherited = initial.kind === 'installDestinations' && isBuiltInDestination(initial.id);
  const input = folder.path.trim();
  const path = input === displaySkillFolder(initial.path) ? initial.path
    : input.startsWith('~/') ? '${home}/' + input.slice(2) : input;
  const duplicate = !editing && existingIds.includes(id);
  const project = folder.kind === 'installDestinations' && folder.scope === 'project';
  const invalidProjectPath = project && (
    /^(?:[A-Za-z]:|[/\\]|\$\{(?:home|configDir)\})/.test(path)
    || path.split(/[/\\]/).includes('..')
  );
  const canSave = !busy && id && path && !duplicate && !invalidProjectPath;
  const title = editing ? t('skills.sources.editFolder', 'Edit folder')
    : folder.kind === 'roots' ? t('skills.sources.addRoot', 'Add a source folder')
      : t('skills.sources.addDestination', 'Add an installation folder');
  const field = 'rounded-lg border-border shadow-none';
  const browse = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title });
      if (typeof selected === 'string') setFolder(current => ({ ...current, path: selected }));
    } catch (error) {
      notify.error(t('skills.openFolderFailed', 'Could not open folder'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <Dialog title={title} onClose={() => { if (!busy) onClose(); }}
      panelClassName="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-xl border border-border bg-card p-5 text-sm shadow-xl">
      <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        if (canSave) void onSave({ ...folder, id, path }, false);
      }}>
        <h3 className="font-semibold">{title}</h3>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <div className={inherited ? 'grid' : 'grid grid-cols-2 gap-3'}>
            {!inherited && <label className="min-w-0 space-y-1.5">
              <span>{t('common.name', 'Name')}</span>
              <Input className={field} value={folder.id} disabled={editing} required
                aria-invalid={duplicate} aria-describedby={duplicate ? 'skill-duplicate' : undefined}
                onChange={event => setFolder({ ...folder, id: event.target.value })} />
            </label>}
            {folder.kind === 'roots' ? (
              <label className="min-w-0 space-y-1.5">
                <span>{t('skills.sources.priority', 'Priority')}</span>
                <Input type="number" step={1} min={-2147483648} max={2147483647}
                  className={field} defaultValue={folder.priority}
                  onChange={event => setFolder({ ...folder, priority: Number(event.target.value) || 0 })} />
              </label>
            ) : (
              <label className="min-w-0 space-y-1.5">
                <span>{t('skills.sources.scope', 'Scope')}</span>
                <select value={folder.scope} disabled={isDefault}
                  className="block h-9 w-full rounded-lg border border-border bg-background px-2 text-sm text-foreground"
                  onChange={event => setFolder({ ...folder, scope: event.target.value === 'project' ? 'project' : 'user' })}>
                  <option value="user">{t('skills.sources.userScope', 'User')}</option>
                  <option value="project">{t('skills.projectSource', 'Project')}</option>
                </select>
              </label>
            )}
          </div>
          {duplicate && <p role="alert" id="skill-duplicate" className="text-xs text-destructive">
            {t('skills.sources.duplicate', 'This name is already in use.')}
          </p>}
          <div className="space-y-1.5">
            <label htmlFor="skill-folder-path">{t('skills.sources.path', 'Folder path')}</label>
            <div className="flex items-center gap-2">
              <Input id="skill-folder-path" className={field} spellCheck={false} required value={folder.path}
                placeholder={project ? '.agents/skills' : '~/.agents/skills'}
                aria-invalid={invalidProjectPath} aria-describedby={project ? 'skill-project-path' : undefined}
                onChange={event => setFolder({ ...folder, path: event.target.value })} />
              {!project && <Button type="button" className="h-9 w-9 shrink-0 p-0" variant="secondary" size="sm"
                onClick={() => void browse()} title={t('common.browse', 'Browse')} aria-label={t('common.browse', 'Browse')}>
                <FolderOpen aria-hidden="true" size={16} />
              </Button>}
            </div>
            {project && <p id="skill-project-path" className={invalidProjectPath ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{t('skills.sources.projectPath', 'Use a path relative to the project folder.')}</p>}
          </div>
          {isDefault && <p className="text-xs text-muted-foreground">
            {t('skills.sources.defaultHint', 'Choose a different default folder to change the scope.')}
          </p>}
        </fieldset>
        <div className="flex flex-wrap justify-end gap-2">
          {editing && !inherited && !isDefault && (
            <Button type="button" variant="ghost" size="sm" className="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy} onClick={() => void onSave(initial, true)}>
              {t('skills.sources.remove', 'Remove folder')}
            </Button>
          )}
          <Button size="sm" variant="secondary" type="button" disabled={busy} onClick={onClose}>{t('common.cancel', 'Cancel')}</Button>
          <Button size="sm" type="submit" disabled={!canSave}>
            {editing ? t('common.save', 'Save') : t('common.add', 'Add')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
