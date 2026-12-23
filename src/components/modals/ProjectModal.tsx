import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { open } from '../../services/tauriDialog';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../stores/useAppStore';
import { Icon } from '../ui/Icon';
import { ProjectIcon } from '../project/ProjectIcon';
import { Button } from '../ui/Button';
import { GroupCombobox } from '../ui/GroupCombobox';
import { Dialog } from '../ui/Dialog';
import { toServiceError } from '../../services/contracts/errors';
import { cn } from '../../utils/cn';
import {
  validateExistingProjectDirectory,
  buildPendingProjectCreation,
  findProjectByPath,
  getProjectCreationErrorMessage,
  hasDuplicateSubProjectName,
  inferProjectNameFromPath,
  isValidProjectFolderName,
  joinProjectPath,
  slugifyProjectFolderName,
  type PendingProjectCreation,
  type ProjectDestinationMode,
  type ProjectModalSourceMode,
} from './ProjectModal.helpers';
import type {
  Project,
} from '../../types';

export const ProjectModal: React.FC = () => {
  const { t } = useTranslation();
  const formId = useId();
  const [pathError, setPathError] = useState('');
  const {
    projectModalOpen,
    projectModalGroupId,
    closeProjectModal,
    standaloneProjects,
    projectGroups,
    createProject,
    createNewProjectRepo,
    createProjectGroup,
    projectAddOperation,
  } = useAppStore();

  const [sourceMode, setSourceMode] = useState<ProjectModalSourceMode>('new_repo');
  const [destinationMode, setDestinationMode] = useState<ProjectDestinationMode>('standalone');
  const [targetGroupId, setTargetGroupId] = useState<string | null>(null);
  const [repoName, setRepoName] = useState('');
  const [parentPath, setParentPath] = useState('');
  const [folderName, setFolderName] = useState('');
  const [folderNameTouched, setFolderNameTouched] = useState(false);
  const [subProjectPath, setSubProjectPath] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [selectedNewGroupProjectIds, setSelectedNewGroupProjectIds] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [errorField, setErrorField] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const activeRequestIdRef = useRef<string | null>(null);

  const preselectedGroup = useMemo(
    () => projectGroups.find((group) => group.id === projectModalGroupId) ?? null,
    [projectGroups, projectModalGroupId]
  );
  const targetGroup = useMemo(
    () => projectGroups.find((group) => group.id === targetGroupId) ?? null,
    [projectGroups, targetGroupId]
  );
  const isCreatingNewRepo = sourceMode === 'new_repo';
  const isAttachingToExistingGroup = destinationMode === 'existing_group';
  const isCreatingNewGroup = destinationMode === 'new_group';

  useEffect(() => {
    if (!projectModalOpen) return;

    const defaultDestinationMode: ProjectDestinationMode = preselectedGroup ? 'existing_group' : 'standalone';
    setSourceMode('new_repo');
    setDestinationMode(defaultDestinationMode);
    setTargetGroupId(preselectedGroup?.id ?? null);
    setRepoName('');
    setParentPath('');
    setFolderName('');
    setFolderNameTouched(false);
    setSubProjectPath('');
    setNewGroupName('');
    setSelectedNewGroupProjectIds([]);
    setError('');
    setPathError('');
    setIsSubmitting(false);
    activeRequestIdRef.current = null;
  }, [preselectedGroup, projectModalOpen]);

  if (!projectModalOpen) return null;

  const finalNewRepoPath = joinProjectPath(parentPath, folderName);
  const activeProjectPath = isCreatingNewRepo ? finalNewRepoPath : subProjectPath;
  const isCancellingProjectAdd = projectAddOperation?.status === 'cancelling';
  const duplicatePathProject = findProjectByPath(projectGroups, activeProjectPath, standaloneProjects);
  const folderError = duplicatePathProject
    ? t('project.folderAlreadyAttached', 'This folder is already attached to {{name}}.', { name: duplicatePathProject.name })
    : pathError;
  const folderErrorId = `${formId}-folder-error`;
  const derivedExistingRepoName = inferProjectNameFromPath(subProjectPath);
  const derivedProjectName = isCreatingNewRepo ? repoName.trim() : derivedExistingRepoName;
  const submitLabel = isSubmitting
    ? isCancellingProjectAdd
      ? t('project.cancellingAddProject', 'Cancelling...')
        : t('project.saving', 'Saving...')
    : isCreatingNewGroup
      ? t('project.createProjectGroupWithRepo', 'Create group and add project')
    : isAttachingToExistingGroup
      ? isCreatingNewRepo
        ? t('project.createRepoInExistingGlobalProject', 'Create project in group')
        : t('project.addExistingRepoToGlobalProject', 'Add project to group')
      : isCreatingNewRepo
        ? t('project.createNewRepo', 'Create project')
        : t('project.addExistingRepo', 'Add existing project');
  const setSourceModeAndClearError = (value: string) => {
    setSourceMode(value as ProjectModalSourceMode);
    setError('');
    setPathError('');
  };

  const setDestinationModeAndClearError = (value: string) => {
    const nextMode = value as ProjectDestinationMode;
    setDestinationMode(nextMode);
    if (nextMode === 'existing_group' && !targetGroupId && preselectedGroup) {
      setTargetGroupId(preselectedGroup.id);
    }
    setError('');
    setPathError('');
  };

  const createProjectAddRequestId = () =>
    `project-add-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const ensureProjectAddRequestId = () => {
    if (!activeRequestIdRef.current) {
      activeRequestIdRef.current = createProjectAddRequestId();
    }
    return activeRequestIdRef.current;
  };

  const clearProjectAddRequestId = (requestId: string) => {
    if (activeRequestIdRef.current === requestId) {
      activeRequestIdRef.current = null;
    }
  };

  const closeDisabled =
    isSubmitting ||
    projectAddOperation?.status === 'running' ||
    projectAddOperation?.status === 'cancelling';

  const handleClose = () => {
    if (closeDisabled) {
      return;
    }
    closeProjectModal();
  };

  const toggleNewGroupProject = (projectId: string) => {
    setSelectedNewGroupProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((selectedProjectId) => selectedProjectId !== projectId)
        : [...current, projectId]
    );
    setError('');
    setPathError('');
  };

  const createSelectedGroupForProject = async (project: Project) => {
    if (!isCreatingNewGroup) {
      return;
    }

    try {
      await createProjectGroup(newGroupName.trim(), [
        project.id,
        ...selectedNewGroupProjectIds,
      ]);
    } catch (groupError: unknown) {
      const message = toServiceError(groupError).message || t('common.error', 'An error occurred');
      throw new Error(
        t(
          'project.createGroupAfterProjectFailed',
          'Project added, but Macro could not create the group: {{message}}',
          { message }
        )
      );
    }
  };

  const persistProject = async (payload: PendingProjectCreation) => {
    const requestId = ensureProjectAddRequestId();
    const project = await createProject({ ...payload, requestId });
    await createSelectedGroupForProject(project);
    closeProjectModal();
    clearProjectAddRequestId(requestId);
    return project;
  };

  const handleBrowsePath = async () => {
    const selectedPath = await open({
      directory: true,
      multiple: false,
      defaultPath: (isCreatingNewRepo ? parentPath : subProjectPath) || undefined,
      title: isCreatingNewRepo
        ? t('project.browseParentFolder', 'Select Parent Folder')
        : t('project.browseExistingRepoFolder', 'Select Existing Repo Folder'),
    });

    if (!selectedPath || Array.isArray(selectedPath)) return;

    if (isCreatingNewRepo) {
      setParentPath(selectedPath);
    } else {
      setSubProjectPath(selectedPath);
    }
    setError('');
    setPathError('');
  };

  const handleSubmit = async () => {
    if (isSubmitting) return;
    setError('');
    setErrorField(null);
    setPathError('');
    if (duplicatePathProject) return;

    const trimmedRepoName = repoName.trim();
    const trimmedParentPath = parentPath.trim();
    const trimmedFolderName = folderName.trim();
    const trimmedSubProjectPath = subProjectPath.trim();
    const trimmedActiveProjectPath = activeProjectPath.trim();

    if (isAttachingToExistingGroup && !targetGroupId) {
      setError(t('project.chooseExistingGlobalProjectFirst', 'Choose an existing group first'));
      return;
    }

    if (isCreatingNewGroup && !newGroupName.trim()) {
      setErrorField('newGroupName');
      setError(t('project.globalProjectRequired', 'Group name is required'));
      return;
    }

    if (isCreatingNewGroup && selectedNewGroupProjectIds.length === 0) {
      setError(t('project.chooseProjectsForNewGroup', 'Choose at least one project to include in the group'));
      return;
    }

    if (isCreatingNewRepo && !trimmedRepoName) {
      setErrorField('repoName');
      setError(t('project.repoNameRequired', 'Project name is required'));
      return;
    }

    if (isCreatingNewRepo && !trimmedParentPath) {
      setErrorField('parentPath');
      setError(t('project.parentFolderRequired', 'Parent folder is required'));
      return;
    }

    if (isCreatingNewRepo && !isValidProjectFolderName(trimmedFolderName)) {
      setErrorField('folderName');
      setError(t('project.folderNameRequired', 'Folder name must be a single folder name'));
      return;
    }

    if (!isCreatingNewRepo && !derivedProjectName) {
      setErrorField('subProjectPath');
      setError(t('project.repoPathRequired', 'Choose an existing project folder first'));
      return;
    }

    if (!trimmedActiveProjectPath) {
      setErrorField('subProjectPath');
      setError(t('project.projectPathRequired', 'Project path is required'));
      return;
    }

    if (isAttachingToExistingGroup && hasDuplicateSubProjectName(targetGroup, derivedProjectName)) {
      setError(
        t(
          'project.duplicateSubprojectName',
          'A project with this name already exists in this group'
        )
      );
      return;
    }

    if (isCreatingNewRepo) {
      try {
        setIsSubmitting(true);
        const requestId = ensureProjectAddRequestId();
        const result = await createNewProjectRepo({
          repoName: trimmedRepoName,
          parentPath: trimmedParentPath,
          folderName: trimmedFolderName,
          groupId: isAttachingToExistingGroup ? targetGroupId : null,
          groupName: null,
          requestId,
        });
        await createSelectedGroupForProject(result.project);
        closeProjectModal();
        clearProjectAddRequestId(requestId);
      } catch (submitError: unknown) {
        setError(getProjectCreationErrorMessage(submitError, t));
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    const createPayload = buildPendingProjectCreation({
      isAttachingToExistingGroup,
      targetGroupId,
      subProjectPath: trimmedSubProjectPath,
      derivedSubProjectName: derivedProjectName,
    });

    try {
      setIsSubmitting(true);
      try {
        await validateExistingProjectDirectory(trimmedSubProjectPath);
      } catch (validationError) {
        const code = toServiceError(validationError).code;
        setPathError(code === 'FilesystemNotFound'
          ? t('project.folderNotFound', 'This folder does not exist. Choose an existing folder.')
          : code === 'FilesystemIsFile'
            ? t('project.pathNotDirectory', 'This path is not a folder. Choose an existing folder.')
            : t('project.folderCheckFailed', 'Unable to read this folder. Check the path and access permissions.'));
        return;
      }
      await persistProject(createPayload);
    } catch (submitError: unknown) {
      setError(getProjectCreationErrorMessage(submitError, t));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog title={t('project.addProjectTitle', 'Add Project')} onClose={handleClose}>
      <div className="flex max-h-[calc(100vh-2rem)] w-full max-w-[620px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl ring-1 ring-white/5">
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Icon name="folder" size={15} />
            </div>
            <div className="text-sm font-semibold text-foreground">
              {t('project.addProjectTitle', 'Add Project')}
            </div>
          </div>
          <button
            type="button"
            aria-label={t('common.close', 'Close')}
            onClick={handleClose}
            disabled={closeDisabled}
            className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-accent transition-colors"
          >
            <Icon name="x" size={14} className="text-muted-foreground" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto">
          <div className="space-y-4 p-5">
            <div className="inline-flex rounded-xl border border-border bg-muted/30 p-1">
              <button
                type="button"
                onClick={() => setSourceModeAndClearError('new_repo')}
                className={cn(
                  'rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                  sourceMode === 'new_repo'
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('project.newRepo', 'New project')}
              </button>
              <button
                type="button"
                onClick={() => setSourceModeAndClearError('existing_repo')}
                className={cn(
                  'rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                  sourceMode === 'existing_repo'
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('project.existingRepo', 'Existing project')}
              </button>
            </div>

            <div className="space-y-4 rounded-2xl border border-border bg-card p-4">
              {isCreatingNewRepo ? (
                <>
                  <div className="grid gap-4 min-[520px]:grid-cols-2">
                    <div>
                      <label className="block text-sm text-muted-foreground mb-2" htmlFor={`${formId}-repoName`}>
                        {t('project.repoName', 'Project name')} <span className="text-red-400">*</span>
                      </label>
                      <input
                        id={`${formId}-repoName`}
                        type="text"
                        aria-invalid={Boolean((error && errorField === 'repoName'))}
                        aria-describedby={error && errorField === 'repoName' ? `${formId}-form-error` : undefined}
                        value={repoName}
                        onChange={(event) => {
                          const nextName = event.target.value;
                          setRepoName(nextName);
                          if (!folderNameTouched) {
                            setFolderName(slugifyProjectFolderName(nextName));
                          }
                          setError('');
                          setPathError('');
                        }}
                        placeholder={t('project.repoNamePlaceholder', 'e.g. Backend API')}
                        className="w-full bg-muted border border-border rounded-xl px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                      />
                    </div>

                    <div>
                      <label className="block text-sm text-muted-foreground mb-2" htmlFor={`${formId}-folderName`}>
                        {t('project.folderName', 'Folder name')} <span className="text-red-400">*</span>
                      </label>
                      <input
                        id={`${formId}-folderName`}
                        type="text"
                        aria-invalid={Boolean((error && errorField === 'folderName') || folderError)}
                        aria-describedby={error && errorField === 'folderName' ? `${formId}-form-error` : folderError ? folderErrorId : undefined}
                        value={folderName}
                        onChange={(event) => {
                          setFolderName(event.target.value);
                          setFolderNameTouched(true);
                          setError('');
                          setPathError('');
                        }}
                        placeholder={t('project.folderNamePlaceholder', 'backend-api')}
                        className="w-full bg-muted border border-border rounded-xl px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm text-muted-foreground mb-2" htmlFor={`${formId}-parentPath`}>
                      {t('project.parentFolder', 'Parent folder')} <span className="text-red-400">*</span>
                    </label>
                    <div className="flex gap-2">
                      <input
                        id={`${formId}-parentPath`}
                        type="text"
                        aria-invalid={Boolean((error && errorField === 'parentPath') || folderError)}
                        aria-describedby={error && errorField === 'parentPath' ? `${formId}-form-error` : folderError ? folderErrorId : undefined}
                        value={parentPath}
                        onChange={(event) => {
                          setParentPath(event.target.value);
                          setError('');
                          setPathError('');
                        }}
                        placeholder={t('project.parentFolderPlaceholder', 'e.g. C:/dev/mobile-suite')}
                        className="min-w-0 flex-1 bg-muted border border-border rounded-xl px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          void handleBrowsePath();
                        }}
                        className="shrink-0 rounded-xl bg-accent px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-accent/80"
                      >
                        {t('common.browse', 'Browse')}
                      </button>
                    </div>
                    {finalNewRepoPath && (
                      <div className="mt-2 truncate font-mono text-xs text-muted-foreground" title={finalNewRepoPath}>
                        {t('project.finalRepoPath', 'Project folder')}: {finalNewRepoPath}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div>
                  <label className="block text-sm text-muted-foreground mb-2" htmlFor={`${formId}-subProjectPath`}>
                    {t('project.existingRepoFolder', 'Existing project folder')} <span className="text-red-400">*</span>
                  </label>
                  <div className="flex gap-2">
                    <input
                      id={`${formId}-subProjectPath`}
                      type="text"
                      aria-invalid={Boolean((error && errorField === 'subProjectPath') || folderError)}
                      aria-describedby={error && errorField === 'subProjectPath' ? `${formId}-form-error` : folderError ? folderErrorId : undefined}
                      value={subProjectPath}
                      onChange={(event) => {
                        setSubProjectPath(event.target.value);
                        setError('');
                        setPathError('');
                      }}
                      placeholder={t('project.localFolderPlaceholder', 'e.g. C:/dev/mobile-suite/backend')}
                      className="min-w-0 flex-1 bg-muted border border-border rounded-xl px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        void handleBrowsePath();
                      }}
                      className="shrink-0 rounded-xl bg-accent px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-accent/80"
                    >
                      {t('common.browse', 'Browse')}
                    </button>
                  </div>
                </div>
              )}

              <div className="border-t border-border pt-4">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
	                  <span className="block text-sm text-muted-foreground">
	                    {t('project.destination', 'Destination')}
	                  </span>
	                  <div className="inline-flex rounded-lg border border-border bg-muted/30 p-0.5">
	                    <button
	                      type="button"
	                      onClick={() => setDestinationModeAndClearError('standalone')}
	                      className={cn(
	                        'rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
	                        destinationMode === 'standalone'
	                          ? 'bg-card text-foreground shadow-sm'
	                          : 'text-muted-foreground hover:text-foreground'
	                      )}
	                    >
	                      {t('project.noGroup', 'No group')}
	                    </button>
	                    <button
                      type="button"
                      onClick={() => setDestinationModeAndClearError('existing_group')}
                      className={cn(
                        'rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                        destinationMode === 'existing_group'
                          ? 'bg-card text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {t('project.existingGlobalProject', 'Existing group')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDestinationModeAndClearError('new_group')}
                      className={cn(
                        'rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                        destinationMode === 'new_group'
                          ? 'bg-card text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {t('project.newGlobalProject', 'New group')}
                    </button>
                  </div>
                </div>

	                {isAttachingToExistingGroup ? (
	                  <label>
                    <span className="mb-2 block text-sm text-muted-foreground">{t('project.existingGlobalProject', 'Existing group')}</span>
                    <GroupCombobox
                      projectGroups={projectGroups.map((group) => ({ id: group.id, name: group.name }))}
                      selectedGroupId={targetGroupId}
                      onSelect={(groupId) => {
                        setTargetGroupId(groupId);
                        setError('');
                        setPathError('');
                      }}
                      placeholder={t('project.chooseGlobalProject', 'Choose a group...')}
                    />
                  </label>
	                ) : null}

                {isCreatingNewGroup ? (
                  <div className="space-y-3">
                    <div>
                      <label className="mb-2 block text-sm text-muted-foreground" htmlFor={`${formId}-newGroupName`}>
                        {t('project.globalProjectName', 'Group name')} <span className="text-red-400">*</span>
                      </label>
                      <input
                        id={`${formId}-newGroupName`}
                        type="text"
                        aria-invalid={Boolean(error && errorField === 'newGroupName')}
                        aria-describedby={error && errorField === 'newGroupName' ? `${formId}-form-error` : undefined}
                        value={newGroupName}
                        onChange={(event) => {
                          setNewGroupName(event.target.value);
                          setError('');
                          setPathError('');
                        }}
                        placeholder={t('project.globalProjectPlaceholder', 'e.g. Mobile Suite')}
                        className="w-full rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                      />
                    </div>

                    <div className="rounded-lg border border-border bg-muted/30 p-3">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          {t('project.groupProjects', 'Projects')}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {t('project.selectedProjectCount', '{{count}} selected', {
                            count: selectedNewGroupProjectIds.length + 1,
                          })}
                        </div>
                      </div>
                      <div className="mb-2 flex items-center gap-2 rounded-md bg-card px-2 py-1.5 text-sm text-foreground">
                        <Icon name="folder" size={14} className="text-primary" />
                        <span className="truncate">
                          {derivedProjectName || t('project.pendingProject', 'Project being added')}
                        </span>
                        <span className="ml-auto text-[11px] text-muted-foreground">
                          {t('project.includedAutomatically', 'Included')}
                        </span>
                      </div>
                      {standaloneProjects.length > 0 ? (
                        <div className="max-h-36 space-y-1 overflow-y-auto">
                          {standaloneProjects.map((project) => {
                            const checked = selectedNewGroupProjectIds.includes(project.id);
                            return (
                              <label
                                key={project.id}
                                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-accent/50"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleNewGroupProject(project.id)}
                                  className="h-3.5 w-3.5 accent-primary"
                                />
                                <ProjectIcon
                                  project={project}
                                  fallbackIcon="folder"
                                  size={14}
                                  className="text-muted-foreground"
                                />
                                <span className="truncate">{project.name}</span>
                              </label>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="rounded-md border border-dashed border-border px-2 py-2 text-xs text-muted-foreground">
                          {t(
                            'project.noStandaloneProjectsForGroup',
                            'Add at least one standalone project before creating a group here.'
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}

                {targetGroup && (
                  <div className="mt-2 text-xs text-muted-foreground">
                    {t('project.attachedReposCount', '{{count}} projects in this group', {
                      count: targetGroup.projects.length,
                    })}
                  </div>
                )}
              </div>

              {folderError && (
                <div id={folderErrorId} role="alert" className="rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2 text-sm text-red-300">
                  {folderError}
                </div>
              )}
            </div>

            {error && (
              <div id={`${formId}-form-error`} role="alert" className="flex items-center gap-2 rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2.5 text-sm text-red-400">
                <Icon name="alert-circle" size={14} />
                <span>{error}</span>
              </div>
            )}
          </div>
        </div>

        <footer className="flex h-14 shrink-0 items-center justify-end gap-3 border-t border-border bg-card/70 px-4">
          <Button
            variant="secondary"
            size="sm"
            onClick={handleClose}
            disabled={closeDisabled}
          >
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            size="sm"
            onClick={handleSubmit}
            disabled={isSubmitting}
            className="min-w-[160px]"
          >
            {isSubmitting ? (
              <span className="flex items-center gap-2">
                <Icon name="loader" size={14} className="animate-spin" />
                {submitLabel}
              </span>
            ) : (
              submitLabel
            )}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
};

export default ProjectModal;
