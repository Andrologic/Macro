import { MacroServiceError, SERVICE_ERROR_CODES, toServiceError } from './contracts/errors';
import { describe, expect, it } from 'bun:test';
import {
  presentServiceError,
  resolveDegradedErrorMessage,
  resolveDegradedErrorPresentation,
} from './degradedErrorPresentation';

describe('degradedErrorPresentation', () => {
  it.each([
    { name: 'service', prefix: '' },
    { name: 'worktree', prefix: 'Worktree unavailable. ' },
  ])('preserves the original message alongside an incomplete Error stack for $name', ({ prefix }) => {
    const error = new Error(`${prefix}The selected conversation has no completed text to cite.`);
    error.stack = 'Error\n    at syntheticSourceValidation';
    const normalized = toServiceError(error);
    const presentation = presentServiceError(normalized);

    expect(presentation.technicalDetails).toBe(`${error.message}\n${error.stack}`);
    expect(normalized.details).toBe(error);
    expect(error.stack).toBe('Error\n    at syntheticSourceValidation');
  });

  it('keeps a complete Error stack without repeating its message', () => {
    const error = new Error('Source validation failed.');
    error.stack = `Error: ${error.message}\n    at syntheticSourceValidation`;

    expect(presentServiceError(error).technicalDetails).toBe(error.stack);
  });

  it('keeps the original Error message when no stack is available', () => {
    const error = new Error('Source validation failed.');
    error.stack = undefined;

    expect(presentServiceError(error).technicalDetails).toBe(error.message);
  });

  it('preserves a structured service code and its JSON details', () => {
    const details = { errno: 24, reason: 'Too many open files' };
    const error = {
      code: SERVICE_ERROR_CODES.RESOURCE_PRESSURE,
      message: 'Failed to read workspace state',
      details,
    };
    const presentation = presentServiceError(error);

    expect(presentation.title.key).toBe('errors.degraded.service.resourcePressure.title');
    expect(presentation.technicalDetails).toBe(JSON.stringify(details, null, 2));
    expect(error.details).toBe(details);
    expect(toServiceError(error)).toBe(error);
  });

  it('separates changed conflict context copy from its technical diagnostic identities', () => {
    const details = { stage: 'verification', taskId: 'task-api', projectId: 'project-1', repoPath: '/repo/api' };
    const error = new MacroServiceError(SERVICE_ERROR_CODES.CONFLICT_ASSISTANT_CONTEXT_CHANGED, 'Conflict assistant context changed.', details);
    const presentation = presentServiceError(error);
    expect(presentation.body.key).toBe('errors.degraded.service.conflictAssistantContextChanged.body');
    expect(presentation.nextStep?.key).toBe('errors.degraded.service.conflictAssistantContextChanged.nextStep');
    expect(presentation.primaryAction).toBe('retry');
    expect(JSON.parse(presentation.technicalDetails!)).toEqual(details);
    expect(error.details).toBe(details);
    expect(error.code).toBe('CONFLICT_ASSISTANT_CONTEXT_CHANGED');
  });

  it('presents branch checked out worktree errors with a concrete next step', () => {
    const presentation = presentServiceError(
      'Cannot create a task worktree for feature/demo because that branch is still checked out in the primary repository and has uncommitted changes'
    );

    expect(presentation.title.key).toBe('errors.degraded.worktree.checkedOut.title');
    expect(presentation.nextStep?.key).toBe('errors.degraded.worktree.checkedOut.nextStep');
  });

  it('detects generic read-only service errors', () => {
    const presentation = presentServiceError('Cannot promote project Web: the project is read-only.');

    expect(presentation.title.key).toBe('errors.degraded.service.gitNotReady.title');
    expect(presentation.primaryAction).toBe('open_project_settings');
  });

  it('presents too many open files as temporary resource pressure', () => {
    const presentation = presentServiceError('Failed to read workspace state: Too many open files (os error 24)');

    expect(presentation.title.key).toBe('errors.degraded.service.resourcePressure.title');
    expect(presentation.severity).toBe('warning');
    expect(presentation.nextStep?.key).toBe('errors.degraded.service.resourcePressure.nextStep');
  });

  it('presents a missing Git object without exposing the raw libgit2 message', () => {
    const presentation = presentServiceError({
      code: 'GIT_OBJECT_MISSING',
      message: 'A Git object required for this operation is missing.',
      details: {
        objectId: '0123456789abcdef0123456789abcdef01234567',
        worktreeModified: false,
      },
    });

    expect(presentation.title.key).toBe('errors.degraded.service.gitObjectMissing.title');
    expect(presentation.body.key).toBe('errors.degraded.service.gitObjectMissing.body');
    expect(presentation.nextStep?.key).toBe('errors.degraded.service.gitObjectMissing.nextStep');
    expect(presentation.severity).toBe('warning');
    expect(presentation.technicalDetails).toContain('0123456789abcdef');
  });

  it('does not claim the worktree is unchanged without read-only operation context', () => {
    const presentation = presentServiceError({
      code: 'GIT_OBJECT_MISSING',
      message: 'A Git object required for this operation is missing.',
      details: { worktreeModified: null },
    });

    expect(presentation.body.key).toBe('errors.degraded.service.gitObjectMissing.bodyUncertain');
  });

  it('presents workspace state failures without generic attention copy', () => {
    const presentation = presentServiceError({
      code: 'WORKSPACE_STATE_UNAVAILABLE',
      message: 'Failed to read workspace state',
    });

    expect(presentation.title.key).toBe('errors.degraded.service.workspaceUnavailable.title');
    expect(presentation.primaryAction).toBe('retry');
  });

  it('presents stable backend validation errors without serde serialization noise', () => {
    const presentation = presentServiceError({
      code: 'Validation',
      message: 'Staged files outside this task were found: src/extra.ts.',
    });

    expect(presentation.body.key).toBe('errors.degraded.fallback.dynamic');
    expect(presentation.body.params).toEqual({
      message: 'Staged files outside this task were found: src/extra.ts.',
    });
    expect(presentation.technicalDetails).not.toContain('cannot serialize tagged newtype variant');
  });

  it('resolves keys and interpolation parameters only at the presentation boundary', () => {
    const presentation = presentServiceError({
      code: 'Validation',
      message: 'Three files are unavailable.',
    });
    const resolved = resolveDegradedErrorPresentation(presentation, (key, options) => {
      if (key === 'errors.degraded.fallback.dynamic') return `Détail : ${options?.message}`;
      return `traduit:${key}`;
    });

    expect(resolved.title).toBe('traduit:errors.degraded.service.fallback.title');
    expect(resolved.body).toBe('Détail : Three files are unavailable.');
    expect(resolved.primaryAction).toBe('retry');
  });

  it('uses a localized fallback key when a requested translation is unavailable', () => {
    const resolved = resolveDegradedErrorMessage(
      {
        key: 'errors.degraded.worktree.checkedOut.title',
        fallbackKey: 'errors.degraded.fallback.title',
      },
      (key) => key === 'errors.degraded.fallback.title' ? 'Une intervention est nécessaire' : key
    );

    expect(resolved).toBe('Une intervention est nécessaire');
  });
});
