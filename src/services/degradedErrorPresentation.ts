import {
  SERVICE_ERROR_CODES,
  isResourcePressureError,
  isWorkspaceStateUnavailableError,
  toServiceError,
  type ServiceError,
} from './contracts/errors';
import { isTooManyOpenFilesMessage } from './resourcePressureBackoff';
import type { TranslationSchema } from '../i18n/resources';

export type DegradedErrorSeverity = 'info' | 'warning' | 'danger';

type StringLeafPaths<T> = {
  [Key in keyof T & string]: T[Key] extends string
    ? Key
    : T[Key] extends Readonly<Record<string, unknown>>
      ? `${Key}.${StringLeafPaths<T[Key]>}`
      : never;
}[keyof T & string];

export type DegradedErrorMessageKey =
  `errors.degraded.${StringLeafPaths<TranslationSchema['errors']['degraded']>}`;

export interface DegradedErrorMessage {
  key: DegradedErrorMessageKey;
  params?: Readonly<Record<string, string | number>>;
  fallbackKey: DegradedErrorMessageKey;
}

type DegradedErrorTranslator = (
  key: string,
  options?: Readonly<Record<string, unknown>>
) => string;

export type DegradedErrorPrimaryAction =
  | 'retry'
  | 'configure_git'
  | 'open_project_settings';

export interface DegradedErrorPresentation {
  title: DegradedErrorMessage;
  body: DegradedErrorMessage;
  nextStep: DegradedErrorMessage | null;
  severity: DegradedErrorSeverity;
  technicalDetails: string | null;
  projectId?: string | null;
  repoPath?: string | null;
  primaryAction?: DegradedErrorPrimaryAction | null;
}

export interface ResolvedDegradedErrorPresentation
  extends Omit<DegradedErrorPresentation, 'title' | 'body' | 'nextStep'> {
  title: string;
  body: string;
  nextStep: string | null;
}

interface PresentServiceErrorOptions {
  fallbackBody?: string;
  projectId?: string | null;
  repoPath?: string | null;
}

