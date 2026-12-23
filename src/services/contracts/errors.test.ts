import { describe, expect, it } from 'bun:test';
import {
  SERVICE_ERROR_CODES,
  isGitObjectMissingError,
  isResourcePressureError,
  toServiceError,
} from './errors';

describe('toServiceError', () => {
  it('preserves native failure codes independently of the displayed wording', () => {
    for (const code of ['REVISION_CONFLICT', 'TOOL_EXECUTION_CANCELLED', 'TOOL_EXECUTION_TIMEOUT', 'Database']) {
      for (const message of ['Operation stopped', 'Completely different wording']) {
        const direct = toServiceError({ code, message });
        const remote = toServiceError({ data: { code, message } });
        expect(direct.code).toBe(code);
        expect(remote.code).toBe(code);
        expect(remote.message).toBe(message);
      }
    }
  });

  it('normalizes string errors', () => {
    expect(toServiceError('Command not found')).toEqual({
      code: 'UNEXPECTED_ERROR',
      message: 'Command not found',
      details: 'Command not found',
    });
  });

  it('extracts tuple-like tauri validation errors', () => {
    const result = toServiceError({
      code: 'Validation',
      0: 'Unknown project group id: group-123',
    });

    expect(result.code).toBe('Validation');
    expect(result.message).toBe('Unknown project group id: group-123');
  });

  it('extracts stable backend validation errors', () => {
    const error = {
      code: 'Validation',
      message: 'Staged files outside this task were found: src/extra.ts.',
    };
    const result = toServiceError(error);

    expect(result).toBe(error);
    expect(result.code).toBe('Validation');
    expect(result.message).toBe('Staged files outside this task were found: src/extra.ts.');
  });

  it('adds a service code to native payloads that only contain a message', () => {
    const error = { message: 'Workspace is unavailable' };
    const result = toServiceError(error);

    expect(result.code).toBe('UNEXPECTED_ERROR');
    expect(result.message).toBe(error.message);
    expect(result.details).toBe(error);
  });

  it('extracts nested invoke error payloads', () => {
    const result = toServiceError({
      kind: 'InvokeError',
      data: {
        code: 'Validation',
        message: 'Unknown project id: project-123',
      },
    });

    expect(result.code).toBe('Validation');
    expect(result.message).toBe('Unknown project id: project-123');
  });

  it('classifies resource pressure messages and typed errors', () => {
    expect(isResourcePressureError('Too many open files (os error 24)')).toBe(true);
    expect(
      isResourcePressureError({
        code: SERVICE_ERROR_CODES.RESOURCE_PRESSURE,
        message: 'workspace refresh paused',
      })
    ).toBe(true);
  });

  it('classifies missing Git objects by stable code only', () => {
    expect(isGitObjectMissingError({
      code: SERVICE_ERROR_CODES.GIT_OBJECT_MISSING,
      message: 'missing',
    })).toBe(true);
    expect(isGitObjectMissingError('object not found')).toBe(false);
  });
});
