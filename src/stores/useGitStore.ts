import { create } from 'zustand';
import { services } from '../services';
import { toServiceError } from '../services/contracts/errors';

interface GitWorktreeEnsureResult {
  taskId: string;
  worktreePath: string;
  branchName: string;
  createdByThisCall?: boolean;
  status: 'created' | 'reused' | 'repaired';
}

interface GitStore {
  lastError: string | null;
  createWorktree: (
    projectId: string,
    taskId: string,
    branchName: string,
    fromRef?: string | null,
    preferredCommitBranch?: string | null,
    fallbackBranches?: string[] | null
  ) => Promise<GitWorktreeEnsureResult | null>;
}

export const useGitStore = create<GitStore>((set) => ({
  lastError: null,

  createWorktree: async (
    projectId: string,
    taskId: string,
    branchName: string,
    fromRef?: string | null,
    preferredCommitBranch?: string | null,
    fallbackBranches?: string[] | null
  ) => {
    set({ lastError: null });
    try {
      const result = await services.gitWorktreeCreate(
        projectId,
        taskId,
        branchName,
        fromRef,
        preferredCommitBranch,
        fallbackBranches
      );
      return result;
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      return null;
    }
  },
}));