const stringifyDetails = (value: unknown): string | null => {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    const message = value.message;
    const stack = value.stack;
    if (!stack) return message;
    return stack.includes(message) ? stack : `${message}\n${stack}`;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const serviceErrorMessage = (error: ServiceError): string =>
  error.message.trim();

const message = (
  key: DegradedErrorMessageKey,
  fallbackKey: DegradedErrorMessageKey,
  params?: DegradedErrorMessage['params']
): DegradedErrorMessage => ({ key, fallbackKey, ...(params ? { params } : {}) });

const title = (key: DegradedErrorMessageKey, params?: DegradedErrorMessage['params']) =>
  message(key, 'errors.degraded.fallback.title', params);

const body = (key: DegradedErrorMessageKey, params?: DegradedErrorMessage['params']) =>
  message(key, 'errors.degraded.fallback.body', params);

const nextStep = (key: DegradedErrorMessageKey, params?: DegradedErrorMessage['params']) =>
  message(key, 'errors.degraded.fallback.nextStep', params);

const dynamicBody = (value: string): DegradedErrorMessage =>
  body('errors.degraded.fallback.dynamic', { message: value });

export const resolveDegradedErrorMessage = (
  value: DegradedErrorMessage,
  translate: DegradedErrorTranslator
): string => {
  const resolved = translate(value.key, value.params);
  if (resolved.trim() && resolved !== value.key) return resolved;

  const fallback = translate(value.fallbackKey);
  return fallback.trim() && fallback !== value.fallbackKey ? fallback : '';
};

export const resolveDegradedErrorPresentation = (
  presentation: DegradedErrorPresentation,
  translate: DegradedErrorTranslator
): ResolvedDegradedErrorPresentation => ({
  ...presentation,
  title: resolveDegradedErrorMessage(presentation.title, translate),
  body: resolveDegradedErrorMessage(presentation.body, translate),
  nextStep: presentation.nextStep
    ? resolveDegradedErrorMessage(presentation.nextStep, translate)
    : null,
});

const presentWorktreeError = (
  error: unknown,
  options: PresentServiceErrorOptions = {}
): DegradedErrorPresentation => {
  const normalized = toServiceError(error);
  const message = serviceErrorMessage(normalized);
  const lower = message.toLowerCase();

  if (lower.includes('still checked out') && lower.includes('uncommitted changes')) {
    return {
      title: title('errors.degraded.worktree.checkedOut.title'),
      body: body('errors.degraded.worktree.checkedOut.body'),
      nextStep: nextStep('errors.degraded.worktree.checkedOut.nextStep'),
      severity: 'danger',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'retry',
    };
  }

  if (lower.includes('base branch') && lower.includes('does not exist')) {
    return {
      title: title('errors.degraded.worktree.missingBase.title'),
      body: body('errors.degraded.worktree.missingBase.body'),
      nextStep: nextStep('errors.degraded.worktree.missingBase.nextStep'),
      severity: 'warning',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'configure_git',
    };
  }

  return {
    title: title('errors.degraded.worktree.fallback.title'),
    body: options.fallbackBody
      ? dynamicBody(options.fallbackBody)
      : body('errors.degraded.worktree.fallback.body'),
    nextStep: nextStep('errors.degraded.worktree.fallback.nextStep'),
    severity: 'warning',
    technicalDetails: stringifyDetails(normalized.details) || message,
    projectId: options.projectId ?? null,
    repoPath: options.repoPath ?? null,
    primaryAction: 'retry',
  };
};

export const presentServiceError = (
  error: unknown,
  options: PresentServiceErrorOptions = {}
): DegradedErrorPresentation => {
  const normalized = toServiceError(error);
  const message = serviceErrorMessage(normalized);
  const lower = message.toLowerCase();

  if (normalized.code === SERVICE_ERROR_CODES.CONFLICT_ASSISTANT_CONTEXT_CHANGED) {
    return {
      title: title('errors.degraded.service.conflictAssistantContextChanged.title'),
      body: body('errors.degraded.service.conflictAssistantContextChanged.body'),
      nextStep: nextStep('errors.degraded.service.conflictAssistantContextChanged.nextStep'),
      severity: 'warning',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'retry',
    };
  }

  if (normalized.code === SERVICE_ERROR_CODES.GIT_OBJECT_MISSING) {
    const worktreeUnmodified = (
      normalized.details as Record<string, unknown> | undefined
    )?.worktreeModified === false;
    return {
      title: title('errors.degraded.service.gitObjectMissing.title'),
      body: body(worktreeUnmodified
        ? 'errors.degraded.service.gitObjectMissing.body'
        : 'errors.degraded.service.gitObjectMissing.bodyUncertain'),
      nextStep: nextStep('errors.degraded.service.gitObjectMissing.nextStep'),
      severity: 'warning',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'retry',
    };
  }

  if (isResourcePressureError(normalized) || isTooManyOpenFilesMessage(message)) {
    return {
      title: title('errors.degraded.service.resourcePressure.title'),
      body: body('errors.degraded.service.resourcePressure.body'),
      nextStep: nextStep('errors.degraded.service.resourcePressure.nextStep'),
      severity: 'warning',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'retry',
    };
  }

  if (isWorkspaceStateUnavailableError(normalized)) {
    return {
      title: title('errors.degraded.service.workspaceUnavailable.title'),
      body: body('errors.degraded.service.workspaceUnavailable.body'),
      nextStep: nextStep('errors.degraded.service.workspaceUnavailable.nextStep'),
      severity: 'warning',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'retry',
    };
  }

  if (lower.includes('worktree') || lower.includes('branch is still checked out') || lower.includes('base branch')) {
    return presentWorktreeError(normalized, options);
  }

  if (lower.includes('read-only') || lower.includes('git is not ready') || lower.includes('repository path is missing')) {
    return {
      title: title('errors.degraded.service.gitNotReady.title'),
      body: body('errors.degraded.service.gitNotReady.body'),
      nextStep: nextStep('errors.degraded.service.gitNotReady.nextStep'),
      severity: 'warning',
      technicalDetails: stringifyDetails(normalized.details) || message,
      projectId: options.projectId ?? null,
      repoPath: options.repoPath ?? null,
      primaryAction: 'open_project_settings',
    };
  }

  return {
    title: title('errors.degraded.service.fallback.title'),
    body: dynamicBody(options.fallbackBody || message),
    nextStep: nextStep('errors.degraded.service.fallback.nextStep'),
    severity: 'danger',
    technicalDetails: stringifyDetails(normalized.details) || message,
    projectId: options.projectId ?? null,
    repoPath: options.repoPath ?? null,
    primaryAction: 'retry',
  };
};
